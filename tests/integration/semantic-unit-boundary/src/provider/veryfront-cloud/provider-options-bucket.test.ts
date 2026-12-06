// These tests mutate the host process environment and the global fetch, so
// they belong in the semantic integration suite rather than a hermetic unit
// module.
import "#veryfront/schemas/_test-setup.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { seedServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import {
  __resetVeryfrontCloudCatalogForTests,
  __setVeryfrontCloudCatalogForTests,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { clearModelProviders, resolveModel } from "#veryfront/provider";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { createVeryfrontCloudInferenceModel } from "#veryfront/provider/veryfront-cloud/provider.ts";
import { readVeryfrontCloudModelFacts } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { buildModelCallContextRequest } from "#veryfront/runtime/model-call-context-request.ts";

/**
 * A Veryfront Cloud provider on the OpenAI chat surface that is not OpenAI is
 * built either from the first-party transport (run-scoped credential) or from
 * the registry's OpenAI provider (ordinary project credential). Both paths must
 * read the same public option bucket, "veryfront-cloud", and must not apply
 * OpenAI's default reasoning because a model id looks like an OpenAI one.
 */

const PATHS = ["registry", "first-party"] as const;
type ConstructionPath = typeof PATHS[number];

const PROVIDERS = [
  // Listed provider on the chat surface.
  "mistral/mistral-small-2503",
  // Unlisted provider with a reasoning-style model id.
  "acme-labs/gpt-5.4",
] as const;

function setCloudBootstrap(): void {
  setEnv("VERYFRONT_API_TOKEN", "vf_test_provider");
  setEnv("VERYFRONT_PROJECT_SLUG", "provider-test-project");
}

function clearCloudEnv(): void {
  for (const key of ["VERYFRONT_API_TOKEN", "VERYFRONT_PROJECT_SLUG"]) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
}

function buildModel(path: ConstructionPath, modelId: string): ModelRuntime {
  return path === "registry"
    ? resolveModel(`veryfront-cloud/${modelId}`) as ModelRuntime
    : createVeryfrontCloudInferenceModel(modelId, "run-scoped-inference-token");
}

const CHAT_COMPLETIONS_EVENTS = [
  'data: {"choices":[{"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
];
const RESPONSES_EVENTS = [
  'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n',
];

function installCapturingGateway(
  bodies: Array<Record<string, unknown>>,
  paths: string[] = [],
): void {
  const encoder = new TextEncoder();
  installMockFetch(
    (async (input: URL | Request | string, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      bodies.push(JSON.parse(await request.text()) as Record<string, unknown>);
      const events = path.endsWith("/responses") ? RESPONSES_EVENTS : CHAT_COMPLETIONS_EVENTS;
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const event of events) controller.enqueue(encoder.encode(event));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch,
  );
}

async function sendAndRecord(
  model: ModelRuntime,
  options: ModelRuntimeCallOptions,
): Promise<
  {
    sent: Record<string, unknown>;
    path: string;
    recorded: ReturnType<typeof buildModelCallContextRequest>;
  }
> {
  const bodies: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  installCapturingGateway(bodies, paths);
  const result = await model.doStream(options as never);
  const reader = (result.stream as ReadableStream<unknown>).getReader();
  while (!(await reader.read()).done) {
    // drain: the assertions target the outgoing request
  }
  reader.releaseLock();
  restoreMockFetch();
  assertEquals(bodies.length, 1);
  return {
    sent: bodies[0]!,
    path: paths[0]!,
    recorded: buildModelCallContextRequest(model as never, options),
  };
}

const prompt = [{ role: "user", content: [{ type: "text", text: "Hi" }] }] as never;

describe("provider/veryfront-cloud provider options bucket", () => {
  beforeEach(seedServedCatalogForTests);
  afterEach(__resetVeryfrontCloudCatalogForTests);
  afterEach(() => {
    restoreMockFetch();
    clearCloudEnv();
    clearModelProviders();
  });

  for (const modelId of PROVIDERS) {
    for (const path of PATHS) {
      it(`sends and records the veryfront-cloud bucket for ${modelId} on the ${path} path`, async () => {
        setCloudBootstrap();
        const model = buildModel(path, modelId);

        const cloud = await sendAndRecord(model, {
          prompt,
          providerOptions: { "veryfront-cloud": { seed: 7 } },
        });
        assertEquals(cloud.sent.seed, 7);
        assertEquals(cloud.recorded?.seed, 7);

        const compatible = await sendAndRecord(model, {
          prompt,
          providerOptions: { "openai-compatible": { seed: 9 } },
        });
        assertEquals(compatible.sent.seed, undefined);
        assertEquals(compatible.recorded?.seed, undefined);
      });

      it(`applies no default reasoning for ${modelId} on the ${path} path`, async () => {
        setCloudBootstrap();
        const model = buildModel(path, modelId);

        const { sent, recorded } = await sendAndRecord(model, { prompt });
        assertEquals(sent.reasoning_effort, undefined);
        assertEquals(recorded?.reasoning?.enabled === true, false);
      });
    }
  }

  // A catalog can serve a vendor other than OpenAI natively, on Responses as
  // well as Chat Completions. Neither surface adds default reasoning for it.
  const NATIVE_VENDOR_MODELS = [
    { modelId: "acme/gpt-5.4", transport: "responses", endpoint: "/responses" },
    { modelId: "acme/gpt-5.4-chat", transport: "chat-completions", endpoint: "/chat/completions" },
  ] as const;
  for (const { modelId, transport, endpoint } of NATIVE_VENDOR_MODELS) {
    for (const path of PATHS) {
      it(`applies no default reasoning for native ${modelId} on ${transport} on the ${path} path`, async () => {
        __setVeryfrontCloudCatalogForTests({
          models: [{
            id: modelId.slice("acme/".length),
            modelId,
            provider: "acme",
            surface: "openai",
            operations: ["responses", "chat-completions"],
            aliases: [],
            capabilities: { thinking: true, reasoning: true, transport },
          }],
          defaultModelId: modelId,
        });
        setCloudBootstrap();
        const model = buildModel(path, modelId);
        await model.prepare?.();
        assertEquals(readVeryfrontCloudModelFacts(model)?.native, true);

        const sent = await sendAndRecord(model, { prompt });
        assertEquals(sent.path.endsWith(endpoint), true);
        assertEquals(sent.sent.reasoning, undefined);
        assertEquals(sent.sent.reasoning_effort, undefined);
        assertEquals(sent.recorded?.reasoning?.enabled === true, false);

        const requested = await sendAndRecord(model, {
          prompt,
          reasoning: { enabled: true, effort: "high" },
        });
        assertEquals(
          transport === "responses"
            ? (requested.sent.reasoning as { effort?: string } | undefined)?.effort
            : requested.sent.reasoning_effort,
          "high",
        );
        assertEquals(requested.recorded?.reasoning?.enabled, true);
      });
    }
  }

  // OpenAI itself keeps its default reasoning when the catalog serves it only
  // on chat completions, so the provider is not native to the OpenAI surface.
  for (const path of PATHS) {
    it(`applies OpenAI's default reasoning for chat-only openai/gpt-5.5 on the ${path} path`, async () => {
      __setVeryfrontCloudCatalogForTests({
        models: [{
          id: "gpt-5.5",
          modelId: "openai/gpt-5.5",
          provider: "openai",
          surface: "openai",
          operations: ["chat-completions"],
          aliases: [],
          capabilities: { thinking: true, reasoning: true, transport: "chat-completions" },
        }],
        defaultModelId: "openai/gpt-5.5",
      });
      setCloudBootstrap();
      const model = buildModel(path, "openai/gpt-5.5");
      await model.prepare?.();
      assertEquals(readVeryfrontCloudModelFacts(model)?.native, false);

      const { sent, recorded } = await sendAndRecord(model, { prompt });
      assertEquals(sent.reasoning_effort, "medium");
      assertEquals(recorded?.reasoning?.enabled, true);
    });
  }
});
