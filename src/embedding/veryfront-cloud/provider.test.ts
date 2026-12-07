import { assert, assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { embedding } from "#veryfront/embedding/embedding.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";

Deno.test("scoped managed embedding initializes the built-in Google transport without a registry", async () => {
  await runWithVeryfrontCloudContextAsync({
    apiToken: "synthetic-scoped-token",
    projectSlug: "synthetic-project",
    apiBaseUrl: "https://example.test",
    serviceLayer: "cloud",
  }, async () => {
    const model = embedding({});
    assertEquals(model.model, "veryfront-cloud/google/gemini-embedding-001");
    await Promise.resolve();
  });
});

// Import the workspace extension deliberately: the published extension loader may
// still resolve a previous package until release. This checks the merged source.
Deno.test("local Google fan-out composes with durable private capture", async () => {
  const { createGoogleEmbeddingRuntime } = await import(
    "../../../extensions/ext-llm-google/src/google-provider.ts"
  );
  const { createVeryfrontCloudEmbeddingCaptureFetch } = await import(
    "#veryfront/provider/veryfront-cloud/embedding-capture.ts"
  );
  const { createHostedConversationRunChunkMirror } = await import(
    "#veryfront/agent/conversation/run-chunk-mirror.ts"
  );
  const { createDurableRunEventSink } = await import(
    "#veryfront/agent/hosted/durable-run-event-sink.ts"
  );
  const { runWithMandatoryRunEventSink } = await import(
    "#veryfront/runtime/run-event-sink-context.ts"
  );
  const {
    bindRuntimeObservationWriterCapability,
    createRuntimeObservationWriterCapability,
    revokeRuntimeObservationWriterCapability,
  } = await import("#veryfront/runtime/runtime-observation-carrier.ts");
  const { getCurrentVeryfrontCloudModelCallCapture } = await import(
    "#veryfront/provider/veryfront-cloud/context.ts"
  );
  const { readEmbeddingCallDescriptor } = await import(
    "#veryfront/runtime/embedding-model-call-context.ts"
  );
  const runId = "22222222-2222-4222-8222-222222222222";
  const projectId = "11111111-1111-4111-8111-111111111111";
  for (const mode of ["success", "invalid-ack", "abort"] as const) {
    let cursor = 10;
    let appendCalls = 0;
    let inFlight = 0;
    let maximumInFlight = 0;
    let sends = 0;
    const captures = new Map<string, { eventId: string; body: string }>();
    const firstFour = Promise.withResolvers<void>();
    const controller = new AbortController();
    const reason = new DOMException("Synthetic caller stopped Google fan-out", "AbortError");
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "synthetic-writer",
      apiUrl: "https://api.example.test",
      conversationId: projectId,
      runId,
      latestEventId: cursor,
      latestExternalEventSequence: 20,
      fetch: async (url, init) => {
        appendCalls++;
        assertEquals(String(url), `https://api.example.test/runs/${runId}/embedding-contexts`);
        const body = JSON.parse(String(init?.body));
        assertEquals(body.expected_previous_event_id, cursor);
        assertEquals(body.expected_previous_external_event_sequence, undefined);
        assertEquals(body.events.length, 1);
        const event = body.events[0];
        const descriptor = readEmbeddingCallDescriptor(event.embedding);
        assertExists(descriptor);
        assertEquals(event.model, { id: "gemini-embedding-001", modelProvider: "google" });
        assertEquals("messages" in event, false);
        assertEquals(captures.has(event.modelCallId), false);
        cursor++;
        const eventId = `private-${cursor}`;
        captures.set(event.modelCallId, { eventId, body: descriptor.body });
        return Response.json({
          run_id: runId,
          latest_event_id: cursor,
          latest_external_event_sequence: 20,
          appended_count: 1,
          model_call_captures: [{
            event_id: eventId,
            project_id: projectId,
            run_id: runId,
            model_call_id: event.modelCallId,
            ...(mode === "invalid-ack"
              ? {}
              : { kind: "embedding", request_sha256: descriptor.requestSha256 }),
          }],
        });
      },
    });
    const sink = createDurableRunEventSink({ mirror, abortSignal: controller.signal });
    const capability = createRuntimeObservationWriterCapability({
      scope: { projectId, canonicalRunId: runId, runId },
    });
    bindRuntimeObservationWriterCapability(sink, capability);
    const capturedFetch = createVeryfrontCloudEmbeddingCaptureFetch({
      provider: "google",
      model: "gemini-embedding-001",
      baseURL: "https://gateway.example.test/v1beta",
      captureRequired: true,
      transport: async (input, init) => {
        const request = new Request(input, init);
        sends++;
        inFlight++;
        maximumInFlight = Math.max(maximumInFlight, inFlight);
        const receipt = getCurrentVeryfrontCloudModelCallCapture();
        assertExists(receipt);
        const capture = captures.get(receipt.modelCallId);
        assertExists(capture);
        assertEquals(receipt.eventId, capture.eventId);
        assertEquals("kind" in receipt ? receipt.kind : undefined, "embedding");
        // This composition boundary precedes the authenticated gateway's header
        // projection; the exact private receipt lives in its private context.
        assertEquals(await request.text(), capture.body);
        const index = Number(JSON.parse(capture.body).content.parts[0].text.slice(6));
        return await new Promise<Response>((resolve, reject) => {
          const finish = () => {
            inFlight--;
            resolve(Response.json({ embedding: { values: [index, 1] } }));
          };
          if (sends === 4) firstFour.resolve();
          if (mode === "success") setTimeout(finish, 0);
          const aborted = () => {
            inFlight--;
            reject(request.signal.reason);
          };
          if (request.signal.aborted) aborted();
          else if (mode === "abort") {
            request.signal.addEventListener("abort", aborted, { once: true });
          }
        });
      },
    });
    const runtime = createGoogleEmbeddingRuntime({
      apiKey: "synthetic-key",
      baseURL: "https://gateway.example.test/v1beta",
      fetch: capturedFetch,
    }, "gemini-embedding-001");
    try {
      const pending = Promise.resolve(runWithMandatoryRunEventSink(
        sink,
        () =>
          runtime.doEmbed({
            values: Array.from({ length: 8 }, (_, index) => `value-${index}`),
            abortSignal: controller.signal,
          }),
      ));
      if (mode === "abort") {
        await firstFour.promise;
        controller.abort(reason);
        const error = await assertRejects(() => pending);
        assertEquals(error, reason);
        assertEquals(sends, 4);
        assertEquals(inFlight, 0);
        assert(captures.size >= sends);
      } else if (mode === "invalid-ack") {
        await assertRejects(() => pending);
        assertEquals(sends, 0);
        assertEquals(appendCalls, 1);
        assertEquals(mirror.getSnapshot().latestEventId, 10);
      } else {
        const result = await pending;
        assertEquals(result.embeddings, Array.from({ length: 8 }, (_, index) => [index, 1]));
        assertEquals(result.usage, undefined);
        assertEquals(sends, 8);
        assertEquals(captures.size, 8);
        assertEquals(maximumInFlight, 4);
        assertEquals(mirror.getSnapshot().latestEventId, 18);
        assertEquals(mirror.getSnapshot().latestExternalEventSequence, 20);
      }
    } finally {
      revokeRuntimeObservationWriterCapability(capability);
      mirror.dispose();
    }
  }
});

Deno.test("managed embedding capture stays off unless the host sets the flag to 1", async () => {
  const { EMBEDDING_CALL_CAPTURE_ENV, isEmbeddingCallCaptureEnabled } = await import(
    "#veryfront/embedding/veryfront-cloud/provider.ts"
  );
  const { deleteEnv, getEnv, setEnv } = await import("#veryfront/platform/compat/process.ts");
  const { clearEnvFileValueSource, markEnvFileValue } = await import(
    "#veryfront/platform/compat/process/env.ts"
  );
  const previous = getEnv(EMBEDDING_CALL_CAPTURE_ENV);
  try {
    deleteEnv(EMBEDDING_CALL_CAPTURE_ENV);
    assertEquals(isEmbeddingCallCaptureEnabled(), false);
    setEnv(EMBEDDING_CALL_CAPTURE_ENV, "true");
    assertEquals(isEmbeddingCallCaptureEnabled(), false);
    setEnv(EMBEDDING_CALL_CAPTURE_ENV, "1");
    assertEquals(isEmbeddingCallCaptureEnabled(), true);
    markEnvFileValue(EMBEDDING_CALL_CAPTURE_ENV);
    try {
      assertEquals(isEmbeddingCallCaptureEnabled(), false, "a project env file cannot enable it");
    } finally {
      clearEnvFileValueSource(EMBEDDING_CALL_CAPTURE_ENV);
    }
  } finally {
    if (previous === undefined) deleteEnv(EMBEDDING_CALL_CAPTURE_ENV);
    else setEnv(EMBEDDING_CALL_CAPTURE_ENV, previous);
  }
});
