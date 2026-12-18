/**
 * Worker Pool managing worker thread life cycles, dispatching, crash recovery and auto healing.
 */

import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { resolveWorkerCount } from "../../resource/cpu.js";
import { WORKER_RUNTIME_CODE } from "./worker-runtime.js";
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
  WorkerPoolOptions,
  WorkerExecutionPayload,
} from "./types.js";
import type { RuntimeEventEmitter } from "../../observability/events.js";
import { RuntimeError } from "../../execution/error.js";

const MAX_WORKER_KNOWN_FNS = 400;
const fnMetadataCache = new WeakMap<Function, { fnId: string; fnCode: string }>();
let globalFnIdCounter = 0;

function getFnPayload(fn: ((input: any) => any) | string | undefined, modulePath?: string): {
  fnId?: string;
  fnCode?: string;
} {
  if (modulePath) return {};
  if (typeof fn === "function") {
    let cached = fnMetadataCache.get(fn);
    if (!cached) {
      cached = {
        fnId: `fn_${++globalFnIdCounter}`,
        fnCode: fn.toString(),
      };
      fnMetadataCache.set(fn, cached);
    }
    return cached;
  }
  if (typeof fn === "string") {
    return { fnCode: fn };
  }
  return {};
}

interface PooledWorker {
  id: string;
  worker: Worker;
  busy: boolean;
  currentExecutionId?: string;
  currentResolve?: (result: unknown) => void;
  currentReject?: (error: unknown) => void;
  tasksExecuted: number;
  knownFnIds: Set<string>;
}

interface PendingExecution {
  payload: WorkerExecutionPayload;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
}

export class WorkerPool {
  private targetSize: number;
  private readonly options: WorkerPoolOptions;
  private readonly eventEmitter?: RuntimeEventEmitter;
  private readonly workers = new Map<string, PooledWorker>();
  private readonly readyWorkers = new Set<string>();
  private readonly waitQueue: PendingExecution[] = [];
  private waitQueueHead = 0;
  private readonly warmupResolvers: Array<() => void> = [];
  private readonly pendingPings = new Map<string, () => void>();
  private isDestroyed = false;
  private isStarted = false;

  constructor(options: WorkerPoolOptions = {}, eventEmitter?: RuntimeEventEmitter) {
    this.options = options;
    this.targetSize = resolveWorkerCount(options.size);
    this.eventEmitter = eventEmitter;
  }

  get size(): number {
    return this.targetSize;
  }

  /**
   * Dynamically resizes the worker pool size.
   */
  resize(newSize: number): void {
    if (this.isDestroyed) return;
    const validated = Math.max(1, Math.floor(newSize));
    this.targetSize = validated;

    if (!this.isStarted) return;

    // Scale up
    while (this.workers.size < this.targetSize) {
      this.spawnWorker();
    }

    // Scale down if necessary: terminate idle workers first
    if (this.workers.size > this.targetSize) {
      for (const [id, pw] of this.workers.entries()) {
        if (this.workers.size <= this.targetSize) break;
        if (!pw.busy) {
          this.readyWorkers.delete(id);
          this.workers.delete(id);
          pw.worker.terminate().catch(() => {});
        }
      }
    }
  }

  get totalWorkers(): number {
    return this.workers.size;
  }

  get activeWorkers(): number {
    let count = 0;
    for (const w of this.workers.values()) {
      if (w.busy) count++;
    }
    return count;
  }

  get idleWorkers(): number {
    return this.totalWorkers - this.activeWorkers;
  }

  get queuedExecutions(): number {
    return this.waitQueue.length - this.waitQueueHead;
  }

  start(): void {
    if (this.isStarted || this.isDestroyed) return;
    this.isStarted = true;

    for (let i = 0; i < this.targetSize; i++) {
      this.spawnWorker();
    }
  }

  /**
   * Pre-spawns all target workers and waits until all workers are initialized and ready.
   */
  async warmup(): Promise<void> {
    if (this.isDestroyed) return;
    if (!this.isStarted) {
      this.start();
    }
    if (this.readyWorkers.size >= this.targetSize) {
      return;
    }
    return new Promise((resolve) => {
      this.warmupResolvers.push(resolve);
      this.checkWarmup();
    });
  }

  /**
   * Pings all active worker threads to verify responsiveness within timeoutMs.
   */
  async ping(timeoutMs = 2000): Promise<boolean> {
    if (this.isDestroyed) return false;
    if (!this.isStarted || this.workers.size === 0) return true;

    const checks = Array.from(this.workers.values()).map(
      (pw) =>
        new Promise<boolean>((resolve) => {
          const pingId = randomUUID();
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            this.pendingPings.delete(pingId);
            resolve(false);
          }, timeoutMs);
          timer?.unref?.();

          this.pendingPings.set(pingId, () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(true);
          });

          try {
            pw.worker.postMessage({ type: "PING", pingId });
          } catch {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.pendingPings.delete(pingId);
              resolve(false);
            }
          }
        })
    );

    const results = await Promise.all(checks);
    return results.every(Boolean);
  }

  private checkWarmup(): void {
    if (this.readyWorkers.size >= this.targetSize || this.isDestroyed) {
      while (this.warmupResolvers.length > 0) {
        const resolve = this.warmupResolvers.shift();
        resolve?.();
      }
    }
  }

  async execute(payload: WorkerExecutionPayload, signal?: AbortSignal): Promise<unknown> {
    if (this.isDestroyed) {
      throw RuntimeError.runtimeStopped("Worker pool is destroyed");
    }

    if (!this.isStarted) {
      this.start();
    }

    return new Promise((resolve, reject) => {
      let cleanupSignal: (() => void) | undefined;
      const pending: PendingExecution = {
        payload,
        resolve: (val) => {
          cleanupSignal?.();
          resolve(val);
        },
        reject: (err) => {
          cleanupSignal?.();
          reject(err);
        },
        signal,
      };

      if (signal?.aborted) {
        reject(RuntimeError.cancelled(String(signal.reason ?? "Aborted before dispatch")));
        return;
      }

      if (signal) {
        const onAbort = () => {
          const idx = this.waitQueue.indexOf(pending, this.waitQueueHead);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
            cleanupSignal?.();
            reject(
              RuntimeError.cancelled(String(signal.reason ?? "Aborted while queued in worker pool"), {
                executionId: payload.executionId,
                executor: "thread",
              })
            );
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupSignal = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.waitQueue.push(pending);
      this.drainQueue();
    });
  }

  async terminateExecution(executionId: string, reason = "Terminated by request"): Promise<void> {
    for (const [id, pw] of this.workers.entries()) {
      if (pw.currentExecutionId === executionId) {
        const reject = pw.currentReject;
        const worker = pw.worker;
        this.resetWorkerState(pw);
        this.readyWorkers.delete(id);
        this.workers.delete(id);

        if (reject) {
          reject(RuntimeError.cancelled(reason, { executionId, executor: "thread" }));
        }

        try {
          await worker.terminate();
        } catch {
          // ignore
        }

        // Auto healing: spawn replacement
        if (!this.isDestroyed && this.workers.size < this.targetSize) {
          this.spawnWorker();
        }
        return;
      }
    }

    // Also remove from waitQueue if it's still waiting
    for (let i = this.waitQueueHead; i < this.waitQueue.length; i++) {
      if (this.waitQueue[i]?.payload.executionId === executionId) {
        const pending = this.waitQueue.splice(i, 1)[0];
        pending.reject(RuntimeError.cancelled(reason, { executionId, executor: "thread" }));
        return;
      }
    }
  }

  async destroy(): Promise<void> {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.readyWorkers.clear();
    for (const done of this.pendingPings.values()) {
      done();
    }
    this.pendingPings.clear();
    while (this.warmupResolvers.length > 0) {
      this.warmupResolvers.shift()?.();
    }

    // Reject all queued executions
    for (let i = this.waitQueueHead; i < this.waitQueue.length; i++) {
      const pending = this.waitQueue[i];
      if (pending) {
        pending.reject(RuntimeError.runtimeStopped("Worker pool destroyed"));
      }
    }
    this.waitQueue.length = 0;
    this.waitQueueHead = 0;

    // Terminate all workers
    const terminations: Promise<number>[] = [];
    for (const pw of this.workers.values()) {
      const reject = pw.currentReject;
      this.resetWorkerState(pw);
      if (reject) {
        reject(RuntimeError.runtimeStopped("Worker pool destroyed"));
      }
      terminations.push(pw.worker.terminate());
    }

    this.workers.clear();
    await Promise.allSettled(terminations);
  }

  private spawnWorker(): void {
    if (this.isDestroyed) return;

    const workerId = `worker_${randomUUID().slice(0, 8)}`;
    const workerOptions: {
      eval: boolean;
      resourceLimits?: { maxOldGenerationSizeMb?: number };
    } = { eval: true };

    if (this.options.resource?.maxMemoryMb) {
      workerOptions.resourceLimits = {
        maxOldGenerationSizeMb: this.options.resource.maxMemoryMb,
      };
    }

    let worker: Worker;
    try {
      worker = new Worker(WORKER_RUNTIME_CODE, workerOptions);
    } catch (err: any) {
      this.eventEmitter?.emit("worker:crash", {
        workerId,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    const pooled: PooledWorker = {
      id: workerId,
      worker,
      busy: false,
      tasksExecuted: 0,
      knownFnIds: new Set(),
    };

    this.workers.set(workerId, pooled);
    this.eventEmitter?.emit("worker:spawn", { workerId, type: "thread" });

    worker.on("message", (msg: WorkerOutboundMessage) => {
      this.handleWorkerMessage(pooled, msg);
    });

    worker.on("error", (err: Error) => {
      this.handleWorkerCrash(pooled, err);
    });

    worker.on("exit", (exitCode: number) => {
      this.handleWorkerExit(pooled, exitCode);
    });
  }

  private handleWorkerMessage(pooled: PooledWorker, msg: WorkerOutboundMessage): void {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "READY") {
      this.readyWorkers.add(pooled.id);
      this.checkWarmup();
      if (!pooled.busy) {
        this.drainQueue();
      }
      return;
    }

    if (msg.type === "PONG" && msg.pingId) {
      const done = this.pendingPings.get(msg.pingId);
      if (done) {
        this.pendingPings.delete(msg.pingId);
        done();
      }
      return;
    }

    if (msg.type === "SUCCESS" && pooled.currentExecutionId === msg.executionId) {
      const resolve = pooled.currentResolve;
      pooled.tasksExecuted++;
      const shouldRecycle =
        Boolean(
          this.options.maxTasksPerWorker &&
          this.options.maxTasksPerWorker > 0 &&
          pooled.tasksExecuted >= this.options.maxTasksPerWorker
        ) || this.workers.size > this.targetSize;

      this.resetWorkerState(pooled);
      if (resolve) {
        resolve(msg.result);
      }
      if (shouldRecycle) {
        this.recycleWorker(pooled);
      }
      this.drainQueue();
      return;
    }

    if (msg.type === "ERROR" && pooled.currentExecutionId === msg.executionId) {
      const reject = pooled.currentReject;
      pooled.tasksExecuted++;
      const shouldRecycle =
        Boolean(
          this.options.maxTasksPerWorker &&
          this.options.maxTasksPerWorker > 0 &&
          pooled.tasksExecuted >= this.options.maxTasksPerWorker
        ) || this.workers.size > this.targetSize;

      this.resetWorkerState(pooled);
      if (reject) {
        const err = new Error(msg.error.message);
        err.name = msg.error.name || "Error";
        if (msg.error.stack) err.stack = msg.error.stack;
        reject(err);
      }
      if (shouldRecycle) {
        this.recycleWorker(pooled);
      }
      this.drainQueue();
      return;
    }
  }

  private recycleWorker(pooled: PooledWorker): void {
    const id = pooled.id;
    this.readyWorkers.delete(id);
    this.workers.delete(id);
    try {
      pooled.worker.terminate().catch(() => {});
    } catch {}
    if (!this.isDestroyed && this.workers.size < this.targetSize) {
      this.spawnWorker();
    }
  }

  private handleWorkerCrash(pooled: PooledWorker, err: Error): void {
    this.eventEmitter?.emit("worker:crash", {
      workerId: pooled.id,
      error: err,
    });

    const reject = pooled.currentReject;
    const executionId = pooled.currentExecutionId;
    this.resetWorkerState(pooled);
    this.readyWorkers.delete(pooled.id);
    this.workers.delete(pooled.id);

    try {
      pooled.worker.terminate().catch(() => {});
    } catch {}

    if (reject) {
      reject(
        RuntimeError.workerCrashed(err.message, {
          executionId,
          executor: "thread",
          cause: err,
        })
      );
    }

    if (!this.isDestroyed && this.workers.size < this.targetSize) {
      this.spawnWorker();
    }
  }

  private handleWorkerExit(pooled: PooledWorker, exitCode: number): void {
    this.eventEmitter?.emit("worker:exit", {
      workerId: pooled.id,
      code: exitCode,
      signal: null,
    });

    if (pooled.busy && pooled.currentReject) {
      pooled.currentReject(
        RuntimeError.workerCrashed(`Worker exited unexpectedly with code ${exitCode}`, {
          executionId: pooled.currentExecutionId,
          executor: "thread",
          exitCode,
        })
      );
    }

    this.readyWorkers.delete(pooled.id);
    this.workers.delete(pooled.id);

    // Auto healing: spawn a replacement worker if pool is still active
    if (!this.isDestroyed && this.workers.size < this.targetSize) {
      this.spawnWorker();
    }
  }

  private resetWorkerState(pooled: PooledWorker): void {
    pooled.busy = false;
    pooled.currentExecutionId = undefined;
    pooled.currentResolve = undefined;
    pooled.currentReject = undefined;
  }

  private shiftPending(): PendingExecution | undefined {
    if (this.waitQueueHead >= this.waitQueue.length) {
      return undefined;
    }
    const item = this.waitQueue[this.waitQueueHead];
    this.waitQueue[this.waitQueueHead] = undefined as unknown as PendingExecution;
    this.waitQueueHead++;
    if (this.waitQueueHead >= this.waitQueue.length) {
      this.waitQueue.length = 0;
      this.waitQueueHead = 0;
    } else if (this.waitQueueHead > 64 && this.waitQueueHead * 2 >= this.waitQueue.length) {
      this.waitQueue.splice(0, this.waitQueueHead);
      this.waitQueueHead = 0;
    }
    return item;
  }

  private drainQueue(): void {
    if (this.isDestroyed || this.waitQueueHead >= this.waitQueue.length) return;

    for (const pooled of this.workers.values()) {
      while (this.waitQueueHead < this.waitQueue.length) {
        if (pooled.busy) break;

        const pending = this.shiftPending();
        if (!pending) break;

        if (pending.signal?.aborted) {
          pending.reject(
            RuntimeError.cancelled(String(pending.signal.reason ?? "Aborted before dispatch"), {
              executionId: pending.payload.executionId,
              executor: "thread",
            })
          );
          continue;
        }

        const { fnId, fnCode } = getFnPayload(pending.payload.fn, pending.payload.modulePath);
        const isKnownFn = Boolean(fnId && pooled.knownFnIds.has(fnId));

        const message: WorkerInboundMessage = {
          type: "EXECUTE",
          executionId: pending.payload.executionId,
          fnId,
          fnCode: isKnownFn ? undefined : fnCode,
          modulePath: pending.payload.modulePath,
          exportName: pending.payload.exportName,
          input: pending.payload.input,
          isChunk: pending.payload.isChunk,
        };

        pooled.busy = true;
        pooled.currentExecutionId = pending.payload.executionId;
        pooled.currentResolve = pending.resolve;
        pooled.currentReject = pending.reject;

        try {
          const transferList = normalizeTransferList(pending.payload.transferList);
          if (transferList.length > 0) {
            pooled.worker.postMessage(message, transferList as any);
          } else {
            pooled.worker.postMessage(message);
          }
          if (fnId && !isKnownFn) {
            if (pooled.knownFnIds.size >= MAX_WORKER_KNOWN_FNS) {
              const oldestFnId = pooled.knownFnIds.values().next().value;
              if (oldestFnId !== undefined) pooled.knownFnIds.delete(oldestFnId);
            }
            pooled.knownFnIds.add(fnId);
          }
        } catch (err) {
          this.resetWorkerState(pooled);
          pending.reject(
            RuntimeError.from(err, {
              executionId: pending.payload.executionId,
              executor: "thread",
            })
          );
        }
      }
      if (this.waitQueueHead >= this.waitQueue.length) break;
    }
  }
}

/**
 * Normalizes transferList, extracting standalone ArrayBuffers from Buffer/TypedArray views
 * to prevent DataCloneError.
 */
export function normalizeTransferList(transferList?: readonly any[]): any[] {
  if (!transferList || transferList.length === 0) return [];
  const normalized: any[] = [];
  for (const item of transferList) {
    if (!item) continue;
    if (item instanceof ArrayBuffer) {
      if (!normalized.includes(item)) normalized.push(item);
    } else if (ArrayBuffer.isView(item) && item.buffer instanceof ArrayBuffer) {
      if (item.byteOffset === 0 && item.byteLength === item.buffer.byteLength) {
        if (!normalized.includes(item.buffer)) normalized.push(item.buffer);
      }
    } else {
      normalized.push(item);
    }
  }
  return normalized;
}
