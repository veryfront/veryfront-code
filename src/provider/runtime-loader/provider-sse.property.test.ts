import fc from "npm:fast-check@4.11.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseFinalSseChunk, parseSseChunk } from "./provider-sse.ts";

// SSE lines may end in CRLF, LF or CR, and an event ends at a blank line.
const lineEnding = fc.constantFrom("\n", "\r\n", "\r");

const jsonPayload = fc.oneof(
  fc.dictionary(fc.string({ maxLength: 6 }), fc.oneof(fc.string(), fc.integer(), fc.boolean()), {
    maxKeys: 4,
  }),
  fc.array(fc.integer(), { maxLength: 4 }),
  fc.string(),
);

/** One event: an optional event field, then its JSON on one `data:` line or one per pretty-printed line. */
const event = fc.record({
  payload: jsonPayload,
  multiLine: fc.boolean(),
  named: fc.boolean(),
  endings: fc.array(lineEnding, { minLength: 12, maxLength: 12 }),
}).map(({ payload, multiLine, named, endings }) => {
  // Pretty-printed JSON breaks lines only between tokens, so SSE's "\n" rejoin stays valid JSON.
  const lines = multiLine
    ? JSON.stringify(payload, null, 1).split("\n")
    : [JSON.stringify(payload)];
  const ending = (index: number) => endings[index % endings.length]!;
  let text = named ? `event: delta${ending(0)}` : "";
  let last = named ? ending(0) : "";
  lines.forEach((line, index) => {
    last = ending(index + 1);
    text += `data: ${line}${last}`;
  });
  // CR then LF is one CRLF line ending, not a line ending plus a blank line.
  const blank = last === "\r" && ending(11) === "\n" ? "\r" : ending(11);
  return { payload, text: `${text}${blank}` };
});

/** Feeds `chunks` the way a streaming caller does: carry the remainder, finish with the final parse. */
function parseStream(chunks: readonly string[]): unknown[] {
  const events: unknown[] = [];
  let buffer = "";
  for (const chunk of chunks) {
    const parsed = parseSseChunk(buffer + chunk);
    events.push(...parsed.events);
    buffer = parsed.remainder;
  }
  events.push(...parseFinalSseChunk(buffer).events);
  return events;
}

function splitAtPoints(text: string, points: readonly number[]): string[] {
  const cuts = [...new Set(points.map((point) => point % (text.length + 1)))].sort((a, b) => a - b);
  const chunks: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    chunks.push(text.slice(start, cut));
    start = cut;
  }
  chunks.push(text.slice(start));
  return chunks;
}

describe("provider SSE parsing properties", () => {
  it("returns every event's JSON, whatever the line endings", () => {
    fc.assert(
      fc.property(fc.array(event, { minLength: 1, maxLength: 5 }), (events) => {
        const stream = events.map((entry) => entry.text).join("");
        assertEquals(parseStream([stream]), events.map((entry) => entry.payload));
      }),
      { numRuns: 2_000 },
    );
  });

  it("returns the same events however the stream is cut into chunks", () => {
    fc.assert(
      fc.property(
        fc.array(event, { minLength: 1, maxLength: 5 }),
        fc.array(fc.nat(), { maxLength: 6 }),
        (events, points) => {
          const stream = events.map((entry) => entry.text).join("");
          assertEquals(parseStream(splitAtPoints(stream, points)), parseStream([stream]));
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
