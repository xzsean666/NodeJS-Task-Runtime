/**
 * Stdio and stream protocol formatting and decoding.
 */

import type { Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { DataFormat } from "../core/types.js";
import { serializeJson, parseJson } from "./json.js";
import { toBuffer } from "./binary.js";

export interface OutputCollectorOptions {
  maxBuffer: number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

export interface OutputCollector {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  readonly overflow: boolean;
}

/**
 * Terminates a spawned child process and its POSIX process group (when detached)
 * to prevent orphaned grandchild processes on timeout or cancellation.
 */
export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGKILL"
): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child.kill when not a process group leader
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

/**
 * Attaches stdout/stderr data collectors to a spawned child process with shared maxBuffer enforcement.
 */
export function attachOutputCollectors(
  child: ChildProcess,
  options: OutputCollectorOptions
): OutputCollector {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;

  const handleChunk = (
    chunk: Buffer,
    target: Buffer[],
    hook?: (c: Buffer) => void
  ): void => {
    if (overflow) return;
    totalBytes += chunk.length;
    if (totalBytes > options.maxBuffer) {
      overflow = true;
      killProcessTree(child, "SIGKILL");
      return;
    }
    target.push(chunk);
    if (typeof hook === "function") {
      try {
        hook(chunk);
      } catch {
        // ignore user callback errors
      }
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    handleChunk(chunk, stdoutChunks, options.onStdout);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    handleChunk(chunk, stderrChunks, options.onStderr);
  });

  return {
    stdoutChunks,
    stderrChunks,
    get overflow() {
      return overflow;
    },
  };
}

export function writeToStdin(
  stdin: Writable,
  input: unknown,
  format: "json" | "string" | "binary" | "pipe" = "json"
): void {
  if (input === undefined || input === null) {
    stdin.end();
    return;
  }

  if (format === "json") {
    stdin.end(serializeJson(input));
    return;
  }
  if (format === "string") {
    stdin.end(typeof input === "string" ? input : String(input));
    return;
  }
  if (format === "binary") {
    stdin.end(toBuffer(input));
    return;
  }
  if (format === "pipe") {
    if (typeof (input as any).pipe === "function") {
      const readable = input as NodeJS.ReadableStream & { destroy?: () => void };
      if (typeof (readable as any).on === "function") {
        readable.on("error", () => {
          stdin.destroy();
        });
      }
      stdin.on("close", () => {
        if (typeof readable.destroy === "function") {
          readable.destroy();
        }
      });
      readable.pipe(stdin);
      return;
    }
    stdin.end(toBuffer(input));
    return;
  }

  stdin.end();
}

export function formatOutput<T = unknown>(
  buffer: Buffer,
  format: DataFormat = "json"
): T {
  if (format === "ignore") {
    return undefined as unknown as T;
  }

  if (format === "binary") {
    return buffer as unknown as T;
  }

  const text = buffer.toString("utf-8").trim();

  if (format === "string") {
    return text as unknown as T;
  }

  if (format === "json") {
    if (text === "") {
      return undefined as unknown as T;
    }
    return parseJson<T>(text);
  }

  return text as unknown as T;
}
