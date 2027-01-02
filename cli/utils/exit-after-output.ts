/**
 * Exit the CLI process only after its printed output has left the process.
 *
 * This module imports only the runtime detection and process exit helpers, so
 * the entry points that run before CLI startup (the internal scaffold writer
 * and the early `docs` path) can use it without loading the logger or esbuild.
 *
 * @module
 */

import { exit } from "../../src/platform/compat/process/lifecycle.ts";
import { isDeno } from "../../src/platform/compat/runtime.ts";

/** A standard stream that reports when the writes queued before a marker have left the process. */
export interface QueuedOutputStream {
  write(chunk: string, callback: (error?: Error | null) => void): unknown;
}

interface StandardStreams {
  stdout?: unknown;
  stderr?: unknown;
}

/**
 * The standard streams of a process that can still hold queued output.
 *
 * Deno writes console output synchronously. Node queues writes to a pipe, so
 * output can still be in memory after `console.log` returns.
 */
export function queuedOutputStreams(
  runtime: { isDeno: boolean; process?: StandardStreams } = { isDeno },
): QueuedOutputStream[] {
  if (runtime.isDeno) return [];
  const { stdout, stderr } = runtime.process ??
    (globalThis as { process?: StandardStreams }).process ?? {};
  return [stdout, stderr].filter((stream): stream is QueuedOutputStream =>
    typeof (stream as QueuedOutputStream | undefined)?.write === "function"
  );
}

/** A standard stream that reports a failed write with an `error` event. */
interface ErrorReportingStream {
  on(event: "error", listener: (error: Error & { code?: string }) => void): unknown;
}

/**
 * Keep a reader that stops early, such as `veryfront --help | head`, from
 * crashing the command.
 *
 * Node reports the closed pipe as an `error` event, which ends the process when
 * nothing listens. The command carries on instead of exiting, so a closed pipe
 * never stops a deploy halfway. Any other stream error still throws.
 */
export function ignoreClosedOutputPipes(
  streams: readonly unknown[] = queuedOutputStreams(),
): void {
  for (const stream of streams) {
    if (typeof (stream as Partial<ErrorReportingStream> | undefined)?.on !== "function") continue;
    (stream as ErrorReportingStream).on("error", (error) => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") throw error;
    });
  }
}

let queuedOutputStreamsOverride: QueuedOutputStream[] | undefined;

/**
 * Make {@link exitProcessAfterOutput} wait on the given streams instead of the
 * ones of the running process. Tests use it to check that a command exits only
 * after its output has left; call it without streams to restore the default.
 */
export function setQueuedOutputStreamsForTesting(streams?: QueuedOutputStream[]): void {
  queuedOutputStreamsOverride = streams;
}

function waitForQueuedOutput(stream: QueuedOutputStream): Promise<void> {
  return new Promise((resolve) => {
    // A stream completes writes in order, so this empty write completes after
    // everything queued before it. A stream that can no longer be written
    // reports an error or throws: there is nothing left to wait for, and the
    // exit code still reports the result.
    try {
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Exit the process with the given code after the output already written to
 * stdout and stderr has left the process.
 *
 * Use this instead of an immediate exit when the command has just printed a
 * result that a consumer reads through a pipe. An immediate exit drops the part
 * of the output that is still queued.
 */
export async function exitProcessAfterOutput(
  code: number,
  streams: QueuedOutputStream[] = queuedOutputStreamsOverride ?? queuedOutputStreams(),
): Promise<void> {
  await Promise.all(streams.map(waitForQueuedOutput));
  exit(code);
}
