import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createStreamState } from "./chat-stream-handler.ts";
import {
  canReplayProviderStream,
  createProviderStreamAttemptOutput,
  noteProviderStreamAttemptChunk,
  rewriteRecoveryTextSseChunkId,
  rewriteReplayReasoningSseChunkId,
  stripTextDeltaPrefixFromSseChunk,
  textDeltaFromSseChunk,
} from "./stream-replay-recovery.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sse(event: object): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
}

describe("stream replay and recovery", () => {
  it("permits replay after reasoning but refuses it after visible text or usage", () => {
    const attemptOutput = createProviderStreamAttemptOutput();
    const input = {
      state: createStreamState(),
      attempts: 0,
      abortSignal: undefined,
      hasUsageProgress: false,
      attemptOutput,
    };
    const start = sse({ type: "reasoning-start", id: "reasoning" });
    noteProviderStreamAttemptChunk(attemptOutput, start);
    assertEquals(canReplayProviderStream(input), true);
    assertEquals(canReplayProviderStream({ ...input, hasUsageProgress: true }), false);
    assertEquals(canReplayProviderStream({ ...input, attempts: 1 }), false);
    noteProviderStreamAttemptChunk(attemptOutput, sse({ type: "text-start", id: "text" }));
    assertEquals(canReplayProviderStream(input), false);
  });

  it("gives replayed reasoning and replacement text distinct stream ids", () => {
    const reasoning = sse({ type: "reasoning-start", id: "reasoning" });
    assertEquals(rewriteReplayReasoningSseChunkId(reasoning, 0, encoder), reasoning);
    assertEquals(
      decoder.decode(rewriteReplayReasoningSseChunkId(reasoning, 1, encoder)),
      decoder.decode(sse({ type: "reasoning-start", id: "reasoning:retry:1" })),
    );
    assertEquals(
      decoder.decode(
        rewriteRecoveryTextSseChunkId(sse({ type: "text-start", id: "text" }), "fallback", encoder),
      ),
      decoder.decode(sse({ type: "text-start", id: "text:recovery" })),
    );
  });

  it("suppresses a repeated text prefix across multiple stream chunks", () => {
    const first = stripTextDeltaPrefixFromSseChunk(
      sse({ type: "text-delta", id: "text", delta: "re" }),
      6,
      encoder,
    );
    assertEquals(first, { chunk: undefined, remainingPrefixLength: 4 });
    const second = stripTextDeltaPrefixFromSseChunk(
      sse({ type: "text-delta", id: "text", delta: "play new" }),
      first.remainingPrefixLength,
      encoder,
    );
    assertEquals(second.remainingPrefixLength, 0);
    assertEquals(second.chunk && textDeltaFromSseChunk(second.chunk), " new");
  });
});
