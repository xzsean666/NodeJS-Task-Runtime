/**
 * Task representation and callable interface.
 */

import type { TaskOptions, BatchOptions } from "./types.js";
import { RuntimeError } from "../execution/error.js";

export interface TaskCallableHints {
  getDefaultChunkDivisor?: () => number;
}

export interface TaskCallable<TInput = unknown, TOutput = unknown> {
  (input: TInput, callOptions?: Partial<TaskOptions<TInput>>): Promise<TOutput>;
  readonly taskName?: string;
  readonly options: TaskOptions<TInput>;
  batch(inputs: TInput[], batchOptions?: BatchOptions<TInput>): Promise<TOutput[]>;
  batchSettled(
    inputs: TInput[],
    batchOptions?: BatchOptions<TInput>
  ): Promise<PromiseSettledResult<TOutput>[]>;
  map(inputs: TInput[], mapOptions?: BatchOptions<TInput>): Promise<TOutput[]>;
  pipe<TNextOutput>(
    nextTask:
      | TaskCallable<TOutput, TNextOutput>
      | ((input: TOutput) => Promise<TNextOutput> | TNextOutput)
  ): TaskCallable<TInput, TNextOutput>;
}

async function runWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  limit: number,
  fn: (item: TIn) => Promise<TOut>
): Promise<TOut[]> {
  if (limit <= 0 || items.length <= limit) {
    return Promise.all(items.map(fn));
  }
  const results: TOut[] = new Array(items.length);
  let currentIndex = 0;
  let hasError = false;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!hasError && currentIndex < items.length) {
      const idx = currentIndex++;
      try {
        results[idx] = await fn(items[idx]);
      } catch (err) {
        hasError = true;
        throw err;
      }
    }
  });

  await Promise.all(workers);
  return results;
}

async function runSettledWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  limit: number,
  fn: (item: TIn) => Promise<TOut>
): Promise<PromiseSettledResult<TOut>[]> {
  if (limit <= 0 || items.length <= limit) {
    return Promise.allSettled(items.map(fn));
  }
  const results: PromiseSettledResult<TOut>[] = new Array(items.length);
  let currentIndex = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      try {
        const val = await fn(items[idx]);
        results[idx] = { status: "fulfilled", value: val };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  });

  await Promise.all(workers);
  return results;
}

export function createTaskCallable<TInput = unknown, TOutput = unknown>(
  executorFn: (input: TInput, options?: Partial<TaskOptions<TInput>>) => Promise<TOutput>,
  options: TaskOptions<TInput> = {},
  hints?: TaskCallableHints
): TaskCallable<TInput, TOutput> {
  const callable = function (
    input: TInput,
    callOptions?: Partial<TaskOptions<TInput>>
  ): Promise<TOutput> {
    const mergedOptions = { ...options, ...callOptions };
    return executorFn(input, mergedOptions);
  } as TaskCallable<TInput, TOutput>;

  Object.defineProperty(callable, "taskName", {
    value: options.name,
    writable: false,
  });

  Object.defineProperty(callable, "options", {
    value: Object.freeze({ ...options }),
    writable: false,
  });

  callable.batch = function (
    inputs: TInput[],
    batchOptions?: BatchOptions<TInput>
  ): Promise<TOutput[]> {
    const concurrency = batchOptions?.batchConcurrency ?? 0;
    const effectiveExecutor = batchOptions?.executor ?? options.executor;
    const isChunked =
      effectiveExecutor !== "cli" &&
      Boolean(
        batchOptions?.chunked || (batchOptions?.chunkSize && batchOptions.chunkSize > 0)
      );

    if (isChunked && inputs.length > 0) {
      const defaultDivisor = Math.max(1, hints?.getDefaultChunkDivisor?.() ?? 4);
      const size =
        batchOptions?.chunkSize && batchOptions.chunkSize > 0
          ? batchOptions.chunkSize
          : Math.max(
              1,
              Math.ceil(inputs.length / (concurrency > 0 ? concurrency : defaultDivisor))
            );

      const chunks: TInput[][] = [];
      for (let i = 0; i < inputs.length; i += size) {
        chunks.push(inputs.slice(i, i + size));
      }

      const chunkMergedOptions = {
        ...batchOptions,
        metadata: {
          ...batchOptions?.metadata,
          isChunk: true,
        },
      };

      return runWithConcurrencyLimit(chunks, concurrency, async (chunk) => {
        return (callable as any)(chunk, chunkMergedOptions) as Promise<TOutput[]>;
      }).then((chunkResults) => chunkResults.flat());
    }

    return runWithConcurrencyLimit(inputs, concurrency, (item) =>
      callable(item, batchOptions)
    );
  };

  callable.batchSettled = function (
    inputs: TInput[],
    batchOptions?: BatchOptions<TInput>
  ): Promise<PromiseSettledResult<TOutput>[]> {
    const concurrency = batchOptions?.batchConcurrency ?? 0;
    return runSettledWithConcurrencyLimit(inputs, concurrency, (item) =>
      callable(item, batchOptions)
    );
  };

  callable.map = function (
    inputs: TInput[],
    mapOptions?: BatchOptions<TInput>
  ): Promise<TOutput[]> {
    return callable.batch(inputs, mapOptions);
  };

  callable.pipe = function <TNextOutput>(
    nextTask:
      | TaskCallable<TOutput, TNextOutput>
      | ((input: TOutput) => Promise<TNextOutput> | TNextOutput)
  ): TaskCallable<TInput, TNextOutput> {
    const nextTaskName = (nextTask as any).taskName ?? (nextTask as any).name ?? "pipe";
    const isTaskCallable =
      typeof nextTask === "function" &&
      "batch" in nextTask &&
      "pipe" in nextTask;
    const pipedFn = async (
      input: TInput,
      callOptions?: Partial<TaskOptions<TInput>>
    ): Promise<TNextOutput> => {
      const intermediate = await callable(input, callOptions);
      if (callOptions?.signal?.aborted) {
        throw RuntimeError.cancelled(
          callOptions.signal.reason ? String(callOptions.signal.reason) : "Pipeline aborted"
        );
      }
      if (isTaskCallable) {
        const forwardedOptions: Partial<TaskOptions<TOutput>> = {};
        if (callOptions?.signal !== undefined) forwardedOptions.signal = callOptions.signal;
        if (callOptions?.priority !== undefined) forwardedOptions.priority = callOptions.priority;
        return (nextTask as TaskCallable<TOutput, TNextOutput>)(intermediate, forwardedOptions);
      }
      if (typeof nextTask === "function") {
        return nextTask(intermediate);
      }
      return (nextTask as any)(intermediate);
    };

    return createTaskCallable<TInput, TNextOutput>(
      pipedFn,
      {
        ...options,
        name: `${options.name ?? "task"}->${nextTaskName}`,
      },
      hints
    );
  };

  return callable;
}
