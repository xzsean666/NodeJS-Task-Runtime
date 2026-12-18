import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  createRuntime,
  ProcessPool,
  ProcessExecutor,
  RuntimeError,
  RuntimeErrorCode,
  RuntimeEventEmitter,
  MetricsCollector,
} from "../../src/index.js";
import type { TaskRuntime } from "../../src/core/runtime.js";

describe("Production Readiness Upgrades", () => {
  let runtime: TaskRuntime | undefined;

  afterEach(async () => {
    if (runtime) {
      await runtime.destroy();
      runtime = undefined;
    }
  });

  describe("ProcessPool & Pooled ProcessExecutor", () => {
    it("should reuse warm child processes across tasks and preserve structured clone types", async () => {
      const pool = new ProcessPool({ size: 1 });
      await pool.warmup();

      const getPidAndTransform = (input: { buf: Buffer; date: Date }) => ({
        pid: process.pid,
        isBuf: Buffer.isBuffer(input.buf),
        year: input.date.getUTCFullYear(),
      });

      const r1 = (await pool.execute({
        executionId: "p1",
        fn: getPidAndTransform,
        input: { buf: Buffer.from("abc"), date: new Date("2026-01-01T00:00:00Z") },
      })) as any;

      const r2 = (await pool.execute({
        executionId: "p2",
        fn: getPidAndTransform,
        input: { buf: Buffer.from("xyz"), date: new Date("2027-01-01T00:00:00Z") },
      })) as any;

      expect(r1.pid).toBe(r2.pid);
      expect(r1.pid).not.toBe(process.pid);
      expect(r1.isBuf).toBe(true);
      expect(r1.year).toBe(2026);
      expect(r2.year).toBe(2027);

      await pool.destroy();
    });

    it("should recycle process worker after maxTasksPerWorker and auto-heal on crash", async () => {
      const pool = new ProcessPool({ size: 1, maxTasksPerWorker: 2 });
      await pool.warmup();

      const pidTask = () => process.pid;
      const pid1 = await pool.execute({ executionId: "r1", fn: pidTask, input: null });
      const pid2 = await pool.execute({ executionId: "r2", fn: pidTask, input: null });
      expect(pid1).toBe(pid2);

      // Next task runs on newly recycled process
      await new Promise((r) => setTimeout(r, 80));
      const pid3 = await pool.execute({ executionId: "r3", fn: pidTask, input: null });
      expect(pid3).not.toBe(pid1);

      // Simulate unexpected worker termination and verify auto-heal
      await expect(
        pool.execute({
          executionId: "crash_exec",
          fn: () => {
            process.exit(9);
          },
          input: null,
        })
      ).rejects.toSatisfy((err: unknown) => {
        return RuntimeError.isRuntimeError(err) && err.code === RuntimeErrorCode.PROCESS_FAILED;
      });

      await new Promise((r) => setTimeout(r, 80));
      const pid4 = await pool.execute({ executionId: "r4", fn: pidTask, input: null });
      expect(typeof pid4).toBe("number");
      expect(pid4).not.toBe(pid3);

      await pool.destroy();
    });

    it("should support TaskRuntime with defaultExecutor: 'process', warmup(), and health().processes", async () => {
      runtime = createRuntime({ workers: 2, defaultExecutor: "process" });
      await runtime.warmup();

      const healthBefore = runtime.health();
      expect(healthBefore.processes.total).toBe(2);
      expect(healthBefore.processes.idle).toBe(2);

      const calc = runtime.task((n: number) => n * n);
      expect(await calc(12)).toBe(144);
    });

    it("should fall back to isolated spawn when custom env/cwd is passed to ProcessExecutor", async () => {
      const executor = new ProcessExecutor({ size: 1 });
      const { ExecutionContext } = await import("../../src/core/execution.js");
      const ctx = new ExecutionContext({
        input: null,
        options: {
          env: { __ISOLATED_PROC_VAR: "custom_val" },
          inheritEnv: false,
          metadata: {
            fn: () => process.env.__ISOLATED_PROC_VAR ?? "missing",
          },
        },
      });

      const res = await executor.execute(ctx);
      expect(res).toBe("custom_val");
      await executor.destroy();
    });
  });

  describe("Event Listener Error Isolation", () => {
    it("should not fail a completed task if an event listener throws synchronously", async () => {
      const listenerErrors: string[] = [];
      runtime = createRuntime({
        workers: 1,
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: (msg) => listenerErrors.push(msg),
        },
      });

      runtime.on("task:complete", () => {
        throw new Error("Broken telemetry hook");
      });

      const okTask = runtime.task((x: number) => x + 1);
      await expect(okTask(41)).resolves.toBe(42);
      expect(listenerErrors.some((m) => m.includes("Broken telemetry hook"))).toBe(true);
    });

    it("should isolate listener errors directly in RuntimeEventEmitter", () => {
      const captured: unknown[] = [];
      const emitter = new RuntimeEventEmitter((_ev, err) => captured.push(err));
      let secondCalled = false;

      emitter.on("task:queued", () => {
        throw new Error("first failed");
      });
      emitter.on("task:queued", () => {
        secondCalled = true;
      });

      emitter.emit("task:queued", { taskId: "t1", executionId: "e1", priority: 0 });
      expect(secondCalled).toBe(true);
      expect(captured).toHaveLength(1);
    });
  });

  describe("Latency Percentiles & Runtime Health Probes", () => {
    it("should compute p50, p95, p99, and maxDurationMs in MetricsCollector", () => {
      const events = new RuntimeEventEmitter();
      const metrics = new MetricsCollector(events);

      for (let i = 1; i <= 100; i++) {
        events.emit("task:queued", { taskId: `t${i}`, executionId: `e${i}`, priority: 0 });
        events.emit("task:start", {
          taskId: `t${i}`,
          executionId: `e${i}`,
          executor: "thread",
          retryCount: 0,
          timestamp: 0,
        });
        events.emit("task:complete", {
          taskId: `t${i}`,
          executionId: `e${i}`,
          executor: "thread",
          durationMs: i,
          result: i,
        });
      }

      const stats = metrics.getStats();
      expect(stats.p50DurationMs).toBe(50);
      expect(stats.p95DurationMs).toBe(95);
      expect(stats.p99DurationMs).toBe(99);
      expect(stats.maxDurationMs).toBe(100);
    });

    it("should report healthy, degraded, and unhealthy statuses in runtime.health() and pingWorkers()", async () => {
      runtime = createRuntime({ workers: 2, maxConcurrency: 1, maxQueueSize: 2 });
      await runtime.warmup();

      expect(await runtime.pingWorkers()).toBe(true);
      expect(runtime.health().status).toBe("healthy");

      const slow = runtime.task(() => new Promise((r) => setTimeout(() => r("ok"), 80)));
      const p1 = slow();
      const p2 = slow();
      const p3 = slow(); // queue pending = 2 / maxQueueSize = 2 => utilization = 1.0 >= 0.9

      const degradedHealth = runtime.health();
      expect(degradedHealth.status).toBe("degraded");
      expect(degradedHealth.queue.utilization).toBe(1);

      await Promise.all([p1, p2, p3]);
      await runtime.shutdown();
      expect(runtime.health().status).toBe("unhealthy");
    });
  });

  describe("Validation, Signal Hooks, and CLI Process-Tree Cleanup", () => {
    it("should validate RuntimeOptions eagerly on creation", () => {
      expect(() => createRuntime({ workers: 0 })).toThrow(/Invalid workers option/);
      expect(() => createRuntime({ maxQueueSize: -5 })).toThrow(/Invalid maxQueueSize/);
      expect(() => createRuntime({ defaultExecutor: "unknown" as any })).toThrow(
        /Invalid defaultExecutor/
      );
    });

    it("should attach and cleanly detach SIGINT/SIGTERM listeners when handleSignals is true", async () => {
      const beforeSigint = process.listenerCount("SIGINT");
      const beforeSigterm = process.listenerCount("SIGTERM");

      runtime = createRuntime({ workers: 1, handleSignals: true });
      expect(process.listenerCount("SIGINT")).toBe(beforeSigint + 1);
      expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);

      await runtime.destroy();
      runtime = undefined;
      expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
      expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    });

    it("should support CLI stdin: 'ignore' and kill entire POSIX process group on abort", async () => {
      runtime = createRuntime();
      const pidFile = path.join(os.tmpdir(), `proc_tree_${Date.now()}_${Math.random().toString(36).slice(2)}.pid`);

      try {
        const ac = new AbortController();
        const cliTask = runtime.cli("node", {
          stdin: "ignore",
          signal: ac.signal,
          args: [
            "-e",
            `
            const { spawn } = require("node:child_process");
            const fs = require("node:fs");
            const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
            fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
            setTimeout(() => {}, 30000);
            `,
          ],
        });

        const promise = cliTask(null);
        // Wait for grandchild PID file to be written
        let childPid = 0;
        for (let i = 0; i < 40; i++) {
          if (fs.existsSync(pidFile)) {
            const raw = fs.readFileSync(pidFile, "utf-8").trim();
            if (raw) {
              childPid = Number(raw);
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(childPid).toBeGreaterThan(0);

        ac.abort("Kill tree");
        await expect(promise).rejects.toThrow();

        // Give OS a moment to reap SIGTERM/SIGKILL
        await new Promise((r) => setTimeout(r, 150));
        let alive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      } finally {
        try {
          fs.unlinkSync(pidFile);
        } catch {}
      }
    });

    it("should resolve shutdown() immediately without hanging when queued tasks are aborted during drain", async () => {
      runtime = createRuntime({ workers: 1, maxConcurrency: 1, shutdownTimeout: 5000 });
      const ac = new AbortController();

      const task = runtime.task(
        () => new Promise<string>((r) => setTimeout(() => r("done"), 60))
      );

      const p1 = task();
      const p2 = task(undefined, { signal: ac.signal });

      const start = Date.now();
      const shutdownPromise = runtime.shutdown();
      setTimeout(() => ac.abort("abort queued during drain"), 20);

      await expect(p2).rejects.toThrow(/abort/i);
      await expect(p1).resolves.toBe("done");
      await shutdownPromise;

      expect(Date.now() - start).toBeLessThan(1000);
      expect(runtime.state).toBe("stopped");
    });
  });
});
