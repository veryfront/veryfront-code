import { setActiveSpanAttributes } from "#veryfront/observability/tracing/otlp-setup.ts";

/**
 * Seconds from the start of a model stream to its first generated token, as
 * OpenTelemetry's GenAI conventions name it. The latency budget for host-side
 * run-credential attachment is stated in time to first token, so the renderer
 * span has to carry it before a hop can be measured against a baseline.
 */
export const GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE = "gen_ai.server.time_to_first_token";

/**
 * Milliseconds from the start of a model stream to its first part of any type.
 * A provider usually opens with a non-token part, so this separates transport
 * and queue latency from the model's own generation delay.
 */
export const STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE = "stream.time_to_first_chunk_ms";

/** Records the first chunk and first token of one model stream attempt. */
export interface StreamFirstTokenTiming {
  /** Note a stream part of any type. Only the first call records anything. */
  noteChunk(): void;
  /**
   * Note a generated-token part (a text or reasoning delta). Only the first
   * call records anything, and it also notes the chunk.
   */
  noteToken(): void;
}

export interface StreamFirstTokenTimingOptions {
  /** Monotonic clock in milliseconds. Defaults to `performance.now`. */
  nowMs?: () => number;
  /** Attribute sink. Defaults to the active span. */
  record?: (attributes: Record<string, number>) => void;
}

/**
 * Start timing one model stream attempt. Each timing is recorded when the part
 * arrives rather than when the stream ends, so a stream that fails or is
 * cancelled after its first token still reports the latency the caller saw.
 */
export function createStreamFirstTokenTiming(
  options?: StreamFirstTokenTimingOptions,
): StreamFirstTokenTiming {
  const nowMs = options?.nowMs ?? (() => performance.now());
  const record = options?.record ?? setActiveSpanAttributes;
  const startedMs = nowMs();
  let chunkRecorded = false;
  let tokenRecorded = false;

  // A clock that steps backwards would otherwise report a negative latency and
  // skew the quantiles the budget is read from.
  const elapsedMs = (): number => {
    const elapsed = nowMs() - startedMs;
    return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
  };

  const noteChunk = (elapsed: number): void => {
    if (chunkRecorded) return;
    chunkRecorded = true;
    record({ [STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE]: elapsed });
  };

  return {
    noteChunk() {
      if (chunkRecorded) return;
      noteChunk(elapsedMs());
    },
    noteToken() {
      if (tokenRecorded) return;
      tokenRecorded = true;
      const elapsed = elapsedMs();
      noteChunk(elapsed);
      record({ [GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE]: elapsed / 1000 });
    },
  };
}
