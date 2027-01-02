/**
 * Shared NDJSON reader for sandbox exec streams.
 * @module sandbox/exec-stream
 */

import type { CommandStreamEvent } from "./types.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";

/**
 * Parses one NDJSON line, reporting null for anything unusable.
 *
 * A malformed line is skipped rather than thrown. This transport delivers
 * truncated network chunks, and aborting would discard every event already
 * buffered ahead of the bad line.
 */
function parseExecStreamLine(line: string): CommandStreamEvent | null {
  if (!line.trim()) return null;

  let event: CommandStreamEvent & { exit_code?: unknown; workspace_warning?: unknown };
  try {
    event = JSON.parse(line);
  } catch (_) {
    /* expected: truncated or malformed NDJSON line, skipped to keep streaming */
    return null;
  }
  // The API's exit event spells the code exit_code; the public event type keeps exitCode.
  if (event?.type === "exit" && typeof event.exit_code === "number") {
    const { exit_code: exitCode, ...rest } = event;
    event = { ...rest, exitCode };
  }
  if (event?.type === "exit" && typeof event.workspace_warning === "string") {
    const { workspace_warning: workspaceWarning, ...rest } = event;
    event = { ...rest, workspaceWarning };
  }
  return event;
}

/**
 * Reads an exec response body as NDJSON, yielding one event per line.
 *
 * Sandbox and LazySandbox consume the same stream, so the loop lives here.
 * Keeping a copy in each is what let them disagree about malformed input: the
 * eager path skipped a bad line while the lazy one threw out of the generator
 * and dropped the output that had already arrived.
 */
export async function* readCommandStreamEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<CommandStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  const onAbort = () => {
    void reader.cancel(signal && getAbortSignalReason(signal)).catch(() => {});
  };

  try {
    if (signal) {
      throwIfAbortSignalAborted(signal);
      addAbortSignalListenerOnce(signal, onAbort);
    }
    while (true) {
      const { done, value } = await reader.read();
      if (signal) throwIfAbortSignalAborted(signal);
      if (done) {
        completed = true;
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const event = parseExecStreamLine(line);
        if (event) yield event;
      }
    }

    buffer += decoder.decode();
    const trailing = parseExecStreamLine(buffer);
    if (trailing) yield trailing;
  } finally {
    if (signal) removeAbortSignalListener(signal, onAbort);
    // An early return from the caller leaves the stream open; cancel it so the
    // connection is not held until GC.
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
