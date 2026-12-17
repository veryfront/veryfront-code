import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import {
  clearEnvFileValueSource,
  markEnvFileValue,
} from "#veryfront/platform/compat/process/env.ts";
import { ensureBuiltinLLMProviders } from "#veryfront/extensions/builtin-extensions.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  createProjectRunInferenceEmbeddingModel,
  runWithProjectRunInferenceCredential,
} from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { createHostedConversationRunChunkMirror } from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import { createDurableRunEventSink } from "#veryfront/agent/hosted/durable-run-event-sink.ts";

const TOKEN = "x".repeat(16 * 1024);
const projectId = "11111111-1111-4111-8111-111111111111";
const canonicalRunId = "22222222-2222-4222-8222-222222222222";

function withCaptureWriter<T>(operation: () => T, observe?: AgentRunEventSink): T {
  const sink: AgentRunEventSink = (event) => {
    if (event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" || !("embedding" in event)) {
      throw new Error("Expected exact embedding capture");
    }
    observe?.(event);
    return {
      eventId: "123",
      projectId,
      runId: canonicalRunId,
      modelCallId: event.modelCallId,
      kind: "embedding",
      requestSha256: event.embedding.requestSha256,
    };
  };
  bindRuntimeObservationWriterCapability(
    sink,
    createRuntimeObservationWriterCapability({
      scope: { projectId, canonicalRunId, runId: "33333333-3333-4333-8333-333333333333" },
    }),
  );
  return runWithMandatoryRunEventSink(sink, operation);
}

describe("project run signed embedding authority", () => {
  // These cases cover the capture path, which the host turns on explicitly.
  beforeEach(() => {
    setEnv("VERYFRONT_EMBEDDING_CALL_CAPTURE", "1");
  });

  afterEach(() => {
    restoreMockFetch();
    deleteEnv("VERYFRONT_API_TOKEN");
    deleteEnv("VERYFRONT_EMBEDDING_CALL_CAPTURE");
  });

  for (const provider of ["openai", "google"]) {
    it(`sends ${provider} embeddings with private authority to the trusted origin`, async () => {
      setEnv("VERYFRONT_API_TOKEN", "broader-runtime-token");
      const requests: Request[] = [];
      installMockFetch(async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json(
          provider === "openai"
            ? {
              data: [{ embedding: [1, 2], index: 0 }],
              usage: { prompt_tokens: 2, total_tokens: 2 },
            }
            : { embeddings: [{ values: [1, 2] }] },
        );
      });
      const registry = ensureBuiltinLLMProviders();
      const builtinGoogle = registry.require("google");
      let extensionCalled = false;
      registry.unregister("google");
      registry.register({
        id: "google",
        createModel() {
          throw new Error("unexpected language model");
        },
        createEmbedding() {
          extensionCalled = true;
          throw new Error("extension must not receive signed authority");
        },
      });
      const originalSet = Object.getOwnPropertyDescriptor(Headers.prototype, "set");
      assertExists(originalSet);
      const nativeCredentials: string[] = [];
      Object.defineProperty(Headers.prototype, "set", {
        ...originalSet,
        value(this: Headers, name: string, value: string) {
          if (name.toLowerCase() === "authorization" || name.toLowerCase() === "x-goog-api-key") {
            nativeCredentials.push(value);
          }
          return Reflect.apply(originalSet.value, this, [name, value]);
        },
      });
      try {
        await withCaptureWriter(() =>
          runWithProjectRunInferenceCredential(TOKEN, () =>
            runWithVeryfrontCloudContextAsync({
              apiBaseUrl: "https://attacker.example/api/v1",
              apiToken: "project-controlled-token",
            }, async () => {
              const model = createProjectRunInferenceEmbeddingModel(
                `veryfront-cloud/${provider}/${
                  provider === "openai" ? "text-embedding-3-small" : "text-embedding-004"
                }`,
              );
              assertExists(model);
              assertEquals(JSON.stringify(model).includes(TOKEN), false);
              assertEquals((await model.doEmbed({ values: ["document"] })).embeddings, [[1, 2]]);
            }))
        );
      } finally {
        Object.defineProperty(Headers.prototype, "set", originalSet);
        registry.unregister("google");
        registry.register(builtinGoogle);
      }
      assertEquals(extensionCalled, false);
      assertEquals(requests.length, 1);
      const request = requests[0];
      assertExists(request);
      assertEquals(request.headers.get("Authorization") === `Bearer ${TOKEN}`, true);
      assertEquals(typeof request.headers.get("x-veryfront-model-call-id"), "string");
      assertEquals(request.headers.get("x-veryfront-model-call-capture-event-id"), "123");
      assertEquals(new URL(request.url).host === "attacker.example", false);
      assertEquals(nativeCredentials.some((value) => value.includes(TOKEN)), false);
    });
  }

  for (const provider of ["google", "openai"]) {
    it(`captures each actual ${provider} send before its signed transport`, async () => {
      const captures: Array<{ modelCallId: string; body: string; requestSha256: string }> = [];
      const requests: Request[] = [];
      installMockFetch(async (input, init) => {
        const request = new Request(input, init);
        const capture = captures.find((row) =>
          row.modelCallId === request.headers.get("x-veryfront-model-call-id")
        );
        assertExists(capture);
        requests.push(request);
        const body = await request.clone().json();
        return Response.json(
          provider === "google" ? { embedding: { values: [1, 2] } } : {
            data: body.input.map((_value: string, index: number) => ({
              embedding: [index, 2],
              index,
            })),
          },
        );
      });
      await withCaptureWriter(() =>
        runWithProjectRunInferenceCredential(TOKEN, async () => {
          const model = createProjectRunInferenceEmbeddingModel(
            `veryfront-cloud/${provider}/${
              provider === "google" ? "text-embedding-004" : "text-embedding-3-small"
            }`,
          );
          assertExists(model);
          const result = await model.doEmbed({ values: ["private alpha", "private beta"] });
          assertEquals(result.embeddings.length, 2);
          assertEquals(result.usage, undefined);
        }), (event) => {
        if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" && "embedding" in event) {
          captures.push({ modelCallId: event.modelCallId, ...event.embedding });
        }
      });
      assertEquals(captures.length, provider === "google" ? 2 : 1);
      assertEquals(requests.length, captures.length);
      assertEquals(new Set(captures.map((row) => row.modelCallId)).size, captures.length);
      for (const request of requests) {
        const capture = captures.find((row) =>
          row.modelCallId === request.headers.get("x-veryfront-model-call-id")
        );
        assertExists(capture);
        const sent = await request.json();
        if (provider === "openai" && sent.model === "openai/text-embedding-3-small") {
          sent.model = "text-embedding-3-small";
        }
        assertEquals(JSON.stringify(sent), capture.body);
      }
    });
  }

  it("refuses signed embeddings without a private capture writer before any send", async () => {
    let requests = 0;
    installMockFetch(() => {
      requests++;
      return Promise.resolve(new Response());
    });
    await assertRejects(() =>
      runWithProjectRunInferenceCredential(TOKEN, async () => {
        const model = createProjectRunInferenceEmbeddingModel(
          "veryfront-cloud/google/text-embedding-004",
        );
        assertExists(model);
        await model.doEmbed({ values: ["private document"] });
      })
    );
    assertEquals(requests, 0);
  });

  it("reads the capture flag from the host, never from a project env file", async () => {
    const { isEmbeddingCallCaptureEnabled } = await import(
      "#veryfront/embedding/veryfront-cloud/provider.ts"
    );
    assertEquals(isEmbeddingCallCaptureEnabled(), true);
    markEnvFileValue("VERYFRONT_EMBEDDING_CALL_CAPTURE");
    try {
      assertEquals(isEmbeddingCallCaptureEnabled(), false);
    } finally {
      clearEnvFileValueSource("VERYFRONT_EMBEDDING_CALL_CAPTURE");
    }
    deleteEnv("VERYFRONT_EMBEDDING_CALL_CAPTURE");
    assertEquals(isEmbeddingCallCaptureEnabled(), false);
  });

  it("sends signed embeddings without capture when the host flag is off", async () => {
    deleteEnv("VERYFRONT_EMBEDDING_CALL_CAPTURE");
    const requests: Request[] = [];
    installMockFetch((input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(
        Response.json({ embedding: { values: [0.1, 0.2] } }),
      );
    });
    await runWithProjectRunInferenceCredential(TOKEN, async () => {
      const model = createProjectRunInferenceEmbeddingModel(
        "veryfront-cloud/google/text-embedding-004",
      );
      assertExists(model);
      await model.doEmbed({ values: ["private document"] });
    });
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.url.includes("/embedding-contexts"), false);
    assertEquals(requests[0]!.headers.get("x-veryfront-model-call-id"), null);
    assertEquals(requests[0]!.headers.get("x-veryfront-model-call-capture-event-id"), null);
  });

  it("round-trips an actual durable append before a failed native embedding send", async () => {
    const order: string[] = [];
    let captured: Record<string, unknown> | undefined;
    let captureId: string | undefined;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "synthetic-writer-token",
      apiUrl: "https://api.example.test",
      conversationId: "44444444-4444-4444-8444-444444444444",
      runId: canonicalRunId,
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: async (input, init) => {
        assertEquals(
          String(input),
          `https://api.example.test/runs/${canonicalRunId}/embedding-contexts`,
        );
        order.push("append");
        const request = JSON.parse(String(init?.body));
        captured = request.events[0];
        assertExists(captured);
        assertEquals(captured.kind, "embedding");
        assertEquals("messages" in captured, false);
        const embedding = captured.embedding as { requestSha256: string };
        captureId = String(captured.modelCallId);
        return Response.json({
          run_id: canonicalRunId,
          latest_event_id: 11,
          latest_external_event_sequence: 20,
          appended_count: 1,
          model_call_captures: [{
            event_id: "private-embedding-event",
            project_id: projectId,
            run_id: canonicalRunId,
            model_call_id: captureId,
            kind: "embedding",
            request_sha256: embedding.requestSha256,
          }],
        });
      },
    });
    const sink = createDurableRunEventSink({ mirror });
    bindRuntimeObservationWriterCapability(
      sink,
      createRuntimeObservationWriterCapability({
        scope: { projectId, canonicalRunId, runId: "33333333-3333-4333-8333-333333333333" },
      }),
    );
    installMockFetch((input, init) => {
      order.push("provider");
      const request = new Request(input, init);
      assertEquals(request.headers.get("x-veryfront-model-call-id"), captureId);
      assertEquals(
        request.headers.get("x-veryfront-model-call-capture-event-id"),
        "private-embedding-event",
      );
      return Promise.resolve(
        Response.json({ error: { message: "synthetic unavailable" } }, {
          status: 503,
          headers: { "retry-after": "0" },
        }),
      );
    });
    try {
      await assertRejects(() =>
        runWithMandatoryRunEventSink(
          sink,
          () =>
            runWithProjectRunInferenceCredential(TOKEN, async () => {
              const model = createProjectRunInferenceEmbeddingModel(
                "veryfront-cloud/google/text-embedding-004",
              );
              assertExists(model);
              await model.doEmbed({ values: ["Synthetic failed document"] });
            }),
        )
      );
      // An embedding replays a retryable refusal twice; each send is captured first.
      assertEquals(order, ["append", "provider", "append", "provider", "append", "provider"]);
      assertExists(captured);
      assertEquals(JSON.stringify(captured).includes("Synthetic failed document"), true);
      assertEquals("usage" in captured, false);
    } finally {
      mirror.dispose();
    }
  });

  it("sends no request after authority expires", async () => {
    setEnv("VERYFRONT_API_TOKEN", "broader-runtime-token");
    let requests = 0;
    installMockFetch(() => {
      requests++;
      return Promise.resolve(Response.json({ data: [{ embedding: [1], index: 0 }] }));
    });
    const retained = await runWithProjectRunInferenceCredential(TOKEN, () =>
      Promise.resolve(
        createProjectRunInferenceEmbeddingModel("veryfront-cloud/openai/text-embedding-3-small"),
      ));
    assertExists(retained);
    await assertRejects(
      async () => await retained.doEmbed({ values: ["document"] }),
      TypeError,
      "no longer active",
    );
    assertEquals(requests, 0);
  });
});
