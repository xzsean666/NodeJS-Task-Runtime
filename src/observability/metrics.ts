/**
 * Metrics collector tracking runtime task executions, status counts, and execution durations.
 */

import type { RuntimeStats } from "../core/types.js";
import type { RuntimeEventEmitter } from "./events.js";

const DURATION_WINDOW_SIZE = 1024;

function computePercentile(sorted: number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx] * 100) / 100;
}

export class MetricsCollector {
  private totalTasks = 0;
  private completedTasks = 0;
  private failedTasks = 0;
  private cancelledTasks = 0;
  private timedOutTasks = 0;
  private retriedTasks = 0;
  private queuedTasks = 0;
  private activeExecutions = 0;
  private totalDurationMs = 0;
  private maxDurationMs = 0;
  private readonly durationSamples: number[] = [];
  private durationSampleCursor = 0;

  constructor(eventEmitter?: RuntimeEventEmitter) {
    if (eventEmitter) {
      this.bindEvents(eventEmitter);
    }
  }

  private recordDuration(durationMs: number): void {
    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.totalDurationMs += safeDuration;
    if (safeDuration > this.maxDurationMs) {
      this.maxDurationMs = safeDuration;
    }
    if (this.durationSamples.length < DURATION_WINDOW_SIZE) {
      this.durationSamples.push(safeDuration);
    } else {
      this.durationSamples[this.durationSampleCursor] = safeDuration;
      this.durationSampleCursor = (this.durationSampleCursor + 1) % DURATION_WINDOW_SIZE;
    }
  }

  private bindEvents(events: RuntimeEventEmitter): void {
    events.on("task:queued", () => {
      this.totalTasks++;
      this.queuedTasks++;
    });

    events.on("task:start", () => {
      this.queuedTasks = Math.max(0, this.queuedTasks - 1);
      this.activeExecutions++;
    });

    events.on("task:complete", (e) => {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.completedTasks++;
      this.recordDuration(e.durationMs);
    });

    events.on("task:error", (e) => {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.failedTasks++;
      this.recordDuration(e.durationMs);
      if (e.error.timeout) {
        this.timedOutTasks++;
      }
    });

    events.on("task:timeout", (e) => {
      // Queued timeouts never reach task:start/task:error, so account for them here
      if (e.stage === "queued") {
        this.queuedTasks = Math.max(0, this.queuedTasks - 1);
        this.failedTasks++;
        this.timedOutTasks++;
      }
    });

    events.on("task:cancel", (e) => {
      this.cancelledTasks++;
      if (e.stage === "queued") {
        this.queuedTasks = Math.max(0, this.queuedTasks - 1);
      } else if (e.stage === "running") {
        this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      } else {
        if (this.queuedTasks > 0) {
          this.queuedTasks--;
        } else if (this.activeExecutions > 0) {
          this.activeExecutions--;
        }
      }
    });

    events.on("task:retry", () => {
      this.retriedTasks++;
    });
  }

  getStats(workerStats?: { active?: number; idle?: number; total?: number }): RuntimeStats {
    const finishedTasks = this.completedTasks + this.failedTasks;
    const avgDuration = finishedTasks > 0 ? this.totalDurationMs / finishedTasks : 0;
    const sortedSamples =
      this.durationSamples.length > 0 ? [...this.durationSamples].sort((a, b) => a - b) : [];

    return {
      totalTasks: this.totalTasks,
      completedTasks: this.completedTasks,
      failedTasks: this.failedTasks,
      cancelledTasks: this.cancelledTasks,
      timedOutTasks: this.timedOutTasks,
      retriedTasks: this.retriedTasks,
      activeExecutions: this.activeExecutions,
      queuedTasks: this.queuedTasks,
      activeWorkers: workerStats?.active ?? 0,
      idleWorkers: workerStats?.idle ?? 0,
      totalWorkers: workerStats?.total ?? 0,
      averageDurationMs: Math.round(avgDuration * 100) / 100,
      p50DurationMs: computePercentile(sortedSamples, 50),
      p95DurationMs: computePercentile(sortedSamples, 95),
      p99DurationMs: computePercentile(sortedSamples, 99),
      maxDurationMs: Math.round(this.maxDurationMs * 100) / 100,
    };
  }

  reset(): void {
    this.totalTasks = 0;
    this.completedTasks = 0;
    this.failedTasks = 0;
    this.cancelledTasks = 0;
    this.timedOutTasks = 0;
    this.retriedTasks = 0;
    this.queuedTasks = 0;
    this.activeExecutions = 0;
    this.totalDurationMs = 0;
    this.maxDurationMs = 0;
    this.durationSamples.length = 0;
    this.durationSampleCursor = 0;
  }
}
