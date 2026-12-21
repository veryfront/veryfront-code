import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createStreamFirstTokenTiming,
  GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE,
  STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE,
} from "./stream-first-token-timing.ts";

function createRecorder(readings: number[]) {
  const recorded: Record<string, number> = {};
  let index = 0;
  const timing = createStreamFirstTokenTiming({
    nowMs: () => readings[index++] ?? readings[readings.length - 1]!,
    record: (attributes) => Object.assign(recorded, attributes),
  });
  return { timing, recorded };
}

describe("createStreamFirstTokenTiming", () => {
  it("records the first chunk in milliseconds and the first token in seconds", () => {
    const { timing, recorded } = createRecorder([1_000, 1_025, 1_400]);

    timing.noteChunk();
    timing.noteToken();

    assertEquals(recorded[STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE], 25);
    assertEquals(recorded[GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE], 0.4);
  });

  it("keeps the first reading when later parts arrive", () => {
    const { timing, recorded } = createRecorder([0, 10, 20, 30, 40]);

    timing.noteChunk();
    timing.noteChunk();
    timing.noteToken();
    timing.noteToken();

    assertEquals(recorded[STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE], 10);
    assertEquals(recorded[GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE], 0.02);
  });

  it("records the chunk timing from a first part that is already a token", () => {
    const { timing, recorded } = createRecorder([100, 350]);

    timing.noteToken();

    assertEquals(recorded[STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE], 250);
    assertEquals(recorded[GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE], 0.25);
  });

  it("records no token timing for a stream that emits only non-token parts", () => {
    const { timing, recorded } = createRecorder([0, 5]);

    timing.noteChunk();

    assertEquals(recorded[STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE], 5);
    assertEquals(GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE in recorded, false);
  });

  it("clamps a clock that steps backwards to zero", () => {
    const { timing, recorded } = createRecorder([1_000, 900]);

    timing.noteToken();

    assertEquals(recorded[STREAM_TIME_TO_FIRST_CHUNK_ATTRIBUTE], 0);
    assertEquals(recorded[GEN_AI_TIME_TO_FIRST_TOKEN_ATTRIBUTE], 0);
  });
});
