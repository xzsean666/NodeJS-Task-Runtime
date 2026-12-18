/**
 * Child process execution and stdio management for CLI commands.
 */

import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import type { ExecutionContext } from "../../core/execution.js";
import { writeToStdin, formatOutput, attachOutputCollectors, killProcessTree } from "../../transport/protocol.js";
import { RuntimeError, RuntimeErrorCode } from "../../execution/error.js";

export interface CliProcessOptions {
  command: string;
  args?: string[] | ((input: any) => string[]);
  cwd?: string;
  env?: Record<string, string>;
  stdin?: "json" | "string" | "binary" | "pipe" | "ignore";
  stdout?: "json" | "string" | "binary" | "inherit" | "ignore";
  stderr?: "string" | "binary" | "inherit" | "ignore";
}

/**
 * Safely parses a command line string into command and arguments respecting quotes
 * without invoking a shell, preventing shell injection vulnerabilities.
 */
export function parseCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";

  for (let i = 0; i < commandLine.length; i++) {
    const char = commandLine[i];

    if (inQuotes) {
      if (char === quoteChar) {
        inQuotes = false;
      } else if (
        char === "\\" &&
        i + 1 < commandLine.length &&
        (commandLine[i + 1] === quoteChar || commandLine[i + 1] === "\\")
      ) {
        current += commandLine[i + 1];
        i++;
      } else {
        current += char;
      }
    } else {
      if (char === "'" || char === '"') {
        inQuotes = true;
        quoteChar = char;
      } else if (/\s/.test(char)) {
        if (current.length > 0) {
          args.push(current);
          current = "";
        }
      } else {
        current += char;
      }
    }
  }

  if (current.length > 0) {
    args.push(current);
  }

  return args;
}

export function runCliProcess<TInput = unknown, TOutput = unknown>(
  context: ExecutionContext<TInput, TOutput>,
  command: string | ((input: TInput, context: ExecutionContext<TInput, TOutput>) => string),
  onSpawn?: (child: ChildProcess) => void
): Promise<TOutput> {
  return new Promise<TOutput>((resolve, reject) => {
    const options = context.options;
    let resolvedCommand: string;

    if (typeof command === "function") {
      try {
        resolvedCommand = command(context.input, context);
      } catch (err) {
        reject(
          new RuntimeError({
            code: RuntimeErrorCode.INVALID_ARGUMENT,
            message: `Failed to evaluate dynamic CLI command: ${err instanceof Error ? err.message : String(err)}`,
            taskId: context.taskId,
            executionId: context.executionId,
            executor: "cli",
            cause: err,
          })
        );
        return;
      }
    } else {
      resolvedCommand = command;
    }

    let resolvedArgs: string[] = [];

    if (typeof options.args === "function") {
      try {
        resolvedArgs = (options.args as any)(context.input, context);
      } catch (err) {
        reject(
          new RuntimeError({
            code: RuntimeErrorCode.INVALID_ARGUMENT,
            message: `Failed to evaluate dynamic CLI args: ${err instanceof Error ? err.message : String(err)}`,
            taskId: context.taskId,
            executionId: context.executionId,
            executor: "cli",
            cause: err,
          })
        );
        return;
      }
    } else if (Array.isArray(options.args)) {
      resolvedArgs = options.args;
    } else if (
      typeof resolvedCommand === "string" &&
      !options.args &&
      resolvedCommand.includes(" ") &&
      !fs.existsSync(resolvedCommand)
    ) {
      const parsed = parseCommandLine(resolvedCommand);
      if (parsed.length > 0) {
        resolvedCommand = parsed[0];
        resolvedArgs = parsed.slice(1);
      }
    }

    const env =
      options.inheritEnv === false ? { ...options.env } : { ...process.env, ...options.env };
    const cwd = options.cwd ?? process.cwd();

    // Determine stdio config
    const stdinMode = options.stdin === "ignore" ? "ignore" : "pipe";
    const stdoutMode = options.stdout === "inherit" ? "inherit" : options.stdout === "ignore" ? "ignore" : "pipe";
    const stderrMode = options.stderr === "inherit" ? "inherit" : options.stderr === "ignore" ? "ignore" : "pipe";
    const canDetach =
      process.platform !== "win32" && stdoutMode !== "inherit" && stderrMode !== "inherit";

    let child: ChildProcess;
    try {
      child = spawn(resolvedCommand, resolvedArgs, {
        cwd,
        env,
        stdio: [stdinMode, stdoutMode, stderrMode],
        shell: false,
        detached: canDetach,
      });
    } catch (err: any) {
      let msg = `Failed to spawn command '${resolvedCommand}': ${err.message}`;
      if (err.code === "ENOENT" || err.message?.includes("ENOENT")) {
        msg += ` (Hint: Executable '${resolvedCommand}' was not found in PATH or working directory. Please ensure it is installed and available in system environment PATH)`;
      }
      reject(
        new RuntimeError({
          code: RuntimeErrorCode.PROCESS_FAILED,
          message: msg,
          taskId: context.taskId,
          executionId: context.executionId,
          executor: "cli",
          cause: err,
        })
      );
      return;
    }

    if (onSpawn) {
      onSpawn(child);
    }

    const maxBuffer =
      options.maxBuffer ??
      (options.metadata?.maxBuffer as number | undefined) ??
      10 * 1024 * 1024;
    const collector = attachOutputCollectors(child, {
      maxBuffer,
      onStdout: (options as any).onStdout,
      onStderr: (options as any).onStderr,
    });

    // Handle AbortSignal cancellation
    let killTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      killProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL");
      }, 1000);
      killTimer?.unref();
    };

    if (context.signal) {
      if (context.signal.aborted) {
        onAbort();
      } else {
        context.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    // Write input to stdin if pipe is open
    if (child.stdin) {
      child.stdin.on("error", () => {
        // Suppress EPIPE errors if child exits before reading stdin
      });
      try {
        const stdinFormat = options.stdin && options.stdin !== "ignore" ? options.stdin : "json";
        writeToStdin(child.stdin, context.input, stdinFormat);
      } catch (err) {
        killProcessTree(child, "SIGKILL");
        if (killTimer) clearTimeout(killTimer);
        if (context.signal) {
          context.signal.removeEventListener("abort", onAbort);
        }
        reject(err);
        return;
      }
    }

    child.on("error", (err: Error) => {
      if (killTimer) clearTimeout(killTimer);
      if (context.signal) {
        context.signal.removeEventListener("abort", onAbort);
      }
      let msg = `Process error for '${command}': ${err.message}`;
      if ((err as any).code === "ENOENT" || err.message?.includes("ENOENT")) {
        msg += ` (Hint: Executable '${resolvedCommand}' was not found in PATH or working directory. Please ensure it is installed and available in system environment PATH)`;
      }
      reject(
        new RuntimeError({
          code: RuntimeErrorCode.PROCESS_FAILED,
          message: msg,
          taskId: context.taskId,
          executionId: context.executionId,
          executor: "cli",
          cause: err,
        })
      );
    });

    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (killTimer) clearTimeout(killTimer);
      if (context.signal) {
        context.signal.removeEventListener("abort", onAbort);
      }

      const stdoutBuffer = Buffer.concat(collector.stdoutChunks);
      const stderrBuffer = Buffer.concat(collector.stderrChunks);
      const stderrStr = stderrBuffer.toString("utf-8").trim();

      if (collector.overflow) {
        reject(
          RuntimeError.bufferOverflow(maxBuffer, {
            taskId: context.taskId,
            executionId: context.executionId,
            executor: "cli",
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
                executor: "cli",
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
              executor: "cli",
            })
          );
        }
        return;
      }

      try {
        const outputFormat = options.stdout ?? "json";
        const result = formatOutput<TOutput>(stdoutBuffer, outputFormat);
        resolve(result);
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}
