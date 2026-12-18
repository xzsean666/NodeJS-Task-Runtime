/**
 * ProcessExecutor implementation for running tasks in isolated Node.js child processes.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import type { Executor, ExecutorStats } from "../../core/executor.js";
import type { ExecutionContext } from "../../core/execution.js";
import { writeToStdin, formatOutput, attachOutputCollectors } from "../../transport/protocol.js";
import { RuntimeError, RuntimeErrorCode } from "../../execution/error.js";
import type { ResourceLimits } from "../../resource/limits.js";
import type { RuntimeEventEmitter } from "../../observability/events.js";
import { ProcessPool } from "./pool.js";

const NODE_CHILD_RUNNER = `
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

let buffer = "";
process.stdin.setEncoding("utf-8");

process.stdin.on("data", (chunk) => {
  buffer += chunk;
});

process.stdin.on("end", async () => {
  try {
    if (!buffer.trim()) {
      process.exit(0);
    }
    const payload = JSON.parse(buffer);
    let fn;
    if (payload.modulePath) {
      const mod = await import(payload.modulePath);
      fn = payload.exportName
        ? mod[payload.exportName]
        : (typeof mod === "function"
            ? mod
            : (typeof mod?.default === "function"
                ? mod.default
                : (mod?.default?.default || mod)));
    } else if (payload.fnCode) {
      const trimmed = payload.fnCode.trim();
      if (
        trimmed.startsWith("async function") ||
        trimmed.startsWith("function") ||
        trimmed.startsWith("(") ||
        trimmed.includes("=>")
      ) {
        fn = (0, eval)("(" + trimmed + ")");
      } else if (trimmed.startsWith("async ")) {
        fn = (0, eval)("(async function " + trimmed.slice(6) + ")");
      } else {
        fn = (0, eval)("(function " + trimmed + ")");
      }
    } else {
      throw new Error("No function or module specified");
    }

    let result;
    if (payload.isChunk && Array.isArray(payload.input)) {
      const chunkLen = payload.input.length;
      const chunkResults = new Array(chunkLen);
      for (let i = 0; i < chunkLen; i++) {
        chunkResults[i] = await fn(payload.input[i]);
      }
      result = chunkResults;
    } else {
      result = await fn(payload.input);
    }

    if (result === undefined) {
      process.stdout.write("");
    } else {
      process.stdout.write(JSON.stringify(result));
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(err && err.stack ? err.stack : String(err));
    process.exit(1);
  }
});
`;

export interface ProcessExecutorOptions {
  size?: number | "auto" | "max" | "all";
  resource?: ResourceLimits;
  maxTasksPerWorker?: number;
  pooled?: boolean;
}

export class ProcessExecutor implements Executor {
  readonly type = "process" as const;
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private readonly options?: ProcessExecutorOptions;
  private readonly pool?: ProcessPool;

  constructor(options?: ProcessExecutorOptions, eventEmitter?: RuntimeEventEmitter) {
    this.options = options;
    if (options?.pooled !== false) {
      this.pool = new ProcessPool(
        {
          size: options?.size,
          resource: options?.resource,
          maxTasksPerWorker: options?.maxTasksPerWorker,
        },
        eventEmitter
      );
    }
  }

  async warmup(): Promise<void> {
    await this.pool?.warmup();
  }

  resize(newSize: number): void {
    this.pool?.resize(newSize);
  }

  private resolveModulePath(modulePath?: string, cwd?: string): string | undefined {
    if (!modulePath || typeof modulePath !== "string") return modulePath;
    try {
      if (path.isAbsolute(modulePath)) {
        return pathToFileURL(modulePath).href;
      }
      if (modulePath.startsWith(".") || modulePath.startsWith("/")) {
        return pathToFileURL(path.resolve(cwd ?? process.cwd(), modulePath)).href;
      }
    } catch {
      // Fallback to raw modulePath
    }
    return modulePath;
  }

  private requiresIsolatedProcess<TInput, TOutput>(context: ExecutionContext<TInput, TOutput>): boolean {
    const opts = context.options;
    const poolMemoryMb = this.options?.resource?.maxMemoryMb;
    const taskMemoryMb = opts.resource?.maxMemoryMb;
    return Boolean(
      opts.cwd ||
      opts.env ||
      opts.inheritEnv === false ||
      opts.maxBuffer !== undefined ||
      typeof opts.onStdout === "function" ||
      typeof opts.onStderr === "function" ||
      (taskMemoryMb !== undefined && taskMemoryMb !== poolMemoryMb)
    );
  }

  async execute<TInput, TOutput>(context: ExecutionContext<TInput, TOutput>): Promise<TOutput> {
    const fn = (context as any).handler ?? context.options.metadata?.fn;
    const rawModulePath = context.options.metadata?.modulePath as string | undefined;
    const modulePath = this.resolveModulePath(rawModulePath, context.options.cwd);
    const exportName = context.options.metadata?.exportName as string | undefined;
    const isChunk = Boolean(context.options.metadata?.isChunk);

    if (this.pool && !this.requiresIsolatedProcess(context)) {
      const onAbort = () => {
        this.pool?.terminateExecution(
          context.executionId,
          context.signal.reason ? String(context.signal.reason) : "Process task aborted"
        );
      };
      if (context.signal) {
        context.signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        const result = await this.pool.execute(
          {
            executionId: context.executionId,
            taskId: context.taskId,
            fn,
            modulePath,
            exportName,
            input: context.input,
            isChunk,
          },
          context.signal
        );
        return result as TOutput;
      } finally {
        if (context.signal) {
          context.signal.removeEventListener("abort", onAbort);
        }
      }
    }

    const fnCode = typeof fn === "function" ? fn.toString() : typeof fn === "string" ? fn : undefined;

    const payload = {
      fnCode,
      modulePath,
      exportName,
      input: context.input,
      isChunk,
    };

    const nodeArgs = ["-e", NODE_CHILD_RUNNER];
    const memoryMb = context.options.resource?.maxMemoryMb ?? this.options?.resource?.maxMemoryMb;
    if (memoryMb) {
      nodeArgs.unshift(`--max-old-space-size=${memoryMb}`);
    }

    return new Promise<TOutput>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, nodeArgs, {
          cwd: context.options.cwd ?? process.cwd(),
          env:
            context.options.inheritEnv === false
              ? { ...context.options.env }
              : { ...process.env, ...context.options.env },
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err: any) {
        reject(
          new RuntimeError({
            code: RuntimeErrorCode.PROCESS_FAILED,
            message: `Failed to spawn process: ${err.message}`,
            taskId: context.taskId,
            executionId: context.executionId,
            executor: "process",
            cause: err,
          })
        );
        return;
      }

      this.activeProcesses.set(context.executionId, child);

      const maxBuffer =
        context.options.maxBuffer ??
        (context.options.metadata?.maxBuffer as number | undefined) ??
        10 * 1024 * 1024;
      const collector = attachOutputCollectors(child, {
        maxBuffer,
        onStdout: (context.options as any).onStdout,
        onStderr: (context.options as any).onStderr,
      });

      let killTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {}
          }, 1000);
          killTimer?.unref();
        } catch {}
      };

      const cleanupSignal = () => {
        if (killTimer) clearTimeout(killTimer);
        if (context.signal) {
          context.signal.removeEventListener("abort", onAbort);
        }
      };

      if (context.signal) {
        if (context.signal.aborted) {
          onAbort();
        } else {
          context.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      if (child.stdin) {
        child.stdin.on("error", () => {
          // Suppress EPIPE errors if child process terminates early
        });
        try {
          writeToStdin(child.stdin, payload, "json");
        } catch (err) {
          try {
            child.kill("SIGKILL");
          } catch {}
          cleanupSignal();
          this.activeProcesses.delete(context.executionId);
          reject(err);
          return;
        }
      }

      child.on("error", (err: Error) => {
        cleanupSignal();
        this.activeProcesses.delete(context.executionId);
        reject(
          new RuntimeError({
            code: RuntimeErrorCode.PROCESS_FAILED,
            message: `Process execution error: ${err.message}`,
            taskId: context.taskId,
            executionId: context.executionId,
            executor: "process",
            cause: err,
          })
        );
      });

      child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
        cleanupSignal();
        this.activeProcesses.delete(context.executionId);

        const stdoutBuffer = Buffer.concat(collector.stdoutChunks);
        const stderrBuffer = Buffer.concat(collector.stderrChunks);
        const stderrStr = stderrBuffer.toString("utf-8").trim();

        if (collector.overflow) {
          reject(
            RuntimeError.bufferOverflow(maxBuffer, {
              taskId: context.taskId,
              executionId: context.executionId,
              executor: "process",
              stderr: stderrStr,
            })
          );
          return;
        }

        if (exitCode !== 0 || signal) {
          if (context.isAborted) {
            reject(
              RuntimeError.cancelled(
                context.signal?.reason ? String(context.signal.reason) : "Process was aborted",
                {
                  taskId: context.taskId,
                  executionId: context.executionId,
                  executor: "process",
                  exitCode,
                  signal,
                  stderr: stderrStr,
                }
              )
            );
          } else {
            reject(
              RuntimeError.processFailed(exitCode, signal, stderrStr, {
                taskId: context.taskId,
                executionId: context.executionId,
                executor: "process",
              })
            );
          }
          return;
        }

        try {
          const result = formatOutput<TOutput>(stdoutBuffer, "json");
          resolve(result);
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
  }

  async terminate(executionId: string, reason = "Terminated by request"): Promise<void> {
    const child = this.activeProcesses.get(executionId);
    if (child) {
      try {
        child.kill("SIGKILL");
      } catch {}
      this.activeProcesses.delete(executionId);
      return;
    }
    await this.pool?.terminateExecution(executionId, reason);
  }

  stats(): ExecutorStats {
    const poolActive = this.pool?.activeProcesses ?? 0;
    const poolTotal = this.pool?.totalProcesses ?? 0;
    const poolIdle = this.pool?.idleProcesses ?? 0;
    return {
      active: poolActive + this.activeProcesses.size,
      idle: poolIdle,
      total: poolTotal,
    };
  }

  async destroy(): Promise<void> {
    for (const child of this.activeProcesses.values()) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    this.activeProcesses.clear();
    await this.pool?.destroy();
  }
}
