import fc from "npm:fast-check@4.11.1";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import {
  handleAgUiStreamingResponse,
  handleStreamingResponse,
} from "#veryfront/agent/react/use-chat/streaming/handler.ts";
import { createAgUiChatEventDecoderState, decodeAgUiSseChunk, flushAgUiSseChunk } from "./ag-ui.ts";

describe("chat SSE boundaries", () => {
  it("accepts an exact-limit frame even when its blank line arrives separately", () => {
    const frame = 'event: Custom\ndata: {"name":"progress","value":42}';
    for (const eol of ["\n", "\r\n", "\r"]) {
      for (let cut = 1; cut < 2 * eol.length; cut++) {
        const state = createAgUiChatEventDecoderState({ maxFrameChars: frame.length });
        const separator = eol.repeat(2);
        const first = decodeAgUiSseChunk(state, frame + separator.slice(0, cut));
        const second = decodeAgUiSseChunk(state, separator.slice(cut));
        const last = flushAgUiSseChunk(state);
        assertEquals(
          [...first.events, ...second.events, ...last.events].map((e) => e.wireEvent.payload),
          [{ name: "progress", value: 42 }],
        );
      }
    }
    const state = createAgUiChatEventDecoderState({ maxFrameChars: frame.length });
    decodeAgUiSseChunk(state, frame + "\n");
    assertThrows(() => decodeAgUiSseChunk(state, "x"), RangeError);
  });

  it("projects ordered custom values through the AG-UI byte reader and EOF flush", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, eol, multiline, terminated, cuts }) => {
        const frames = values.map((value, i) =>
          [
            "id: " + i,
            "event: Custom",
            dataLines({ name: "progress", value }, multiline, eol),
          ].join(eol)
        );
        const text = [": ping", "", "data: {", ...frames].join(eol.repeat(2)) +
          (terminated ? eol.repeat(2) : "");
        const actual: unknown[] = [];
        await handleAgUiStreamingResponse(byteStream(text, cuts), {
          onMessage() {},
          onData: (data) => actual.push(data),
        });
        assertEquals(actual, values);
      }),
      { numRuns: 60 },
    );
  });

  it("reads legacy chat as one JSON value per data line including a final line at EOF", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, eol, terminated, cuts }) => {
        const newline = eol === "\r" ? "\n" : eol;
        const lines = values.map((data) => dataLines({ type: "data", data }, false, newline));
        const text = [": ping", "", "data: {", ...lines].join(newline) +
          (terminated ? newline : "");
        const actual: unknown[] = [];
        await handleStreamingResponse(byteStream(text, cuts), {
          onMessage() {},
          onData: (data) => actual.push(data),
        });
        assertEquals(actual, values);
      }),
      { numRuns: 40 },
    );
  });
});
