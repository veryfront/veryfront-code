import fc from "npm:fast-check@4.11.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { normalizeNewlines, normalizeSseChunk, splitSseFrames } from "./sse-frames.ts";

describe("SSE frame text", () => {
  it("normalizes line endings consistently and separates the open frame", () => {
    fc.assert(
      fc.property(sseCases, ({ values, eol, multiline, terminated, cuts }) => {
        const expected = values.map((value) => dataLines({ value }, multiline, "\n"));
        const normalized = expected.join("\n\n") + (terminated ? "\n\n" : "");
        const wire = normalized.replaceAll("\n", eol);
        const cut = (cuts[0] ?? wire.length) % (wire.length + 1);
        const state = { pendingCR: false };
        assertEquals(normalizeNewlines(wire), normalized);
        assertEquals(
          normalizeSseChunk(wire.slice(0, cut), false, state) +
            normalizeSseChunk(wire.slice(cut), true, state),
          normalized,
        );
        assertEquals(splitSseFrames(normalized), {
          frames: terminated ? expected : expected.slice(0, -1),
          remainder: terminated ? "" : expected.at(-1),
        });
      }),
      { numRuns: 100 },
    );
  });
});
