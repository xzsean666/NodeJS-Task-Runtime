/**
 * Persistent child-process pool using Node.js IPC (V8 structured clone serialization)
 * to eliminate per-task Node.js cold-start overhead while preserving full process isolation.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolveWorkerCount } from "../../resource/cpu.js";
import type { ResourceLimits } from "../../resource/limits.js";
import type { RuntimeEventEmitter } from "../../observability/events.js";
import { RuntimeError, RuntimeErrorCode } from "../../execution/error.js";

const MAX_PROCESS_KNOWN_FNS = 400;
const fnMetadataCache = new WeakMap<Function, { fnId: string; fnCode: string }>();
let processFnIdCounter = 0;

function getFnPayload(
  fn: ((input: any) => any) | string | undefined,
  modulePath?: string
): { fnId?: string; fnCode?: string } {
  if (modulePath) return {};
  if (typeof fn === "function") {
    let cached = fnMetadataCache.get(fn);
    if (!cached) {
      cached = {
        fnId: `pfn_${++processFnIdCounter}`,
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

const PROCESS_POOL_WORKER_CODE = `
if (typeof globalThis.__awaiter !== "function") {
  globalThis.__awaiter = function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
      function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
      function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
      function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
      step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
  };
}
if (typeof globalThis.__generator !== "function") {
  globalThis.__generator = function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
      if (f) throw new TypeError("Generator is already executing.");
      while (g && (g = 0, op[0] && (_ = 0)), _) try {
        if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
        if (y = 0, t) op = [op[0] & 2, t.value];
        switch (op[0]) {
          case 0: case 1: t = op; break;
          case 4: _.label++; return { value: op[1], done: false };
          case 5: _.label++; y = op[1]; op = [0]; continue;
          case 7: op = _.ops.pop(); _.trys.pop(); continue;
          default:
            if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
            if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
            if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
            if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
            if (t[2]) _.ops.pop();
            _.trys.pop(); continue;
        }
        op = body.call(thisArg, _);
      } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
      if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
  };
}
if (typeof globalThis.__name !== "function") {
  globalThis.__name = function (target) { return target; };
}

const fnCache = new Map();
const MAX_FN_CACHE = 500;
let currentExecutionId = null;

function compileFn(fnCode) {
  const trimmed = fnCode.trim();
  if (
    trimmed.startsWith("async function") ||
    trimmed.startsWith("function") ||
    trimmed.startsWith("(") ||
    trimmed.includes("=>")
  ) {
    return (0, eval)("(" + trimmed + ")");
  }
  if (trimmed.startsWith("async ")) {
    return (0, eval)("(async function " + trimmed.slice(6) + ")");
  }
  return (0, eval)("(function " + trimmed + ")");
}

process.on("unhandledRejection", (reason) => {
  if (typeof process.send === "function" && currentExecutionId) {
    process.send({
      type: "ERROR",
      executionId: currentExecutionId,
      error: {
        name: "UnhandledPromiseRejection",
        message: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
      },
    });
  }
});

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "PING") {
    if (typeof process.send === "function") {
      process.send({ type: "PONG", pingId: msg.pingId });
    }
    return;
  }

  if (msg.type === "EXECUTE") {
    const { executionId, fnId, fnCode, modulePath, exportName, input, isChunk } = msg;
    currentExecutionId = executionId;
    try {
      let fn;
      if (modulePath) {
        const mod = await import(modulePath);
        fn = exportName
          ? mod[exportName]
          : (typeof mod === "function"
              ? mod
              : (typeof mod?.default === "function"
                  ? mod.default
                  : (mod?.default?.default || mod)));
      } else if (fnId || fnCode) {
        const cacheKey = fnId || fnCode;
        fn = fnCache.get(cacheKey);
        if (!fn && fnCode) {
          fn = compileFn(fnCode);
          if (typeof fn === "function") {
            if (fnCache.has(cacheKey)) {
              fnCache.delete(cacheKey);
            } else if (fnCache.size >= MAX_FN_CACHE) {
              const firstKey = fnCache.keys().next().value;
              if (firstKey !== undefined) fnCache.delete(firstKey);
            }
            fnCache.set(cacheKey, fn);
          }
        } else if (!fn) {
          throw new Error("Cached function not found in process worker for fnId: " + fnId);
        }
      } else {
        throw new Error("Process worker received neither modulePath nor fnCode");
      }

      if (typeof fn !== "function") {
        throw new TypeError("Target task is not a function: " + typeof fn);
      }

      let result;
      if (isChunk && Array.isArray(input)) {
        const chunkLen = input.length;
        const chunkResults = new Array(chunkLen);
        for (let i = 0; i < chunkLen; i++) {
          chunkResults[i] = await fn(input[i]);
        }
        result = chunkResults;
      } else {
        result = await fn(input);
      }

      process.send({
        type: "SUCCESS",
        executionId,
        result,
      });
    } catch (err) {
      const error = {
        name: err && err.name ? String(err.name) : "Error",
        message: err && err.message ? String(err.message) : String(err),
        stack: err && err.stack ? String(err.stack) : undefined,
        code: err && err.code ? String(err.code) : undefined,
      };
      process.send({
        type: "ERROR",
        executionId,
        error,
      });
    } finally {
      if (currentExecutionId === executionId) {
        currentExecutionId = null;
      }
    }
  }
});

if (typeof process.send === "function") {
  process.send({ type: "READY" });
}
`;

export interface ProcessPoolOptions {
  size?: number | "auto" | "max" | "all";
  resource?: ResourceLimits;
  maxTasksPerWorker?: number;
}

export interface ProcessExecutionPayload {
  executionId: string;
  taskId?: string;
  fn?: ((input: any) => any) | string;
  modulePath?: string;
  exportName?: string;
  input: unknown;
  isChunk?: boolean;
}

type ProcessOutboundMessage =
  | { type: "READY" }
  | { type: "PONG"; pingId?: string }
  | { type: "SUCCESS"; executionId: string; result: unknown }
  | {
      type: "ERROR";
      executionId: string;
      error: { message: string; stack?: string; name?: string; code?: string };
    };

interface PooledProcess {
  id: string;
  child: ChildProcess;
  busy: boolean;
  currentExecutionId?: string;
  currentTaskId?: string;
  currentResolve?: (result: unknown) => void;
  currentReject?: (error: unknown) => void;
  currentStderrChunks: Buffer[];
  currentStderrBytes: number;
  tasksExecuted: number;
  knownFnIds: Set<string>;
}

interface PendingProcessExecution {
  payload: ProcessExecutionPayload;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
}

const MAX_CAPTURED_STDERR_BYTES = 1024 * 1024;

export class ProcessPool {
  private targetSize: number;
  private readonly options: ProcessPoolOptions;
  private readonly eventEmitter?: RuntimeEventEmitter;
  private readonly processes = new Map<string, PooledProcess>();
  private readonly readyProcesses = new Set<string>();
  private readonly waitQueue: PendingProcessExecution[] = [];
  private waitQueueHead = 0;
  private readonly warmupResolvers: Array<() => void> = [];
  private isDestroyed = false;
  private isStarted = false;

  constructor(options: ProcessPoolOptions = {}, eventEmitter?: RuntimeEventEmitter) {
    this.options = options;
    this.targetSize = resolveWorkerCount(options.size);
    this.eventEmitter = eventEmitter;
  }

  get size(): number {
    return this.targetSize;
  }

  get totalProcesses(): number {
    return this.processes.size;
  }

  get activeProcesses(): number {
    let count = 0;
    for (const p of this.processes.values()) {
      if (p.busy) count++;
    }
    return count;
  }

  get idleProcesses(): number {
    return this.totalProcesses - this.activeProcesses;
  }

  get queuedExecutions(): number {
    return this.waitQueue.length - this.waitQueueHead;
  }

  start(): void {
    if (this.isStarted || this.isDestroyed) return;
    this.isStarted = true;
    for (let i = 0; i < this.targetSize; i++) {
      this.spawnProcess();
    }
  }

  resize(newSize: number): void {
    if (this.isDestroyed) return;
    this.targetSize = Math.max(1, Math.floor(newSize));
    if (!this.isStarted) return;

    while (this.processes.size < this.targetSize) {
      this.spawnProcess();
    }

    if (this.processes.size > this.targetSize) {
      for (const [id, pp] of this.processes.entries()) {
        if (this.processes.size <= this.targetSize) break;
        if (!pp.busy) {
          this.readyProcesses.delete(id);
          this.processes.delete(id);
          try {
            pp.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async warmup(): Promise<void> {
    if (this.isDestroyed) return;
    if (!this.isStarted) {
      this.start();
    }
    if (this.readyProcesses.size >= this.targetSize) {
      return;
    }
    return new Promise((resolve) => {
      this.warmupResolvers.push(resolve);
      this.checkWarmup();
    });
  }

  private checkWarmup(): void {
    if (this.readyProcesses.size >= this.targetSize || this.isDestroyed) {
      while (this.warmupResolvers.length > 0) {
        this.warmupResolvers.shift()?.();
      }
    }
  }

  async execute(payload: ProcessExecutionPayload, signal?: AbortSignal): Promise<unknown> {
    if (this.isDestroyed) {
      throw RuntimeError.runtimeStopped("Process pool is destroyed");
    }

    if (!this.isStarted) {
      this.start();
    }

    return new Promise((resolve, reject) => {
      let cleanupSignal: (() => void) | undefined;
      const pending: PendingProcessExecution = {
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
        reject(
          RuntimeError.cancelled(String(signal.reason ?? "Aborted before dispatch"), {
            taskId: payload.taskId,
            executionId: payload.executionId,
            executor: "process",
          })
        );
        return;
      }

      if (signal) {
        const onAbort = () => {
          const idx = this.waitQueue.indexOf(pending, this.waitQueueHead);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
            cleanupSignal?.();
            reject(
              RuntimeError.cancelled(
                String(signal.reason ?? "Aborted while queued in process pool"),
                {
                  taskId: payload.taskId,
                  executionId: payload.executionId,
                  executor: "process",
                }
              )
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
    for (const [id, pp] of this.processes.entries()) {
      if (pp.currentExecutionId === executionId) {
        const reject = pp.currentReject;
        const taskId = pp.currentTaskId;
        const child = pp.child;
        this.resetProcessState(pp);
        this.readyProcesses.delete(id);
        this.processes.delete(id);

        if (reject) {
          reject(RuntimeError.cancelled(reason, { taskId, executionId, executor: "process" }));
        }

        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }

        if (!this.isDestroyed && this.processes.size < this.targetSize) {
          this.spawnProcess();
        }
        return;
      }
    }

    for (let i = this.waitQueueHead; i < this.waitQueue.length; i++) {
      if (this.waitQueue[i]?.payload.executionId === executionId) {
        const pending = this.waitQueue.splice(i, 1)[0];
        pending.reject(
          RuntimeError.cancelled(reason, {
            taskId: pending.payload.taskId,
            executionId,
            executor: "process",
          })
        );
        return;
      }
    }
  }

  async destroy(): Promise<void> {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.readyProcesses.clear();
    while (this.warmupResolvers.length > 0) {
      this.warmupResolvers.shift()?.();
    }

    for (let i = this.waitQueueHead; i < this.waitQueue.length; i++) {
      this.waitQueue[i]?.reject(RuntimeError.runtimeStopped("Process pool destroyed"));
    }
    this.waitQueue.length = 0;
    this.waitQueueHead = 0;

    for (const pp of this.processes.values()) {
      const reject = pp.currentReject;
      this.resetProcessState(pp);
      if (reject) {
        reject(RuntimeError.runtimeStopped("Process pool destroyed"));
      }
      try {
        pp.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    this.processes.clear();
  }

  private spawnProcess(): void {
    if (this.isDestroyed) return;

    const processId = `proc_${randomUUID().slice(0, 8)}`;
    const nodeArgs = ["-e", PROCESS_POOL_WORKER_CODE];
    if (this.options.resource?.maxMemoryMb) {
      nodeArgs.unshift(`--max-old-space-size=${this.options.resource.maxMemoryMb}`);
    }

    let child: ChildProcess;
    try {
      child = spawn(process.execPath, nodeArgs, {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        serialization: "advanced",
      });
    } catch (err: any) {
      this.eventEmitter?.emit("worker:crash", {
        workerId: processId,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    const pooled: PooledProcess = {
      id: processId,
      child,
      busy: false,
      currentStderrChunks: [],
      currentStderrBytes: 0,
      tasksExecuted: 0,
      knownFnIds: new Set(),
    };

    this.processes.set(processId, pooled);
    this.eventEmitter?.emit("worker:spawn", { workerId: processId, type: "process" });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (pooled.busy && pooled.currentStderrBytes < MAX_CAPTURED_STDERR_BYTES) {
        pooled.currentStderrChunks.push(chunk);
        pooled.currentStderrBytes += chunk.length;
      }
    });

    child.on("message", (msg: ProcessOutboundMessage) => {
      this.handleProcessMessage(pooled, msg);
    });

    child.on("error", (err: Error) => {
      this.handleProcessCrash(pooled, err);
    });

    child.on("exit", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      this.handleProcessExit(pooled, exitCode, signal);
    });
  }

  private handleProcessMessage(pooled: PooledProcess, msg: ProcessOutboundMessage): void {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "READY") {
      this.readyProcesses.add(pooled.id);
      this.checkWarmup();
      if (!pooled.busy) {
        this.drainQueue();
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
        ) || this.processes.size > this.targetSize;

      this.resetProcessState(pooled);
      resolve?.(msg.result);
      if (shouldRecycle) {
        this.recycleProcess(pooled);
      }
      this.drainQueue();
      return;
    }

    if (msg.type === "ERROR" && pooled.currentExecutionId === msg.executionId) {
      const reject = pooled.currentReject;
      const taskId = pooled.currentTaskId;
      const executionId = pooled.currentExecutionId;
      const capturedStderr = Buffer.concat(pooled.currentStderrChunks).toString("utf-8").trim();
      pooled.tasksExecuted++;
      const shouldRecycle =
        Boolean(
          this.options.maxTasksPerWorker &&
          this.options.maxTasksPerWorker > 0 &&
          pooled.tasksExecuted >= this.options.maxTasksPerWorker
        ) || this.processes.size > this.targetSize;

      this.resetProcessState(pooled);
      if (reject) {
        const stderrDetails = capturedStderr || msg.error.stack || msg.error.message;
        reject(
          new RuntimeError({
            code: RuntimeErrorCode.PROCESS_FAILED,
            message: msg.error.message,
            taskId,
            executionId,
            executor: "process",
            stderr: stderrDetails,
          })
        );
      }
      if (shouldRecycle) {
        this.recycleProcess(pooled);
      }
      this.drainQueue();
    }
  }

  private recycleProcess(pooled: PooledProcess): void {
    this.readyProcesses.delete(pooled.id);
    this.processes.delete(pooled.id);
    try {
      pooled.child.kill("SIGKILL");
    } catch {
      // ignore
    }
    if (!this.isDestroyed && this.processes.size < this.targetSize) {
      this.spawnProcess();
    }
  }

  private handleProcessCrash(pooled: PooledProcess, err: Error): void {
    this.eventEmitter?.emit("worker:crash", {
      workerId: pooled.id,
      error: err,
    });

    const reject = pooled.currentReject;
    const executionId = pooled.currentExecutionId;
    const taskId = pooled.currentTaskId;
    this.resetProcessState(pooled);
    this.readyProcesses.delete(pooled.id);
    this.processes.delete(pooled.id);

    try {
      pooled.child.kill("SIGKILL");
    } catch {
      // ignore
    }

    if (reject) {
      reject(
        new RuntimeError({
          code: RuntimeErrorCode.PROCESS_CRASHED,
          message: `Process worker crashed: ${err.message}`,
          taskId,
          executionId,
          executor: "process",
          cause: err,
        })
      );
    }

    if (!this.isDestroyed && this.processes.size < this.targetSize) {
      this.spawnProcess();
    }
  }

  private handleProcessExit(
    pooled: PooledProcess,
    exitCode: number | null,
    signal: NodeJS.Signals | null
  ): void {
    this.eventEmitter?.emit("worker:exit", {
      workerId: pooled.id,
      code: exitCode,
      signal,
    });

    if (pooled.busy && pooled.currentReject) {
      const capturedStderr = Buffer.concat(pooled.currentStderrChunks).toString("utf-8").trim();
      pooled.currentReject(
        RuntimeError.processFailed(exitCode, signal, capturedStderr || undefined, {
          taskId: pooled.currentTaskId,
          executionId: pooled.currentExecutionId,
          executor: "process",
        })
      );
    }

    this.resetProcessState(pooled);
    this.readyProcesses.delete(pooled.id);
    this.processes.delete(pooled.id);

    if (!this.isDestroyed && this.processes.size < this.targetSize) {
      this.spawnProcess();
    }
  }

  private resetProcessState(pooled: PooledProcess): void {
    pooled.busy = false;
    pooled.currentExecutionId = undefined;
    pooled.currentTaskId = undefined;
    pooled.currentResolve = undefined;
    pooled.currentReject = undefined;
    pooled.currentStderrChunks = [];
    pooled.currentStderrBytes = 0;
  }

  private shiftPending(): PendingProcessExecution | undefined {
    if (this.waitQueueHead >= this.waitQueue.length) {
      return undefined;
    }
    const item = this.waitQueue[this.waitQueueHead];
    this.waitQueue[this.waitQueueHead] = undefined as unknown as PendingProcessExecution;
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

    for (const pooled of this.processes.values()) {
      while (this.waitQueueHead < this.waitQueue.length) {
        if (pooled.busy) break;

        const pending = this.shiftPending();
        if (!pending) break;

        if (pending.signal?.aborted) {
          pending.reject(
            RuntimeError.cancelled(String(pending.signal.reason ?? "Aborted before dispatch"), {
              taskId: pending.payload.taskId,
              executionId: pending.payload.executionId,
              executor: "process",
            })
          );
          continue;
        }

        const { fnId, fnCode } = getFnPayload(pending.payload.fn, pending.payload.modulePath);
        const isKnownFn = Boolean(fnId && pooled.knownFnIds.has(fnId));

        const message = {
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
        pooled.currentTaskId = pending.payload.taskId;
        pooled.currentResolve = pending.resolve;
        pooled.currentReject = pending.reject;
        pooled.currentStderrChunks = [];
        pooled.currentStderrBytes = 0;

        try {
          pooled.child.send(message);
          if (fnId && !isKnownFn) {
            if (pooled.knownFnIds.size >= MAX_PROCESS_KNOWN_FNS) {
              const oldestFnId = pooled.knownFnIds.values().next().value;
              if (oldestFnId !== undefined) pooled.knownFnIds.delete(oldestFnId);
            }
            pooled.knownFnIds.add(fnId);
          }
        } catch (err) {
          this.resetProcessState(pooled);
          pending.reject(
            RuntimeError.from(err, {
              taskId: pending.payload.taskId,
              executionId: pending.payload.executionId,
              executor: "process",
            })
          );
        }
      }
      if (this.waitQueueHead >= this.waitQueue.length) break;
    }
  }
}
