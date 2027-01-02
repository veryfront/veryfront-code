import fc from "npm:fast-check@4.11.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { parseAgUiSseResponse } from "./sse-parser.ts";

describe("AG-UI response summaries", () => {
  it("recognizes a CRLF blank line split between reads", async () => {
    const frame = 'event: TextMessageContent\r\ndata: {"delta":"é"}\r\n\r\n';
    const run = await parseAgUiSseResponse(
      new Response(byteStream(frame, [new TextEncoder().encode(frame).length - 1])),
    );
    assertEquals(run.text, "é");
  });

  it("preserves raw newlines in an HTTP error fallback", async () => {
    const text = "first\r\nsecond\rthird";
    const run = await parseAgUiSseResponse(new Response(byteStream(text, [6]), { status: 502 }));
    assertEquals(run.runError, text);
  });

  it("normalizes named and typed events and ignores incomplete or malformed records", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, eol, multiline, terminated, cuts }) => {
        const frames = values.map((delta, i) =>
          i % 2 === 0
            ? "event: TextMessageContent" + eol + dataLines({ delta }, multiline, eol)
            : dataLines({ type: "TOOL_CALL_ARGS", delta }, multiline, eol)
        );
        const text = [": ping", "", "data: {", "data: null", ...frames].join(eol.repeat(2)) +
          (terminated ? eol.repeat(2) : "");
        const run = await parseAgUiSseResponse(new Response(byteStream(text, cuts)));
        const expected = (terminated ? values : values.slice(0, -1)).map((delta, i) => ({
          type: i % 2 === 0 ? "TEXT_MESSAGE_CONTENT" : "TOOL_CALL_ARGS",
          delta,
        }));
        assertEquals(run.events, expected);
        assertEquals(
          run.text,
          expected.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta).join("")
            .trim(),
        );
        assertEquals(
          run.toolArgs,
          expected.filter((e) => e.type === "TOOL_CALL_ARGS").map((e) => e.delta),
        );
      }),
      { numRuns: 60 },
    );
  });
});
