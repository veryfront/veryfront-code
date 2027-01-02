import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/events/test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { MAX_SSE_FRAME_CHARS } from "#veryfront/utils/sse-frames.ts";
import { CANONICAL_V1_MAX_MEMBER_BYTES } from "#veryfront/events/canonical-v1/limits.ts";
import { adaptManagedEvalRunStream } from "#veryfront/server/handlers/request/managed-eval-run-stream.ts";
import { createFixtureTransport } from "#veryfront/runs/target/client.test-helpers.ts";
import { createRunsSdk } from "#veryfront/runs/target/client.ts";

function sdk(body: ReadableStream<Uint8Array>) {
  return createRunsSdk(
    createFixtureTransport([
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    ]),
  );
}

function runs(body: ReadableStream<Uint8Array>) {
  return Array.fromAsync(sdk(body).streamRunEvents({ path: { run_id: "run_demo" } }));
}

function canonical(body: ReadableStream<Uint8Array>) {
  return Array.fromAsync(sdk(body).canonicalEventsV1.stream("run_demo"));
}

function adapt(body: ReadableStream<Uint8Array>) {
  return adaptManagedEvalRunStream(new Response(body)).text();
}

describe("Runs SSE consumers", () => {
  for (
    const [name, read, limit] of [
      ["Runs", runs, MAX_SSE_FRAME_CHARS],
      ["canonical-v1", canonical, CANONICAL_V1_MAX_MEMBER_BYTES + 4096],
      ["managed eval", adapt, MAX_SSE_FRAME_CHARS],
    ] as const
  ) {
    it(`${name} excludes a split blank line from the frame limit`, async () => {
      const comment = ":" + "x".repeat(limit - 1);
      const result = await read(byteStream(comment + "\r\n\r\n", [limit + 3]));
      assertEquals<unknown>(result, read === adapt ? comment + "\n\n" : []);
      await assertRejects(async () => await read(byteStream(comment + "x\n\n", [limit])));
      await assertRejects(
        async () => await read(byteStream(comment + "\n", [limit])),
        Error,
        read === canonical ? "too large" : undefined,
      );
    });
    it(`${name} rejects invalid JSON`, async () => {
      await assertRejects(async () => await read(byteStream("data: {\r\n\r\n", [3])));
    });
  }

  it("yields complete SDK frames and unwraps even the final partial frame for evals", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, eol, multiline, terminated, cuts }) => {
        const events = values.map((delta, i) => ({
          event_id: i,
          event_type: "TEXT_MESSAGE_CONTENT",
          is_error: false,
          created_at: null,
          payload: { type: "TEXT_MESSAGE_CONTENT", delta },
        }));
        const frames = events.map((event) =>
          [
            "id: " + event.event_id,
            "event: " + event.event_type,
            dataLines(event, multiline, eol),
          ].join(eol)
        );
        const text = [": ping", "", ...frames].join(eol.repeat(2)) +
          (terminated ? eol.repeat(2) : "");
        const complete = terminated ? events : events.slice(0, -1);
        assertEquals<unknown>(
          await runs(byteStream(text, cuts)),
          complete.map((event) => ({ id: String(event.event_id), event })),
        );
        assertEquals(
          await adapt(byteStream(text, cuts)),
          ": ping\n\n\n\n" +
            events.map((event) =>
              `id: ${event.event_id}\nevent: ${event.event_type}\ndata: ${
                JSON.stringify(event.payload)
              }\n\n`
            ).join(""),
        );
      }),
      { numRuns: 40 },
    );
  });

  it("validates canonical-v1 cursor identities and rejects an unfinished member at EOF", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, eol, multiline, terminated, cuts }) => {
        const members = values.map((text, i) => ({
          kind: "legacy",
          reason: "unknown_type",
          legacy: { event_type: "OTHER", payload: { text } },
          metadata: {
            event_id: i + 1,
            run_id: "run_demo",
            storage: "persisted",
            view: "public",
            recorded_at: "2026-10-05T10:00:01Z",
            event_class: "fact",
            is_error: null,
            span_id: null,
            turn_id: null,
            unrecoverable_fields: [],
          },
        }));
        const frames = members.map((member) =>
          [
            "id: " + member.metadata.event_id,
            "event: legacy",
            dataLines(member, multiline, eol),
          ].join(eol)
        );
        const text = [": ping", "", ...frames].join(eol.repeat(2));
        assertEquals<unknown>(await canonical(byteStream(text + eol.repeat(2), cuts)), members);
        if (!terminated) {
          await assertRejects(
            () => canonical(byteStream(text, cuts)),
            TypeError,
            "Incomplete canonical-v1 SSE frame",
          );
        }
      }),
      { numRuns: 30 },
    );
  });
});
