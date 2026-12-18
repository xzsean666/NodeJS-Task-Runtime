/**
 * Main TaskRuntime aggregation class.
 */

import type {
  RuntimeOptions,
  TaskOptions,
  CliTaskOptions,
  BatchOptions,
  RuntimeStats,
  RuntimeHealth,
  ActiveTaskInfo,
  TaskHandler,
  ExecutorType,
  LifecycleState,
  TaskMiddleware,
} from "./types.js";
import { LifecycleManager } from "./lifecycle.js";
import { ExecutionContext } from "./execution.js";
import { TaskScheduler } from "../scheduler/scheduler.js";
import { randomUUID } from "node:crypto";
import { ThreadExecutor } from "../executors/thread/executor.js";
import { ProcessExecutor } from "../executors/process/executor.js";
import { CLIExecutor } from "../executors/cli/executor.js";
import {
  RuntimeEventEmitter,
  type RuntimeEventMap,
  type RuntimeEventListener,
} from "../observability/events.js";
import { MetricsCollector } from "../observability/metrics.js";
import { createTaskCallable, type TaskCallable } from "./task.js";
import { withRetry } from "../execution/retry.js";
import { withTimeout } from "../execution/timeout.js";
import { normalizeRetryOptions } from "../execution/retry.js";
import type { Executor } from "./executor.js";
import { resolveWorkerCount } from "../resource/cpu.js";
import { parseMemoryLimit } from "../resource/memory.js";
import type { ResourceLimits } from "../resource/limits.js";
import type { Logger } from "../observability/logger.js";
import { RuntimeError, RuntimeErrorCode } from "../execution/error.js";

function validateRuntimeOptions(options: RuntimeOptions): void {
  if (
    typeof options.workers === "number" &&
    (!Number.isFinite(options.workers) || options.workers < 1)
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid workers option: ${options.workers}. Must be a positive number, 'auto', 'max', or 'all'`,
    });
  }
  if (
    options.maxConcurrency !== undefined &&
    (!Number.isFinite(options.maxConcurrency) || options.maxConcurrency < 0)
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid maxConcurrency option: ${options.maxConcurrency}. Must be >= 0`,
    });
  }
  if (
    options.maxQueueSize !== undefined &&
    (!Number.isFinite(options.maxQueueSize) || options.maxQueueSize < 0)
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid maxQueueSize option: ${options.maxQueueSize}. Must be >= 0`,
    });
  }
  if (
    options.defaultTimeout !== undefined &&
    (!Number.isFinite(options.defaultTimeout) || options.defaultTimeout < 0)
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid defaultTimeout option: ${options.defaultTimeout}. Must be >= 0`,
    });
  }
  if (
    options.shutdownTimeout !== undefined &&
    (!Number.isFinite(options.shutdownTimeout) || options.shutdownTimeout < 0)
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid shutdownTimeout option: ${options.shutdownTimeout}. Must be >= 0`,
    });
  }
  if (
    options.overflowStrategy !== undefined &&
    options.overflowStrategy !== "reject" &&
    options.overflowStrategy !== "drop_oldest"
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid overflowStrategy option: ${String(options.overflowStrategy)}`,
    });
  }
  if (
    options.defaultExecutor !== undefined &&
    options.defaultExecutor !== "thread" &&
    options.defaultExecutor !== "process" &&
    options.defaultExecutor !== "cli"
  ) {
    throw new RuntimeError({
      code: RuntimeErrorCode.INVALID_ARGUMENT,
      message: `Invalid defaultExecutor option: ${String(options.defaultExecutor)}`,
    });
  }
}

export class TaskRuntime {
  readonly options: RuntimeOptions;
  readonly events: RuntimeEventEmitter;
  private readonly lifecycle: LifecycleManager;
  private readonly metrics: MetricsCollector;
  private readonly scheduler: TaskScheduler;
  private readonly middlewares: TaskMiddleware[] = [];

  private readonly threadExecutor: ThreadExecutor;
  private readonly processExecutor: ProcessExecutor;
  private readonly cliExecutor: CLIExecutor;
  private readonly hasExplicitMaxConcurrency: boolean;
  private readonly resolvedResource?: ResourceLimits;
  private readonly createdAt = Date.now();
  private signalHandlersCleanup?: () => void;

  constructor(options: RuntimeOptions = {}) {
    validateRuntimeOptions(options);
    this.options = options;
    this.events = new RuntimeEventEmitter(
      options.logger
        ? (event, err) => {
            options.logger?.error(
              `Event listener error on "${event}": ${err instanceof Error ? err.message : String(err)}`
            );
          }
        : undefined
    );
    this.metrics = new MetricsCollector(this.events);

    if (options.logger) {
      this.bindLogger(options.logger);
    }

    if (options.middlewares && options.middlewares.length > 0) {
      this.middlewares.push(...options.middlewares);
    }

    this.lifecycle = new LifecycleManager({
      eventEmitter: this.events,
      shutdownTimeout: options.shutdownTimeout,
    });

    const defaultWorkerCount = resolveWorkerCount(options.workers);
    this.hasExplicitMaxConcurrency = options.maxConcurrency !== undefined;
    const resolvedMaxConcurrency =
      options.maxConcurrency !== undefined
        ? options.maxConcurrency
        : options.defaultExecutor === "cli"
        ? 0
        : defaultWorkerCount;

    let resolvedResource = options.resource ? { ...options.resource } : undefined;
    if (options.memory) {
      const memoryMb = parseMemoryLimit(options.memory);
      if (memoryMb > 0) {
        resolvedResource = {
          ...resolvedResource,
          maxMemoryMb: memoryMb,
        };
      }
    }
    this.resolvedResource = resolvedResource;

    this.scheduler = new TaskScheduler({
      maxConcurrency: resolvedMaxConcurrency,
      maxQueueSize: options.maxQueueSize,
      overflowStrategy: options.overflowStrategy,
      eventEmitter: this.events,
      lifecycleManager: this.lifecycle,
    });

    // Link scheduler idle status with lifecycle draining
    this.lifecycle.setDrainChecker(
      () => this.scheduler.pendingCount === 0 && this.scheduler.runningCount === 0
    );

    this.threadExecutor = new ThreadExecutor(
      {
        size: defaultWorkerCount,
        resource: resolvedResource,
        maxTasksPerWorker: options.maxTasksPerWorker,
      },
      this.events
    );
    this.processExecutor = new ProcessExecutor(
      {
        size: defaultWorkerCount,
        resource: resolvedResource,
        maxTasksPerWorker: options.maxTasksPerWorker,
        pooled: options.processPool,
      },
      this.events
    );
    this.cliExecutor = new CLIExecutor();

    if (options.handleSignals) {
      const onSignal = () => {
        this.shutdown().catch(() => {});
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      this.signalHandlersCleanup = () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      };
    }

    if (options.eager) {
      this.warmup().catch(() => {});
    }
  }

  get state(): LifecycleState {
    return this.lifecycle.state;
  }

  /**
   * Pre-spawns all worker threads (and process pool if defaultExecutor is 'process')
   * and waits until they are fully initialized and ready.
   */
  async warmup(): Promise<void> {
    if (this.options.defaultExecutor === "process") {
      await this.processExecutor.warmup();
      return;
    }
    await this.threadExecutor.warmup();
  }

  /**
   * Checks worker thread responsiveness via PING/PONG heartbeat.
   */
  async pingWorkers(timeoutMs?: number): Promise<boolean> {
    return this.threadExecutor.ping(timeoutMs);
  }

  /**
   * Registers a global middleware executed around every task.
   */
  use(middleware: TaskMiddleware): this {
    this.middlewares.push(middleware);
    return this;
  }

  /**
   * Dynamically resizes the worker thread pool (and process pool when applicable).
   */
  resizeWorkers(newSize: number): void {
    this.threadExecutor.resize(newSize);
    if (this.options.defaultExecutor === "process") {
      this.processExecutor.resize(newSize);
    }
    if (
      !this.hasExplicitMaxConcurrency &&
      this.options.defaultExecutor !== "cli"
    ) {
      this.scheduler.setMaxConcurrency(Math.max(1, Math.floor(newSize)));
    }
  }

  task<TInput = unknown, TOutput = unknown>(
    handler: TaskHandler<TInput, TOutput> | string,
    taskOptions: TaskOptions<TInput> = {}
  ): TaskCallable<TInput, TOutput> {
    const executorRunner = (
      input: TInput,
      runOptions: Partial<TaskOptions<TInput>> = {}
    ): Promise<TOutput> => {
      const mergedOptions: TaskOptions<TInput> = {
        ...taskOptions,
        ...runOptions,
      };
      if (!mergedOptions.resource && this.resolvedResource) {
        mergedOptions.resource = this.resolvedResource;
      }

      const retryOpts = normalizeRetryOptions(
        mergedOptions.retry ?? this.options.defaultRetry
      );

      const timeoutMs =
        mergedOptions.timeout ?? this.options.defaultTimeout ?? 0;

      const executorType =
        mergedOptions.executor ?? this.options.defaultExecutor ?? "thread";

      const rootTaskId = mergedOptions.taskId ?? `task_${randomUUID()}`;

      const activeMiddlewares: TaskMiddleware[] = [
        ...this.middlewares,
        ...(mergedOptions.middlewares ?? []),
      ];

      return withRetry(
        (attempt) => {
          const context = new ExecutionContext<TInput, TOutput>({
            taskId: rootTaskId,
            input,
            options: mergedOptions,
            executorType,
            retryCount: attempt - 1,
            taskName: mergedOptions.name,
            priority: mergedOptions.priority,
            onProgress: (progEvent) => {
              this.events.emit("task:progress", progEvent);
            },
          });

          // Attach handler function to context
          if (typeof handler === "function") {
            (context as any).handler = handler;
          } else if (typeof handler === "string") {
            const trimmed = handler.trim();
            const isCodeString =
              trimmed.includes("\n") ||
              trimmed.includes("=>") ||
              trimmed.includes("{") ||
              trimmed.startsWith("function") ||
              trimmed.startsWith("async") ||
              trimmed.startsWith("(");

            if (isCodeString) {
              (context as any).handler = handler;
            } else {
              context.options.metadata = {
                ...context.options.metadata,
                modulePath: handler,
              };
            }
          }

          const executor = this.getExecutor(executorType);

          const coreExecution = () => {
            const execPromise = () => this.scheduler.submit(context, executor);

            if (timeoutMs > 0) {
              return withTimeout(execPromise, {
                timeoutMs,
                taskId: context.taskId,
                executionId: context.executionId,
                executor: executorType,
                onTimeout: async () => {
                  const stage = context.status === "queued" ? "queued" : "running";
                  context.markTimedOut(timeoutMs);
                  this.events.emit("task:timeout", {
                    taskId: context.taskId,
                    executionId: context.executionId,
                    taskName: mergedOptions.name,
                    timeoutMs,
                    stage,
                  });
                  await executor.terminate(context.executionId, "Timeout");
                },
              });
            }

            return execPromise();
          };

          // Apply middleware chain if present
          if (activeMiddlewares.length > 0) {
            let index = -1;
            const dispatchMiddleware = (i: number): Promise<TOutput> => {
              if (i <= index) {
                return Promise.reject(new Error("next() called multiple times in middleware"));
              }
              index = i;
              if (i === activeMiddlewares.length) {
                return coreExecution();
              }
              const fn = activeMiddlewares[i];
              return Promise.resolve(
                fn(context, () => dispatchMiddleware(i + 1))
              );
            };
            return dispatchMiddleware(0);
          }

          return coreExecution();
        },
        retryOpts,
        (retryEvent) => {
          this.events.emit("task:retry", {
            taskId: retryEvent.error.taskId ?? "unknown",
            executionId: retryEvent.error.executionId ?? "unknown",
            taskName: mergedOptions.name,
            attempt: retryEvent.attempt,
            maxAttempts: retryEvent.maxAttempts,
            delayMs: retryEvent.delayMs,
            error: retryEvent.error,
          });
        },
        mergedOptions.signal
      );
    };

    return createTaskCallable(executorRunner, taskOptions, {
      getDefaultChunkDivisor: () =>
        this.threadExecutor.stats().total || resolveWorkerCount(this.options.workers),
    });
  }

  cli<TInput = unknown, TOutput = unknown>(
    command: string | ((input: TInput, context: any) => string),
    cliOptions: CliTaskOptions<TInput> = { command }
  ): TaskCallable<TInput, TOutput> {
    const fullOptions: TaskOptions<TInput> = {
      ...cliOptions,
      executor: "cli",
      command: cliOptions.command ?? command,
      metadata: {
        ...cliOptions.metadata,
        command: typeof command === "string" ? command : undefined,
      },
    };

    return this.task<TInput, TOutput>(
      typeof command === "string" ? command : "dynamic-cli",
      fullOptions
    );
  }

  /**
   * Chains multiple tasks or functions into a sequential pipeline with end-to-end type safety.
   */
  pipeline<T1, T2>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2)
  ): TaskCallable<T1, T2>;
  pipeline<T1, T2, T3>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3)
  ): TaskCallable<T1, T3>;
  pipeline<T1, T2, T3, T4>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3),
    t3: TaskCallable<T3, T4> | ((arg: T3) => Promise<T4> | T4)
  ): TaskCallable<T1, T4>;
  pipeline<T1, T2, T3, T4, T5>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3),
    t3: TaskCallable<T3, T4> | ((arg: T3) => Promise<T4> | T4),
    t4: TaskCallable<T4, T5> | ((arg: T4) => Promise<T5> | T5)
  ): TaskCallable<T1, T5>;
  pipeline<T1, T2, T3, T4, T5, T6>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3),
    t3: TaskCallable<T3, T4> | ((arg: T3) => Promise<T4> | T4),
    t4: TaskCallable<T4, T5> | ((arg: T4) => Promise<T5> | T5),
    t5: TaskCallable<T5, T6> | ((arg: T5) => Promise<T6> | T6)
  ): TaskCallable<T1, T6>;
  pipeline<T1, T2, T3, T4, T5, T6, T7>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3),
    t3: TaskCallable<T3, T4> | ((arg: T3) => Promise<T4> | T4),
    t4: TaskCallable<T4, T5> | ((arg: T4) => Promise<T5> | T5),
    t5: TaskCallable<T5, T6> | ((arg: T5) => Promise<T6> | T6),
    t6: TaskCallable<T6, T7> | ((arg: T6) => Promise<T7> | T7)
  ): TaskCallable<T1, T7>;
  pipeline<T1, T2, T3, T4, T5, T6, T7, T8>(
    t1: TaskCallable<T1, T2> | ((arg: T1) => Promise<T2> | T2),
    t2: TaskCallable<T2, T3> | ((arg: T2) => Promise<T3> | T3),
    t3: TaskCallable<T3, T4> | ((arg: T3) => Promise<T4> | T4),
    t4: TaskCallable<T4, T5> | ((arg: T4) => Promise<T5> | T5),
    t5: TaskCallable<T5, T6> | ((arg: T5) => Promise<T6> | T6),
    t6: TaskCallable<T6, T7> | ((arg: T6) => Promise<T7> | T7),
    t7: TaskCallable<T7, T8> | ((arg: T7) => Promise<T8> | T8)
  ): TaskCallable<T1, T8>;
  pipeline(
    ...tasks: Array<TaskCallable<any, any> | ((input: any) => any)>
  ): TaskCallable<any, any> {
    if (tasks.length === 0) {
      throw new Error("Pipeline requires at least one task");
    }

    let current =
      typeof tasks[0] === "function" && "batch" in tasks[0]
        ? (tasks[0] as TaskCallable<any, any>)
        : this.task(tasks[0] as any);

    for (let i = 1; i < tasks.length; i++) {
      current = current.pipe(tasks[i] as any);
    }

    return current;
  }

  async all<T>(tasks: Array<(() => Promise<T>) | Promise<T>>): Promise<T[]> {
    const promises = tasks.map((t) => (typeof t === "function" ? t() : t));
    return Promise.all(promises);
  }

  /**
   * High-performance multi-core parallel array processing across worker threads.
   * Automatically partitions work into chunks for maximum throughput.
   */
  async map<TIn = unknown, TOut = unknown>(
    items: TIn[],
    handler: TaskHandler<TIn, TOut> | string,
    options?: BatchOptions<TIn>
  ): Promise<TOut[]> {
    const task = this.task(handler, options);
    const chunkedOptions: BatchOptions<TIn> = {
      chunked: true,
      ...options,
    };
    return task.batch(items, chunkedOptions);
  }

  /**
   * Executes a side-effect task across an array in parallel.
   */
  async each<TIn = unknown>(
    items: TIn[],
    handler: TaskHandler<TIn, void> | string,
    options?: BatchOptions<TIn>
  ): Promise<void> {
    await this.map(items, handler, options);
  }

  /**
   * Runs multiple tasks or functions in parallel, returning all results.
   */
  async parallel<T>(
    tasks: Array<(() => Promise<T>) | Promise<T> | TaskCallable<any, T>>
  ): Promise<T[]> {
    const promises = tasks.map((t) => {
      if (typeof t === "function") {
        return (t as any)();
      }
      return t;
    });
    return Promise.all(promises);
  }

  stats(): RuntimeStats {
    const threadStats = this.threadExecutor.stats();
    return this.metrics.getStats(threadStats);
  }

  /**
   * Returns a production health and readiness snapshot for /healthz and /readyz endpoints.
   */
  health(): RuntimeHealth {
    const state = this.state;
    const threadStats = this.threadExecutor.stats();
    const processStats = this.processExecutor.stats();
    const stats = this.metrics.getStats(threadStats);
    const maxSize =
      this.options.maxQueueSize && this.options.maxQueueSize > 0
        ? this.options.maxQueueSize
        : 0;
    const pending = this.scheduler.pendingCount;
    const utilization = maxSize > 0 ? Math.min(1, pending / maxSize) : 0;

    let status: RuntimeHealth["status"] = "healthy";
    if (state === "stopped" || state === "draining") {
      status = "unhealthy";
    } else if (maxSize > 0 && utilization >= 0.9) {
      status = "degraded";
    }

    return {
      status,
      state,
      uptimeMs: Date.now() - this.createdAt,
      workers: {
        active: threadStats.active,
        idle: threadStats.idle ?? 0,
        total: threadStats.total ?? 0,
      },
      processes: {
        active: processStats.active,
        idle: processStats.idle ?? 0,
        total: processStats.total ?? 0,
      },
      queue: {
        pending,
        maxSize,
        utilization: Math.round(utilization * 1000) / 1000,
      },
      stats,
    };
  }

  /**
   * Returns a real-time snapshot of all currently active task executions.
   */
  getActiveTasks(): ActiveTaskInfo[] {
    const executions = this.lifecycle.getActiveExecutions();
    return executions.map((ctx) => ({
      taskId: ctx.taskId,
      executionId: ctx.executionId,
      taskName: ctx.taskName,
      executor: ctx.executorType,
      status: ctx.status,
      durationMs: ctx.startedAt ? Date.now() - ctx.startedAt : 0,
      progress: ctx.progress,
      priority: ctx.priority,
      retryCount: ctx.retryCount,
    }));
  }

  on<K extends keyof RuntimeEventMap>(
    event: K,
    listener: RuntimeEventListener<K>
  ): this {
    this.events.on(event, listener);
    return this;
  }

  once<K extends keyof RuntimeEventMap>(
    event: K,
    listener: RuntimeEventListener<K>
  ): this {
    this.events.once(event, listener);
    return this;
  }

  off<K extends keyof RuntimeEventMap>(
    event: K,
    listener: RuntimeEventListener<K>
  ): this {
    this.events.off(event, listener);
    return this;
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    await this.lifecycle.shutdown(timeoutMs);
    await this.destroy();
  }

  async destroy(): Promise<void> {
    if (this.signalHandlersCleanup) {
      this.signalHandlersCleanup();
      this.signalHandlersCleanup = undefined;
    }
    this.lifecycle.forceStop();
    this.scheduler.clear("Runtime destroyed");
    await Promise.allSettled([
      this.threadExecutor.destroy(),
      this.processExecutor.destroy(),
      this.cliExecutor.destroy(),
    ]);
  }

  private bindLogger(logger: Logger): void {
    this.events.on("lifecycle:change", ({ from, to }) => {
      logger.info(`Runtime lifecycle changed: ${from} -> ${to}`);
    });
    this.events.on(
      "task:start",
      ({ taskId, taskName, executor, retryCount }) => {
        logger.debug(
          `Task started: [${taskId}] ${taskName ?? "anonymous"} (executor: ${executor}, attempt: ${retryCount + 1})`
        );
      }
    );
    this.events.on("task:complete", ({ taskId, taskName, durationMs }) => {
      logger.debug(
        `Task completed: [${taskId}] ${taskName ?? "anonymous"} in ${durationMs}ms`
      );
    });
    this.events.on("task:error", ({ taskId, taskName, error, durationMs }) => {
      logger.error(
        `Task error: [${taskId}] ${taskName ?? "anonymous"} in ${durationMs}ms: ${error.message}`
      );
    });
    this.events.on("task:timeout", ({ taskId, taskName, timeoutMs }) => {
      logger.warn(
        `Task timed out: [${taskId}] ${taskName ?? "anonymous"} after ${timeoutMs}ms`
      );
    });
    this.events.on(
      "task:retry",
      ({ taskId, taskName, attempt, delayMs, error }) => {
        logger.warn(
          `Task retry: [${taskId}] ${taskName ?? "anonymous"} (attempt ${attempt}) waiting ${delayMs}ms due to: ${error.message}`
        );
      }
    );
    this.events.on("task:progress", ({ taskId, taskName, progress, message }) => {
      logger.debug(
        `Task progress: [${taskId}] ${taskName ?? "anonymous"}: ${progress}%${message ? ` - ${message}` : ""}`
      );
    });
    this.events.on("worker:spawn", ({ workerId, type }) => {
      logger.debug(`Worker spawned: [${workerId}] (type: ${type})`);
    });
    this.events.on("worker:crash", ({ workerId, error }) => {
      logger.error(`Worker crashed: [${workerId}]: ${error.message}`);
    });
  }

  private getExecutor(type: ExecutorType): Executor {
    switch (type) {
      case "thread":
        return this.threadExecutor;
      case "process":
        return this.processExecutor;
      case "cli":
        return this.cliExecutor;
      default:
        return this.threadExecutor;
    }
  }
}
