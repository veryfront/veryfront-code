import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentRunEmbeddingCallContextEvent } from "#veryfront/runtime/model-call-context.ts";
import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import { createHostedConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import { MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES } from "../conversation/run-event-limits.ts";
import { createDurableRunEventSink } from "./durable-run-event-sink.ts";

const runId = "10000000-0000-4000-8000-000000000005";
const projectId = "10000000-0000-4000-8000-000000000006";
const modelCallId = "33333333-3333-4333-8333-333333333333";

function embeddingEvent(text = "Synthetic document"): AgentRunEmbeddingCallContextEvent {
  const embedding = buildEmbeddingCallDescriptor(
    "google",
    "gemini-embedding-001",
    JSON.stringify({ content: { parts: [{ text }] } }),
  );
  return {
    type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
    kind: "embedding",
    modelCallId,
    model: { id: embedding.model, modelProvider: embedding.provider },
    embedding,
  };
}

function fixture(receipt?: Record<string, unknown>, beforeAck?: () => Promise<void>) {
  const requests: unknown[] = [];
  const urls: string[] = [];
  const appendFetch: typeof fetch = async (input, init) => {
    urls.push(String(input));
    requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    await beforeAck?.();
    return Response.json({
      run_id: runId,
      latest_event_id: 11,
      latest_external_event_sequence: 20,
      appended_count: 1,
      ...(receipt === undefined ? {} : { model_call_captures: [receipt] }),
    });
  };
  const mirror = createHostedConversationRunChunkMirror({
    authToken: "synthetic-token",
    apiUrl: "https://api.example.test",
    conversationId: "11111111-1111-4111-8111-111111111111",
    runId,
    latestEventId: 10,
    latestExternalEventSequence: 20,
    fetch: appendFetch,
  });
  return { mirror, sink: createDurableRunEventSink({ mirror }), requests, urls };
}

function receiptFor(event: AgentRunEmbeddingCallContextEvent) {
  return {
    event_id: "private-event-1",
    project_id: projectId,
    run_id: runId,
    model_call_id: modelCallId,
    kind: "embedding",
    request_sha256: event.embedding.requestSha256,
  };
}

describe("hosted embedding model call persistence", () => {
  it("preserves ordinary runtime observations whose kind is embedding", async () => {
    const value = { body: "Synthetic runtime observation", count: 2 };
    const { mirror, sink, requests, urls } = fixture();
    try {
      assertEquals(
        await sink({
          type: "RUNTIME_EVENT_RECORDED",
          runtime: "synthetic-runtime",
          kind: "embedding",
          value,
        }),
        undefined,
      );
      assertEquals(requests.length, 1);
      assertEquals(urls, [`https://api.example.test/runs/${runId}/events`]);
      const request = requests[0] as { events: Array<Record<string, unknown>> };
      assertEquals(request.events.length, 1);
      assertEquals(request.events[0]?.type, "RUNTIME_EVENT_RECORDED");
      assertEquals(request.events[0]?.runtime, "synthetic-runtime");
      assertEquals(request.events[0]?.kind, "embedding");
      assertEquals(request.events[0]?.value, value);
      assertEquals(value, { body: "Synthetic runtime observation", count: 2 });
    } finally {
      mirror.dispose();
    }
  });

  it("persists exact embedding input and returns the verified kind/hash receipt", async () => {
    const event = embeddingEvent();
    const { mirror, sink, requests, urls } = fixture(receiptFor(event));
    try {
      assertEquals(await sink(event), {
        eventId: "private-event-1",
        projectId,
        runId,
        modelCallId,
        kind: "embedding",
        requestSha256: event.embedding.requestSha256,
      });
      assertEquals(requests.length, 1);
      assertEquals(urls, [`https://api.example.test/runs/${runId}/embedding-contexts`]);
      const request = requests[0] as { events: Array<Record<string, unknown>> };
      assertEquals(request.events[0]?.kind, "embedding");
      assertEquals(request.events[0]?.embedding, event.embedding);
      assertEquals("messages" in request.events[0]!, false);
    } finally {
      mirror.dispose();
    }
  });

  it("serializes private captures with concurrent direct and chunk producers", async () => {
    const event = embeddingEvent();
    const urls: string[] = [];
    let durableCursor = 10;
    let externalCursor = 20;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "synthetic-token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId,
      latestEventId: durableCursor,
      latestExternalEventSequence: externalCursor,
      fetch: async (input, init) => {
        const url = String(input);
        urls.push(url);
        const body = JSON.parse(String(init?.body));
        const embedding = url.endsWith("/embedding-contexts");
        if (embedding) assertEquals(body.expected_previous_event_id, durableCursor);
        else assertEquals(body.expected_previous_external_event_sequence, externalCursor);
        assertEquals(
          body.events.every((value: { kind?: string }) => value.kind === "embedding"),
          embedding,
        );
        durableCursor += body.events.length;
        if (!embedding) externalCursor += body.events.length;
        return Response.json({
          run_id: runId,
          latest_event_id: durableCursor,
          latest_external_event_sequence: externalCursor,
          appended_count: body.events.length,
          ...(embedding ? { model_call_captures: [receiptFor(event)] } : {}),
        });
      },
    });
    const sink = createDurableRunEventSink({ mirror });
    try {
      const outcomes = await Promise.allSettled([
        sink(event),
        mirror.appendEvents([{
          type: "RUNTIME_EVENT_RECORDED",
          runtime: "test",
          kind: "public",
          value: {},
        }]),
        mirror.handleChunk({ type: "text-delta", id: "text-1", delta: "Concurrent text" }),
      ]);
      assertEquals(outcomes.map((outcome) => outcome.status), [
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      await mirror.flush();
      assertEquals(urls.filter((url) => url.endsWith("/embedding-contexts")).length, 1);
      assertEquals(mirror.getSnapshot().disabled, false);
      assertEquals(mirror.getSnapshot().latestEventId, 13);
      assertEquals(mirror.getSnapshot().latestExternalEventSequence, 22);
    } finally {
      mirror.dispose();
    }
  });

  it("refuses queued public transport after a malformed private acknowledgement", async () => {
    const event = embeddingEvent();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { mirror, sink, urls } = fixture(
      { ...receiptFor(event), request_sha256: "f".repeat(64) },
      async () => {
        entered.resolve();
        await release.promise;
      },
    );
    try {
      const capture = sink(event);
      await entered.promise;
      const publicAppend = mirror.appendEvents([{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "test",
        kind: "public",
        value: {},
      }]);
      release.resolve();
      const outcomes = await Promise.allSettled([capture, publicAppend]);
      assertEquals(outcomes.map((outcome) => outcome.status), ["rejected", "fulfilled"]);
      await mirror.flush();
      assertEquals(urls, [`https://api.example.test/runs/${runId}/embedding-contexts`]);
    } finally {
      mirror.dispose();
    }
  });

  it("refuses generation and mismatched hash receipts for embedding input", async () => {
    const event = embeddingEvent();
    const { kind: _kind, request_sha256: _hash, ...generation } = receiptFor(event);
    for (const receipt of [generation, { ...receiptFor(event), request_sha256: "f".repeat(64) }]) {
      const { mirror, sink, requests } = fixture(receipt);
      try {
        await assertRejects(
          async () => {
            await sink(event);
          },
          Error,
          "Required durable run event mirror is disabled: invalid_acknowledgement",
        );
        assertEquals(requests.length, 1);
        assertEquals(mirror.getSnapshot().latestEventId, 10);
        assertEquals(mirror.getSnapshot().latestExternalEventSequence, 20);
        await mirror.flush();
        assertEquals(requests.length, 1);
      } finally {
        mirror.dispose();
      }
    }
  });

  it("refuses an embedding receipt for generation input", async () => {
    const { mirror, sink, requests } = fixture(receiptFor(embeddingEvent()));
    try {
      await assertRejects(
        async () => {
          await sink({ type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", modelCallId, messages: [] });
        },
        Error,
        "Required durable run event mirror is disabled: invalid_acknowledgement",
      );
      assertEquals(requests.length, 1);
      assertEquals(mirror.getSnapshot().latestEventId, 10);
      await mirror.flush();
      assertEquals(requests.length, 1);
    } finally {
      mirror.dispose();
    }
  });

  it("refuses oversized or changed embedding input before append without a chat excerpt", async () => {
    const oversize = embeddingEvent("x".repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES));
    const changed = embeddingEvent();
    changed.embedding = { ...changed.embedding, requestSha256: "f".repeat(64) };
    for (const event of [oversize, changed]) {
      const originalBody = event.embedding.body;
      const { mirror, sink, requests } = fixture(receiptFor(event));
      try {
        await assertRejects(
          async () => {
            await sink(event);
          },
          Error,
          "Embedding model call context is invalid or exceeds its payload limit",
        );
        assertEquals(requests, []);
        assertEquals(event.embedding.body, originalBody);
      } finally {
        mirror.dispose();
      }
    }
  });
});
