/**
 * Execution context tracking individual task invocation state and metadata.
 */

import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type {
  ExecutionStatus,
  ExecutorType,
  TaskOptions,
} from "./types.js";
import { RuntimeError, RuntimeErrorCode } from "../execution/error.js";

export interface ExecutionContextOptions<TInput = unknown> {
  taskId?: string;
  executionId?: string;
  taskName?: string;
  input: TInput;
  options?: TaskOptions<TInput>;
  executorType?: ExecutorType;
  retryCount?: number;
  priority?: number;
  onProgress?: (event: import("../observability/events.js").TaskProgressEvent) => void;
}

export class ExecutionContext<TInput = unknown, TOutput = unknown> {
  readonly taskId: string;
  readonly executionId: string;
  readonly taskName?: string;
  readonly input: TInput;
  readonly options: TaskOptions<TInput>;
  executorType: ExecutorType;
  priority: number;

  status: ExecutionStatus;
  retryCount: number;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  progress = 0;

  result?: TOutput;
  error?: RuntimeError;

  private readonly onProgressCallback?: (event: import("../observability/events.js").TaskProgressEvent) => void;
  private readonly abortController: AbortController;
  private userSignalCleanup?: () => void;
  private tempFiles: string[] = [];
  private tempDirs: string[] = [];

  constructor(options: ExecutionContextOptions<TInput>) {
    this.taskId = options.taskId ?? `task_${randomUUID()}`;
    this.executionId = options.executionId ?? `exec_${randomUUID()}`;
    this.taskName = options.taskName ?? options.options?.name;
    this.input = options.input;
    this.options = options.options ?? {};
    this.executorType = options.executorType ?? options.options?.executor ?? "thread";
    this.priority = options.priority ?? options.options?.priority ?? 0;
    this.retryCount = options.retryCount ?? 0;

    this.status = "pending";
    this.createdAt = Date.now();
    this.onProgressCallback = options.onProgress;

    this.abortController = new AbortController();

    // Link user-supplied AbortSignal if present
    if (this.options.signal) {
      if (this.options.signal.aborted) {
        this.abortController.abort(this.options.signal.reason);
        this.status = "cancelled";
        this.error = RuntimeError.cancelled(
          this.options.signal.reason
            ? String(this.options.signal.reason)
            : "Aborted by signal",
          { taskId: this.taskId, executionId: this.executionId, executor: this.executorType }
        );
      } else {
        const onAbort = () => {
          this.abort(
            this.options.signal?.reason
              ? String(this.options.signal.reason)
              : "Aborted by signal"
          );
        };
        this.options.signal.addEventListener("abort", onAbort, { once: true });
        this.userSignalCleanup = () => {
          this.options.signal?.removeEventListener("abort", onAbort);
        };
      }
    }
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isAborted(): boolean {
    return this.abortController.signal.aborted;
  }

  get isChunk(): boolean {
    return Boolean(this.options.metadata?.isChunk);
  }

  /**
   * Generates a managed unique temporary file path on disk.
   * Auto-cleaned based on options.autoCleanTemp (default: cleaned on error).
   */
  createTempFile(suffix = ".tmp"): string {
    const cleanSuffix = this.sanitizeTempSegment(suffix, "suffix");
    const safeSuffix = cleanSuffix.startsWith(".") ? cleanSuffix : `.${cleanSuffix}`;
    const filename = `task_${this.sanitizeIdSegment(this.taskId)}_${randomUUID()}${safeSuffix}`;
    return this.registerTempPath(os.tmpdir(), filename, this.tempFiles);
  }

  /**
   * Generates a managed unique temporary directory path on disk.
   */
  createTempDir(prefix = "task_dir_"): string {
    const cleanPrefix = this.sanitizeTempSegment(prefix, "prefix");
    const dirname = `${cleanPrefix}${this.sanitizeIdSegment(this.taskId)}_${randomUUID()}`;
    return this.registerTempPath(os.tmpdir(), dirname, this.tempDirs);
  }

  private sanitizeIdSegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 16) || "task";
  }

  private sanitizeTempSegment(segment: string, label: string): string {
    if (
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("..") ||
      segment.includes("\0")
    ) {
      throw new RuntimeError({
        code: RuntimeErrorCode.INVALID_ARGUMENT,
        message: `Invalid temp ${label}: path separators and traversal segments are not allowed`,
        taskId: this.taskId,
        executionId: this.executionId,
        executor: this.executorType,
      });
    }
    return segment;
  }

  private registerTempPath(baseDir: string, name: string, targetList: string[]): string {
    const resolvedBase = path.resolve(baseDir);
    const fullPath = path.resolve(resolvedBase, name);
    const rel = path.relative(resolvedBase, fullPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new RuntimeError({
        code: RuntimeErrorCode.INVALID_ARGUMENT,
        message: "Resolved temp path escapes temporary directory",
        taskId: this.taskId,
        executionId: this.executionId,
        executor: this.executorType,
      });
    }
    targetList.push(fullPath);
    return fullPath;
  }

  /**
   * Cleans up all temporary files and directories created for this execution.
   */
  async cleanupTemp(): Promise<void> {
    const files = [...this.tempFiles];
    const dirs = [...this.tempDirs];
    this.tempFiles = [];
    this.tempDirs = [];

    const deletions: Promise<void>[] = [];
    for (const f of files) {
      deletions.push(fs.promises.unlink(f).catch(() => {}));
    }
    for (const d of dirs) {
      deletions.push(fs.promises.rm(d, { recursive: true, force: true }).catch(() => {}));
    }
    await Promise.allSettled(deletions);
  }

  markQueued(): void {
    if (this.status === "pending") {
      this.status = "queued";
    }
  }

  markRunning(): void {
    this.status = "running";
    this.startedAt = Date.now();
  }

  markCompleted(result: TOutput): void {
    if (this.status === "cancelled" || this.status === "timed_out") {
      return;
    }
    this.status = "completed";
    this.completedAt = Date.now();
    this.durationMs = this.startedAt ? this.completedAt - this.startedAt : 0;
    this.result = result;
    this.cleanupSignal();

    if (this.options.autoCleanTemp === true || this.options.autoCleanTemp === "always") {
      this.cleanupTemp().catch(() => {});
    }
  }

  markFailed(error: unknown): RuntimeError {
    if (this.status === "cancelled" || this.status === "timed_out") {
      return this.error ?? RuntimeError.from(error);
    }
    this.status = "failed";
    this.completedAt = Date.now();
    this.durationMs = this.startedAt ? this.completedAt - this.startedAt : 0;

    const runtimeErr = RuntimeError.from(error, {
      taskId: this.taskId,
      executionId: this.executionId,
      executor: this.executorType,
      retryCount: this.retryCount,
    });
    this.error = runtimeErr;
    this.cleanupSignal();

    if (this.options.autoCleanTemp !== false) {
      this.cleanupTemp().catch(() => {});
    }
    return runtimeErr;
  }

  markTimedOut(timeoutMs: number): RuntimeError {
    this.status = "timed_out";
    this.completedAt = Date.now();
    this.durationMs = this.startedAt ? this.completedAt - this.startedAt : timeoutMs;

    const runtimeErr = RuntimeError.timeout(timeoutMs, {
      taskId: this.taskId,
      executionId: this.executionId,
      executor: this.executorType,
      retryCount: this.retryCount,
    });
    this.error = runtimeErr;
    this.abortController.abort(runtimeErr);
    this.cleanupSignal();

    if (this.options.autoCleanTemp !== false) {
      this.cleanupTemp().catch(() => {});
    }
    return runtimeErr;
  }

  markCancelled(reason?: string): RuntimeError {
    if (
      this.status === "cancelled" ||
      this.status === "timed_out" ||
      this.status === "completed" ||
      this.status === "failed"
    ) {
      return (
        this.error ??
        RuntimeError.cancelled(reason, {
          taskId: this.taskId,
          executionId: this.executionId,
          executor: this.executorType,
          retryCount: this.retryCount,
        })
      );
    }
    this.status = "cancelled";
    this.completedAt = Date.now();
    this.durationMs = this.startedAt ? this.completedAt - this.startedAt : 0;

    const runtimeErr = RuntimeError.cancelled(reason, {
      taskId: this.taskId,
      executionId: this.executionId,
      executor: this.executorType,
      retryCount: this.retryCount,
    });
    this.error = runtimeErr;
    this.abortController.abort(reason ?? "Task cancelled");
    this.cleanupSignal();

    if (this.options.autoCleanTemp !== false) {
      this.cleanupTemp().catch(() => {});
    }
    return runtimeErr;
  }

  abort(reason?: string): void {
    if (this.status === "completed" || this.status === "failed") {
      return;
    }
    this.markCancelled(reason);
  }

  /**
   * Reports execution progress (e.g. 0 to 100).
   */
  reportProgress(progress: number, message?: string, metadata?: Record<string, unknown>): void {
    this.progress = progress;
    if (this.onProgressCallback) {
      this.onProgressCallback({
        taskId: this.taskId,
        executionId: this.executionId,
        taskName: this.taskName,
        progress,
        message,
        metadata,
        timestamp: Date.now(),
      });
    }
  }

  /**
   * Create a new execution context for retrying the task.
   */
  nextAttempt(): ExecutionContext<TInput, TOutput> {
    return new ExecutionContext<TInput, TOutput>({
      taskId: this.taskId,
      taskName: this.taskName,
      input: this.input,
      options: this.options,
      executorType: this.executorType,
      priority: this.priority,
      retryCount: this.retryCount + 1,
      onProgress: this.onProgressCallback,
    });
  }

  private cleanupSignal(): void {
    if (this.userSignalCleanup) {
      this.userSignalCleanup();
      this.userSignalCleanup = undefined;
    }
  }
}
