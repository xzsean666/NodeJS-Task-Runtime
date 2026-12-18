/**
 * Core type definitions for Node.js Task Runtime SDK
 */

import type { Logger } from "../observability/logger.js";
import type { ResourceLimits } from "../resource/limits.js";
import type { RuntimeError } from "../execution/error.js";

/**
 * Lifecycle state of the runtime.
 */
export type LifecycleState = "created" | "running" | "draining" | "stopped";

/**
 * Execution status for individual tasks.
 */
export type ExecutionStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

/**
 * Executor backend type.
 */
export type ExecutorType = "thread" | "process" | "cli";

/**
 * Data format for process/CLI stdin/stdout.
 */
export type DataFormat = "json" | "string" | "binary" | "inherit" | "ignore";

/**
 * Retry backoff strategies.
 */
export type BackoffStrategy = "fixed" | "linear" | "exponential";

/**
 * Detailed retry options.
 */
export interface RetryOptions {
  /**
   * Maximum number of execution attempts (including the initial attempt).
   * For example, attempts: 3 means 1 initial run + up to 2 retries.
   */
  attempts: number;

  /**
   * Backoff strategy: 'fixed', 'linear', or 'exponential'. Default: 'exponential'.
   */
  backoff?: BackoffStrategy;

  /**
   * Base delay in milliseconds between retries. Default: 100ms.
   */
  delay?: number;

  /**
   * Maximum delay in milliseconds between retries. Default: 30000ms (30s).
   */
  maxDelay?: number;

  /**
   * Enable randomized jitter to prevent thundering herds / retry storms. Default: false.
   */
  jitter?: boolean;

  /**
   * Optional predicate to decide whether a given error should trigger a retry.
   */
  retryIf?: (error: RuntimeError) => boolean;
}

/**
 * Task execution configuration options.
 */
export interface TaskOptions<TInput = unknown> {
  /**
   * Optional custom task ID for distributed tracing and tracking.
   */
  taskId?: string;

  /**
   * Human-readable task name.
   */
  name?: string;

  /**
   * Numeric priority. Higher numbers run first. Default: 0.
   */
  priority?: number;

  /**
   * Maximum concurrent executions for this specific task. Default: unlimited (bounded by global concurrency).
   */
  concurrency?: number;

  /**
   * Execution timeout in milliseconds. Default: 0 (no timeout).
   */
  timeout?: number;

  /**
   * Retry configuration: number of attempts or full RetryOptions.
   */
  retry?: number | RetryOptions;

  /**
   * Preferred executor backend.
   */
  executor?: ExecutorType;

  /**
   * Resource constraints (e.g. max memory limit).
   */
  resource?: ResourceLimits;

  /**
   * Working directory for CLI / Process execution.
   */
  cwd?: string;

  /**
   * Environment variables for CLI / Process execution.
   */
  env?: Record<string, string>;

  /**
   * Inherit parent process environment variables for CLI / Process execution.
   * Default: true. Set to false to avoid leaking parent secrets into child processes.
   */
  inheritEnv?: boolean;

  /**
   * External AbortSignal for task cancellation.
   */
  signal?: AbortSignal;

  /**
   * CLI command or binary path (or dynamic command resolver).
   */
  command?: string | ((input: TInput, context: any) => string);

  /**
   * CLI argument builder or static arguments.
   */
  args?: string[] | ((input: TInput, context: any) => string[]);

  /**
   * Standard input data protocol.
   */
  stdin?: "json" | "string" | "binary" | "pipe" | "ignore";

  /**
   * Standard output data protocol.
   */
  stdout?: DataFormat;

  /**
   * Standard error data protocol.
   */
  stderr?: DataFormat;

  /**
   * Task-level middlewares/interceptors executed around the task.
   */
  middlewares?: TaskMiddleware[];

  /**
   * Transferable objects (ArrayBuffer, MessagePort) for zero-copy Worker Thread transfers.
   */
  transferList?: readonly any[];

  /**
   * Maximum buffer size in bytes for CLI/Process stdout/stderr before aborting.
   * Default: 10485760 (10MB).
   */
  maxBuffer?: number;

  /**
   * Real-time callback hook for stdout chunks (e.g. for streaming, live logging).
   */
  onStdout?: (chunk: Buffer) => void;

  /**
   * Real-time callback hook for stderr chunks.
   */
  onStderr?: (chunk: Buffer) => void;

  /**
   * Automatic cleanup strategy for temporary files created via context.createTempFile().
   * - 'on_error' (default): Automatically deletes temp files if the task fails, times out, or is cancelled.
   * - 'always' (or true): Deletes temp files upon task completion, regardless of success or failure.
   * - false: Does not automatically delete temp files (caller manages cleanup or calls context.cleanupTemp()).
   */
  autoCleanTemp?: boolean | "on_error" | "always";

  /**
   * Custom metadata attached to task.
   */
  metadata?: Record<string, unknown>;
}

/**
 * Task function signature.
 */
export type TaskHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput
) => Promise<TOutput> | TOutput;

/**
 * Task middleware / interceptor function signature.
 */
export type TaskMiddleware = (
  context: any,
  next: () => Promise<any>
) => Promise<any>;

/**
 * Batch execution options.
 */
export interface BatchOptions<TInput = unknown> extends Partial<TaskOptions<TInput>> {
  /**
   * Maximum concurrent tasks executed simultaneously in this batch.
   * Defaults to unbounded (scheduled via runtime/task concurrency limits).
   */
  batchConcurrency?: number;

  /**
   * Size of chunks to partition inputs into for accelerated batching.
   * Workers process chunks in parallel with minimal IPC serialization overhead.
   */
  chunkSize?: number;

  /**
   * Automatically partition inputs into chunks matching the worker pool size.
   */
  chunked?: boolean;
}

/**
 * Queue overflow handling strategy when queue reaches maxQueueSize.
 */
export type QueueOverflowStrategy = "reject" | "drop_oldest";

/**
 * CLI Task definition options.
 */
export interface CliTaskOptions<TInput = unknown>
  extends Omit<TaskOptions<TInput>, "executor" | "args"> {
  /**
   * The command or binary path to execute, or a function resolving it dynamically.
   */
  command: string | ((input: TInput, context: any) => string);

  /**
   * CLI argument builder or static arguments.
   */
  args?: string[] | ((input: TInput, context: any) => string[]);
}

/**
 * Task runtime global options.
 */
export interface RuntimeOptions {
  /**
   * Number of worker threads, or 'auto' (cores - 1), or 'max' / 'all' (100% of cores). Default: 'auto'.
   */
  workers?: number | "auto" | "max" | "all";

  /**
   * Maximum memory limit per worker/process (e.g. '2GB', '4GB', 4096).
   * Automatically sets V8 max-old-space-size and worker resource limits.
   */
  memory?: string | number;

  /**
   * Resource constraints (e.g. max memory limit, cpu quota).
   */
  resource?: ResourceLimits;

  /**
   * Maximum number of tasks a worker thread executes before being gracefully recycled.
   * Helps prevent V8 heap fragmentation and memory leaks in long-running services.
   * Default: 0 (no recycling).
   */
  maxTasksPerWorker?: number;

  /**
   * Whether to eagerly spawn worker threads on runtime creation. Default: false (lazy initialization).
   */
  eager?: boolean;

  /**
   * Maximum global concurrency across all tasks. Default: 0 (unlimited / pool size bounded).
   */
  maxConcurrency?: number;

  /**
   * Maximum scheduler queue size before triggering backpressure / overflow strategy.
   * Default: 0 (unlimited queue depth).
   */
  maxQueueSize?: number;

  /**
   * Strategy when queue exceeds maxQueueSize ('reject' or 'drop_oldest'). Default: 'reject'.
   */
  overflowStrategy?: QueueOverflowStrategy;

  /**
   * Global default timeout in milliseconds. Default: 0 (no timeout).
   */
  defaultTimeout?: number;

  /**
   * Global default retry configuration.
   */
  defaultRetry?: number | RetryOptions;

  /**
   * Global default executor backend. Default: 'thread'.
   */
  defaultExecutor?: ExecutorType;

  /**
   * Global runtime middlewares applied to all tasks.
   */
  middlewares?: TaskMiddleware[];

  /**
   * Logger adapter.
   */
  logger?: Logger;

  /**
   * Graceful shutdown timeout in milliseconds. Default: 10000ms.
   */
  shutdownTimeout?: number;

  /**
   * Register SIGINT/SIGTERM process handlers to trigger graceful shutdown automatically.
   * Default: false.
   */
  handleSignals?: boolean;

  /**
   * Enable persistent process pooling for ProcessExecutor tasks.
   * Default: true. Set to false to force spawning a fresh child process per task.
   */
  processPool?: boolean;
}

/**
 * Task runtime metrics and statistics.
 */
export interface RuntimeStats {
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  timedOutTasks: number;
  retriedTasks: number;
  activeExecutions: number;
  queuedTasks: number;
  activeWorkers: number;
  idleWorkers: number;
  totalWorkers: number;
  averageDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  p99DurationMs: number;
  maxDurationMs: number;
}

/**
 * Runtime health & readiness snapshot suitable for /healthz and /readyz probes.
 */
export interface RuntimeHealth {
  status: "healthy" | "degraded" | "unhealthy";
  state: LifecycleState;
  uptimeMs: number;
  workers: {
    active: number;
    idle: number;
    total: number;
  };
  processes: {
    active: number;
    idle: number;
    total: number;
  };
  queue: {
    pending: number;
    maxSize: number;
    utilization: number;
  };
  stats: RuntimeStats;
}

/**
 * Snapshot information of an actively running task.
 */
export interface ActiveTaskInfo {
  taskId: string;
  executionId: string;
  taskName?: string;
  executor: ExecutorType;
  status: ExecutionStatus;
  durationMs: number;
  progress: number;
  priority: number;
  retryCount: number;
}
