import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  createRuntime,
  ExecutionContext,
  PriorityQueue,
  RuntimeError,
  RuntimeErrorCode,
  TaskScheduler,
  TaskRuntimeModule,
  TASK_RUNTIME,
  parseCommandLine,
  WorkerPool,
} from "../../src/index.js";
import type { TaskRuntime } from "../../src/core/runtime.js";

describe("Comprehensive Audit Fixes & Optimizations", () => {
  let runtime: TaskRuntime | undefined;

  afterEach(async () => {
    if (runtime) {
      await runtime.destroy();
      runtime = undefined;
    }
  });

  it("should execute global middlewares passed via createRuntime({ middlewares }) only once", async () => {
    let calls = 0;
    runtime = createRuntime({
      workers: 1,
      middlewares: [
        async (_ctx, next) => {
          calls++;
          return next();
        },
      ],
    });

    const add = runtime.task((n: number) => n + 1);
    const res = await add(10);
    expect(res).toBe(11);
    expect(calls).toBe(1);
  });

  it("should synchronize scheduler maxConcurrency on resizeWorkers up and retire busy workers on resize down", async () => {
    runtime = createRuntime({ workers: 1 });
    await runtime.warmup();

    // Scale up to 3: 3 tasks running 120ms each should run concurrently (active = 3)
    runtime.resizeWorkers(3);
    const slow = runtime.task(
      () => new Promise<number>((r) => setTimeout(() => r(1), 120))
    );
    const runPromises = [slow(), slow(), slow()];
    await new Promise((r) => setTimeout(r, 40));
    expect(runtime.getActiveTasks().length).toBe(3);
    await Promise.all(runPromises);
    expect(runtime.stats().totalWorkers).toBe(3);

    // Scale down while workers are busy: once tasks finish, excess workers are retired
    const busy = runtime.task(
      () => new Promise<number>((r) => setTimeout(() => r(1), 50))
    );
    const p1 = busy();
    const p2 = busy();
    const p3 = busy();
    await new Promise((r) => setTimeout(r, 15));

    runtime.resizeWorkers(1);
    await Promise.all([p1, p2, p3]);
    await new Promise((r) => setTimeout(r, 30));
    expect(runtime.stats().totalWorkers).toBe(1);
  });

  it("should not hang or leak worker slots when postMessage throws DataCloneError", async () => {
    const pool = new WorkerPool({ size: 1 });
    await pool.warmup();

    // Passing a function as input triggers DataCloneError in worker.postMessage
    await expect(
      pool.execute({
        executionId: "bad_clone_1",
        fn: (x: unknown) => x,
        input: () => "not-cloneable",
      })
    ).rejects.toThrow();

    // Worker slot must still be usable for subsequent tasks
    const ok = await pool.execute({
      executionId: "ok_after_clone_err",
      fn: (x: number) => x * 2,
      input: 21,
    });
    expect(ok).toBe(42);
    await pool.destroy();
  });

  it("should support esbuild __name shim and fnId worker caching", async () => {
    runtime = createRuntime({ workers: 1 });
    await runtime.warmup();

    const shimmed = runtime.task(`
      function (x) {
        var helper = __name(function (v) { return v * 3; }, "helper");
        return helper(x);
      }
    `);

    expect(await shimmed(4)).toBe(12);
    expect(await shimmed(5)).toBe(15);
  });

  it("should drop the oldest queued task on overflowStrategy: 'drop_oldest' while keeping highest priority", async () => {
    runtime = createRuntime({
      workers: 1,
      maxConcurrency: 1,
      maxQueueSize: 2,
      overflowStrategy: "drop_oldest",
    });

    const blocker = runtime.task(
      (id: string) => new Promise<string>((r) => setTimeout(() => r(id), 60))
    );

    const pRunning = blocker("running", { priority: 0 });
    const pOldest = blocker("oldest-low", { priority: 1 });
    const pSecond = blocker("second-high", { priority: 100 });
    const pNewest = blocker("newest-mid", { priority: 50 });

    await expect(pOldest).rejects.toSatisfy((err: unknown) => {
      expect(RuntimeError.isRuntimeError(err)).toBe(true);
      return RuntimeError.isRuntimeError(err) && err.code === RuntimeErrorCode.QUEUE_FULL;
    });

    const results = await Promise.all([pRunning, pSecond, pNewest]);
    expect(results).toEqual(["running", "second-high", "newest-mid"]);
    expect(runtime.stats().queuedTasks).toBe(0);
    expect(runtime.stats().activeExecutions).toBe(0);
  });

  it("should keep PriorityQueue dequeueOldest heap invariant intact", () => {
    const pq = new PriorityQueue<string>();
    pq.enqueue("p10-1st", 10);
    pq.enqueue("p100-2nd", 100);
    pq.enqueue("p5-3rd", 5);

    expect(pq.dequeueOldest()).toBe("p10-1st");
    expect(pq.dequeue()).toBe("p100-2nd");
    expect(pq.dequeue()).toBe("p5-3rd");
  });

  it("should preserve timed_out status when a task times out while queued", async () => {
    runtime = createRuntime({ workers: 1, maxConcurrency: 1 });

    const slow = runtime.task(
      () => new Promise<string>((r) => setTimeout(() => r("done"), 150))
    );

    const p1 = slow();
    const p2 = slow(undefined, { timeout: 25 });

    await expect(p2).rejects.toSatisfy((err: unknown) => {
      return RuntimeError.isRuntimeError(err) && err.code === RuntimeErrorCode.TASK_TIMEOUT;
    });

    await p1;
    const stats = runtime.stats();
    expect(stats.timedOutTasks).toBe(1);
    expect(stats.cancelledTasks).toBe(0);
    expect(stats.queuedTasks).toBe(0);
    expect(stats.activeExecutions).toBe(0);
  });

  it("should keep queuedTasks accurate after scheduler.clear()", async () => {
    const scheduler = new TaskScheduler({ maxConcurrency: 1 });
    let release!: () => void;
    const mockExecutor = {
      type: "thread" as const,
      execute: () => new Promise<void>((r) => { release = r; }),
      terminate: async () => {},
      destroy: async () => {},
    };

    const p1 = scheduler.submit(new ExecutionContext({ input: 1 }), mockExecutor);
    const p2 = scheduler.submit(new ExecutionContext({ input: 2 }), mockExecutor);

    expect(scheduler.pendingCount).toBe(1);
    scheduler.clear("test-clear");
    expect(scheduler.pendingCount).toBe(0);

    await expect(p2).rejects.toThrow("test-clear");
    release();
    await p1;
  });

  it("should propagate AbortSignal through task.pipe() stages", async () => {
    runtime = createRuntime({ workers: 2 });
    const ac = new AbortController();

    const step1 = runtime.task(async (n: number) => {
      await new Promise((r) => setTimeout(r, 30));
      return n + 1;
    });
    const step2 = runtime.task(async (n: number) => {
      await new Promise((r) => setTimeout(r, 500));
      return n * 2;
    });

    const piped = step1.pipe(step2);
    const promise = piped(5, { signal: ac.signal });
    setTimeout(() => ac.abort("pipeline cancelled"), 60);

    await expect(promise).rejects.toThrow(/cancelled/i);
  });

  it("should reject path traversal in createTempFile and createTempDir", () => {
    const ctx = new ExecutionContext({ input: null });

    expect(() => ctx.createTempFile("../evil.txt")).toThrow(/Invalid temp suffix/);
    expect(() => ctx.createTempFile("a/b.txt")).toThrow(/Invalid temp suffix/);
    expect(() => ctx.createTempDir("../evil_dir")).toThrow(/Invalid temp prefix/);

    const safeFile = ctx.createTempFile(".json");
    expect(path.dirname(safeFile)).toBe(os.tmpdir());
  });

  it("should stop forwarding stdout chunks after maxBuffer overflow and support inheritEnv: false", async () => {
    runtime = createRuntime();
    let chunkCountAfterOverflow = 0;
    let overflowHit = false;

    const overflowCli = runtime.cli("node", {
      args: [
        "-e",
        "for (let i = 0; i < 20; i++) process.stdout.write('X'.repeat(50));",
      ],
      maxBuffer: 100,
      onStdout: () => {
        if (overflowHit) chunkCountAfterOverflow++;
      },
    });

    await expect(overflowCli(null)).rejects.toSatisfy((err: unknown) => {
      overflowHit = true;
      return RuntimeError.isRuntimeError(err) && err.code === RuntimeErrorCode.BUFFER_OVERFLOW;
    });
    expect(chunkCountAfterOverflow).toBe(0);

    // inheritEnv: false should not leak parent secrets
    process.env.__TEST_SECRET_TOKEN = "super_secret_123";
    try {
      const envCli = runtime.cli<null, string>(process.execPath, {
        args: ["-e", "console.log(process.env.__TEST_SECRET_TOKEN || 'ISOLATED')"],
        inheritEnv: false,
        stdout: "string",
      });
      const out = await envCli(null);
      expect(out).toBe("ISOLATED");
    } finally {
      delete process.env.__TEST_SECRET_TOKEN;
    }
  });

  it("should unescape escaped backslashes and quotes in parseCommandLine and support NestJS OnModuleDestroy", async () => {
    expect(parseCommandLine('echo "a\\\\b\\"c"')).toEqual(["echo", 'a\\b"c']);

    const mod = TaskRuntimeModule.forRoot({ workers: 1 });
    expect(mod.providers).toHaveLength(2);
    const createdRuntime = mod.providers[0].useFactory!();
    const lifecycle = (mod.providers[1] as any).useFactory(createdRuntime);
    expect(typeof lifecycle.onModuleDestroy).toBe("function");
    await lifecycle.onModuleDestroy();
    expect(createdRuntime.state).toBe("stopped");
  });

  it("should handle CLI command path containing spaces when file exists on disk", async () => {
    runtime = createRuntime();
    const dirWithSpaces = fs.mkdtempSync(path.join(os.tmpdir(), "cli dir spaces "));
    const scriptPath = path.join(dirWithSpaces, "echo-node.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\necho OK_SPACE\n", { mode: 0o755 });

    try {
      const spaceCli = runtime.cli<null, string>(scriptPath, {
        stdout: "string",
      });
      const out = await spaceCli(null);
      expect(out).toBe("OK_SPACE");
    } finally {
      fs.rmSync(dirWithSpaces, { recursive: true, force: true });
    }
  });
});
