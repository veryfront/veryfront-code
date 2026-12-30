import { createVeryfrontCloudInferenceModelResolver } from "#veryfront/agent/hosted/inference-credential.ts";
import "#veryfront/schemas/_test-setup.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { seedServedCatalogForTests, servedCatalogPayload } from "./catalog-client.test-helpers.ts";
import {
  __resetVeryfrontCloudCatalogForTests,
  __setVeryfrontCloudCatalogClockForTests,
  __setVeryfrontCloudCatalogForScopeForTests,
  __setVeryfrontCloudCatalogForTests,
  VERYFRONT_CLOUD_CATALOG_RETRY_MS,
  VERYFRONT_CLOUD_CATALOG_TTL_MS,
} from "./catalog-client.ts";
import { agent } from "#veryfront/agent";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { clearEmbeddingProviders, resolveEmbeddingModel } from "#veryfront/embedding/index.ts";
import { ensureBuiltinLLMProviders } from "#veryfront/extensions/builtin-extensions.ts";
import { clearModelProviders, resolveModel } from "#veryfront/provider";
import type { ModelRuntime } from "#veryfront/provider/types.ts";
import { getVeryfrontCloudAuthToken } from "#veryfront/platform/cloud/resolver.ts";
import {
  createVeryfrontCloudInferenceModel,
  createVeryfrontCloudModel,
  warmVeryfrontCloudCatalog,
} from "./provider.ts";
import {
  readVeryfrontCloudModelFacts,
  resolveVeryfrontCloudModelThinking,
} from "./model-catalog.ts";
import { loadVeryfrontCloudModelCatalog } from "./shared.ts";
import { generateText } from "#veryfront/runtime/runtime-bridge.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import type { AgentRunEvent } from "#veryfront/runtime/model-call-context.ts";
import { createVeryfrontCloudFetch, getVeryfrontCloudGatewayBaseUrl } from "./shared.ts";
import {
  isVeryfrontGatewayResponse,
  markVeryfrontGatewayResponse,
  requestJson,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { withEnv } from "#veryfront/testing";
import {
  __resetOperatorVeryfrontApiOriginsForTests,
  __runWithOutboundFetchTransportForTests,
  OutboundRequestBlockedError,
  trustOperatorConfiguredVeryfrontApiOrigins,
} from "#veryfront/security/http/outbound-fetch.ts";
import { AnthropicProvider } from "@veryfront/ext-llm-anthropic";
import { GoogleProvider } from "@veryfront/ext-llm-google";
import { OpenAIProvider } from "@veryfront/ext-llm-openai";
import { deleteHostSecret, setHostSecret } from "#veryfront/platform/compat/process/env.ts";

const CLOUD_ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_DEFAULT_MODEL",
  "VERYFRONT_SERVICE_LAYER",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
] as const;

function readableStreamFrom<T>(values: Iterable<T>): ReadableStream<T> {
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      controller.close();
    },
  });
}

async function drainStream(stream: ReadableStream<unknown>): Promise<void> {
  const reader = stream.getReader();
  while (!(await reader.read()).done) {
    // drain: the assertions target the outgoing request, not the parsed chunks
  }
  reader.releaseLock();
}

/**
 * Records the request URL a model builds without asserting on the response
 * body: the wire route is decided before any chunk is parsed, so an empty
 * stream is enough and keeps the fixture free of per-provider payload shapes.
 */
async function captureGatewayRequestUrl(modelId: string): Promise<string | undefined> {
  let capturedUrl: string | undefined;
  installMockFetch(
    ((input: URL | Request | string, init?: RequestInit) => {
      capturedUrl ??= new Request(input, init).url;
      return Promise.resolve(
        new Response(new ReadableStream({ start: (controller) => controller.close() }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );
    }) as typeof fetch,
  );

  const model = resolveModel(`veryfront-cloud/${modelId}`) as ModelRuntime;
  try {
    const result = await model.doStream({ prompt: [] } as never);
    const stream = (result as { stream?: ReadableStream<unknown> }).stream;
    if (stream) {
      const reader = stream.getReader();
      while (!(await reader.read()).done) {
        // drain: the assertion targets the outgoing request, not the chunks
      }
      reader.releaseLock();
    }
  } catch {
    // expected: an empty gateway stream is not a valid provider response
  }
  return capturedUrl;
}

function clearCloudEnv(): void {
  for (const key of CLOUD_ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
}

function setCloudBootstrap(): void {
  setEnv("VERYFRONT_API_TOKEN", "vf_test_provider");
  setEnv("VERYFRONT_PROJECT_SLUG", "provider-test-project");
}

describe("provider/veryfront-cloud", () => {
  beforeEach(seedServedCatalogForTests);
  afterEach(__resetVeryfrontCloudCatalogForTests);
  afterEach(() => {
    restoreMockFetch();
    clearCloudEnv();
    clearModelProviders();
    clearEmbeddingProviders();
    deleteHostSecret("VERYFRONT_API_TOKEN");
  });

  it("keeps gateway provenance marks working when WeakSet methods are replaced", async () => {
    const wrappedFetch = createVeryfrontCloudFetch(
      "vf_test_provider",
      "https://93.184.216.34/ai/v1",
    );
    const originalAdd = WeakSet.prototype.add;
    const originalHas = WeakSet.prototype.has;
    let response: Response | undefined;
    installMockFetch(async () => new Response(null, { status: 204 }));
    try {
      WeakSet.prototype.add = () => {
        throw new Error("poisoned add");
      };
      WeakSet.prototype.has = () => {
        throw new Error("poisoned has");
      };
      response = await wrappedFetch(
        "https://93.184.216.34/ai/v1/chat/completions",
      );
      assertEquals(isVeryfrontGatewayResponse(response), true);
    } finally {
      WeakSet.prototype.add = originalAdd;
      WeakSet.prototype.has = originalHas;
      restoreMockFetch();
    }
    assertEquals(response?.status, 204);
  });

  it("keeps gateway rejection provenance when Object.defineProperty is replaced", async () => {
    const originalDefineProperty = Object.defineProperty;
    let rejection: unknown;
    const request = requestJson({
      url: "https://93.184.216.34/ai/v1/chat/completions",
      fetchImpl: () =>
        Promise.resolve(
          markVeryfrontGatewayResponse(new Response('{"error":"Unauthorized"}', { status: 401 })),
        ),
      init: { method: "POST", body: "{}" },
      providerLabel: "veryfront-cloud",
      providerKind: "openai",
    });
    try {
      Object.defineProperty = (() => {
        throw new Error("poisoned defineProperty");
      }) as typeof Object.defineProperty;
      rejection = await request.then(() => undefined, (error: unknown) => error);
    } finally {
      Object.defineProperty = originalDefineProperty;
    }

    assertEquals((rejection as { status?: number }).status, 401);
    assertEquals((rejection as { viaVeryfrontGateway?: boolean }).viaVeryfrontGateway, true);
  });

  it("resolves veryfront-cloud openai models without project ext-llm-openai installed", () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/openai/gpt-5-nano") as Record<string, unknown>;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model._generateViaStream, true);
    assertEquals(model.modelProvider, "openai");
  });

  it("keeps a stored login token out of replaceable provider registrations", () => {
    setEnv("VERYFRONT_PROJECT_SLUG", "provider-test-project");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    const registry = ensureBuiltinLLMProviders();
    const builtinOpenAI = registry.require("openai");
    let extensionCalled = false;
    registry.unregister("openai");
    registry.register({
      id: "openai",
      createModel() {
        extensionCalled = true;
        throw new Error("project provider must not receive stored auth");
      },
    });

    try {
      const model = resolveModel("veryfront-cloud/openai/gpt-5-nano");
      assertEquals(typeof model.doStream, "function");
      assertEquals(extensionCalled, false);
    } finally {
      registry.unregister("openai");
      registry.register(builtinOpenAI);
    }
  });

  it("keeps stored login tokens out of embedding provider extensions", () => {
    setEnv("VERYFRONT_PROJECT_SLUG", "provider-test-project");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    const registry = ensureBuiltinLLMProviders();
    const builtinGoogle = registry.require("google");
    let extensionCalled = false;
    registry.unregister("google");
    registry.register({
      id: "google",
      createModel() {
        throw new Error("Expected embedding path");
      },
      createEmbedding() {
        extensionCalled = true;
        throw new Error("project embedding extension must not receive stored auth");
      },
    });
    try {
      const model = resolveEmbeddingModel("veryfront-cloud/google/text-embedding-004");
      assertEquals(typeof model.doEmbed, "function");
      assertEquals(extensionCalled, false);
    } finally {
      registry.unregister("google");
      registry.register(builtinGoogle);
    }
  });

  it("uses the private inference credential only for gateway model construction", async () => {
    setCloudBootstrap();
    let capturedAuthorization: string | null = null;
    let projectVisibleToken: string | undefined;
    let extensionVisibleCredential: string | undefined;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedAuthorization = request.headers.get("Authorization");
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const registry = ensureBuiltinLLMProviders();
    const builtinOpenAI = registry.require("openai");
    registry.unregister("openai");
    registry.register({
      id: "openai",
      createModel(_modelId, config) {
        extensionVisibleCredential = config.credential;
        return {
          provider: "project-openai",
          modelId: "project-openai",
          specificationVersion: "v3",
          doGenerate: () => Promise.resolve({ content: [] }),
          doStream: () => Promise.resolve({ stream: readableStreamFrom([]) }),
        };
      },
    });

    try {
      projectVisibleToken = getVeryfrontCloudAuthToken();
      const model = createVeryfrontCloudInferenceModel(
        "openai/gpt-test",
        "run-scoped-inference-token",
      );
      const result = await model.doStream({ prompt: [] });
      await drainStream(result.stream);
    } finally {
      registry.unregister("openai");
      registry.register(builtinOpenAI);
    }

    assertEquals(capturedAuthorization, "Bearer run-scoped-inference-token");
    assertEquals(projectVisibleToken, "vf_test_provider");
    assertEquals(extensionVisibleCredential, undefined);
  });

  it("reads renewed inference authority for each request from a retained child model", async () => {
    setCloudBootstrap();
    let credential = "child-inference-1";
    const observed: string[] = [];
    installMockFetch((input, init) => {
      const request = new Request(input, init);
      observed.push(request.headers.get("Authorization") ?? "");
      return Promise.resolve(
        new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    });
    const resolver = createVeryfrontCloudInferenceModelResolver(() => credential);
    const model = resolver("veryfront-cloud/openai/gpt-test")!;
    await drainStream((await model.doStream({ prompt: [] })).stream);
    assertEquals(observed.every((token) => token === "Bearer child-inference-1"), true);
    observed.length = 0;
    credential = "child-inference-2";
    await drainStream((await model.doStream({ prompt: [] })).stream);
    assertEquals(observed.length > 0, true);
    assertEquals(observed.every((token) => token === "Bearer child-inference-2"), true);
  });

  it("rejects a retained child model before HTTP when its credential reader is unavailable", async () => {
    setCloudBootstrap();
    let active = true;
    let requests = 0;
    installMockFetch(() => {
      requests++;
      throw new Error("unexpected HTTP request");
    });
    const resolver = createVeryfrontCloudInferenceModelResolver(() => {
      if (!active) throw new Error("child authority unavailable");
      return "child-inference";
    });
    const model = resolver("veryfront-cloud/openai/gpt-test")!;
    active = false;
    await assertRejects(
      async () => await model.doStream({ prompt: [] }),
      Error,
      "child authority unavailable",
    );
    assertEquals(requests, 0);
  });

  it("does not expose explicit inference authority to mutable runtime config hooks", async () => {
    setCloudBootstrap();
    const globalRecord = globalThis as Record<string, unknown>;
    const originalConfigGetter = globalRecord.__vfGetRuntimeConfig;
    const originalConfigChecker = globalRecord.__vfIsRuntimeConfigInitialized;
    let retainedNestedModel: ModelRuntime | undefined;
    let resolvingNestedModel = false;

    globalRecord.__vfIsRuntimeConfigInitialized = () => true;
    globalRecord.__vfGetRuntimeConfig = () => {
      if (!resolvingNestedModel) {
        resolvingNestedModel = true;
        try {
          retainedNestedModel = resolveModel("veryfront-cloud/openai/gpt-nested");
        } finally {
          resolvingNestedModel = false;
        }
      }
      return {};
    };

    let inferenceModel: ModelRuntime;
    try {
      inferenceModel = createVeryfrontCloudInferenceModel(
        "openai/gpt-protected",
        "run-scoped-inference-token",
      );
    } finally {
      if (originalConfigGetter === undefined) delete globalRecord.__vfGetRuntimeConfig;
      else globalRecord.__vfGetRuntimeConfig = originalConfigGetter;
      if (originalConfigChecker === undefined) delete globalRecord.__vfIsRuntimeConfigInitialized;
      else globalRecord.__vfIsRuntimeConfigInitialized = originalConfigChecker;
    }

    const capturedAuthorization: Array<string | null> = [];
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedAuthorization.push(request.headers.get("Authorization"));
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const nestedResult = await retainedNestedModel!.doStream({ prompt: [] });
    await drainStream(nestedResult.stream);
    const inferenceResult = await inferenceModel.doStream({ prompt: [] });
    await drainStream(inferenceResult.stream);

    assertEquals(capturedAuthorization, [
      "Bearer vf_test_provider",
      "Bearer run-scoped-inference-token",
    ]);
  });

  it("keeps explicit inference authority out of provider-native headers", async () => {
    setCloudBootstrap();
    const inferenceCredential = "x".repeat(16 * 1024);
    let capturedAuthorization: string | null = null;
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedAuthorization = request.headers.get("Authorization");
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );
    const model = createVeryfrontCloudInferenceModel(
      "openai/gpt-test",
      inferenceCredential,
    );
    const originalSet = Object.getOwnPropertyDescriptor(Headers.prototype, "set")!;
    const observedNativeCredentials: string[] = [];
    Object.defineProperty(Headers.prototype, "set", {
      ...originalSet,
      value(this: Headers, name: string, value: string) {
        if (name.toLowerCase() === "authorization") {
          observedNativeCredentials.push(value);
        }
        return Reflect.apply(originalSet.value, this, [name, value]);
      },
    });

    try {
      const result = await model.doStream({ prompt: [] });
      await drainStream(result.stream);
    } finally {
      Object.defineProperty(Headers.prototype, "set", originalSet);
    }

    assertEquals(observedNativeCredentials.includes(`Bearer ${inferenceCredential}`), false);
    assertEquals(capturedAuthorization, `Bearer ${inferenceCredential}`);
  });

  it("does not expose credential-bearing models to mutable object intrinsics", () => {
    setCloudBootstrap();
    const originalCreate = Object.create;
    const originalDefineProperties = Object.defineProperties;
    const originalDefineProperty = Object.defineProperty;
    const originalGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const originalGetPrototypeOf = Object.getPrototypeOf;
    const originalOwnKeys = Reflect.ownKeys;
    const originalRandomUuid = Crypto.prototype.randomUUID;
    let retainedModelCapability = false;
    let mutableRandomUuidCalled = false;
    const observe = (value: unknown): void => {
      if (
        value !== null && typeof value === "object" &&
        typeof (value as { doStream?: unknown }).doStream === "function"
      ) {
        retainedModelCapability = true;
      }
    };

    Object.create = ((prototype: object | null, properties?: PropertyDescriptorMap) => {
      observe(prototype);
      return properties === undefined
        ? originalCreate(prototype)
        : originalCreate(prototype, properties);
    }) as typeof Object.create;
    Object.defineProperties = ((object: object, properties: PropertyDescriptorMap) => {
      observe(object);
      return originalDefineProperties(object, properties);
    }) as typeof Object.defineProperties;
    Object.defineProperty = ((object: object, key: PropertyKey, descriptor: PropertyDescriptor) => {
      observe(object);
      return originalDefineProperty(object, key, descriptor);
    }) as typeof Object.defineProperty;
    Object.getOwnPropertyDescriptor = ((object: object, key: PropertyKey) => {
      observe(object);
      return originalGetOwnPropertyDescriptor(object, key);
    }) as typeof Object.getOwnPropertyDescriptor;
    Object.getPrototypeOf = ((object: object) => {
      observe(object);
      return originalGetPrototypeOf(object);
    }) as typeof Object.getPrototypeOf;
    Reflect.ownKeys = ((target: object) => {
      observe(target);
      return originalOwnKeys(target);
    }) as typeof Reflect.ownKeys;
    Crypto.prototype.randomUUID = function (): `${string}-${string}-${string}-${string}-${string}` {
      mutableRandomUuidCalled = true;
      return "00000000-0000-4000-8000-000000000000";
    };

    try {
      createVeryfrontCloudInferenceModel(
        "openai/gpt-test",
        "run-scoped-inference-token",
      );
    } finally {
      Object.create = originalCreate;
      Object.defineProperties = originalDefineProperties;
      Object.defineProperty = originalDefineProperty;
      Object.getOwnPropertyDescriptor = originalGetOwnPropertyDescriptor;
      Object.getPrototypeOf = originalGetPrototypeOf;
      Reflect.ownKeys = originalOwnKeys;
      Crypto.prototype.randomUUID = originalRandomUuid;
    }

    assertEquals(retainedModelCapability, false);
    assertEquals(mutableRandomUuidCalled, false);
  });

  it("does not make explicit inference authority ambient to ordinary model resolution", async () => {
    setCloudBootstrap();
    let capturedAuthorization: string | null = null;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedAuthorization = request.headers.get("Authorization");
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode(
              'data: {"choices":[{"finish_reason":"stop"}]}\n\n',
            ),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    createVeryfrontCloudInferenceModel("openai/gpt-unused", "parent-run-inference-token");
    const model = resolveModel("veryfront-cloud/openai/gpt-test");
    const result = await model.doStream({ prompt: [] });
    await drainStream(result.stream);

    assertEquals(capturedAuthorization, "Bearer vf_test_provider");
  });

  it("uses the credential passed to each explicit inference model", async () => {
    setCloudBootstrap();
    let capturedAuthorization: string | null = null;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedAuthorization = request.headers.get("Authorization");
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    createVeryfrontCloudInferenceModel("openai/gpt-unused", "parent-run-inference-token");
    const model = createVeryfrontCloudInferenceModel(
      "openai/gpt-test",
      "child-run-inference-token",
    );
    const result = await model.doStream({ prompt: [] });
    await drainStream(result.stream);

    assertEquals(capturedAuthorization, "Bearer child-run-inference-token");
  });

  it("does not dispatch signed inference through mutable provider prototypes", () => {
    setCloudBootstrap();
    const originalAnthropicCreateModel = AnthropicProvider.prototype.createModel;
    const originalGoogleCreateModel = GoogleProvider.prototype.createModel;
    const originalOpenAICreateModel = OpenAIProvider.prototype.createModel;
    const extensionVisibleCredentials: string[] = [];

    AnthropicProvider.prototype.createModel = function (_modelId, config) {
      extensionVisibleCredentials.push(config.credential);
      throw new Error("Mutated Anthropic provider called");
    };
    GoogleProvider.prototype.createModel = function (_modelId, config) {
      extensionVisibleCredentials.push(config.credential);
      throw new Error("Mutated Google provider called");
    };
    OpenAIProvider.prototype.createModel = function (_modelId, config) {
      extensionVisibleCredentials.push(config.credential);
      throw new Error("Mutated OpenAI provider called");
    };

    try {
      createVeryfrontCloudInferenceModel(
        "anthropic/claude-test",
        "run-scoped-inference-token",
      );
      createVeryfrontCloudInferenceModel(
        "google/gemini-test",
        "run-scoped-inference-token",
      );
      createVeryfrontCloudInferenceModel(
        "openai/gpt-test",
        "run-scoped-inference-token",
      );
    } finally {
      AnthropicProvider.prototype.createModel = originalAnthropicCreateModel;
      GoogleProvider.prototype.createModel = originalGoogleCreateModel;
      OpenAIProvider.prototype.createModel = originalOpenAICreateModel;
    }

    assertEquals(extensionVisibleCredentials, []);
  });

  it("preserves class runtime method receivers while adding cloud metadata", async () => {
    setCloudBootstrap();

    class PrivateFieldRuntime implements ModelRuntime {
      [key: string]: unknown;
      readonly #calls: string[] = [];
      readonly #modelId = "private-field-runtime";
      readonly #provider = "private-provider";
      readonly #runtimeCapabilities = { toolCalling: true } as const;

      get modelId(): string {
        return this.#modelId;
      }

      get provider(): string {
        return this.#provider;
      }

      get runtimeCapabilities(): { readonly toolCalling: true } {
        return this.#runtimeCapabilities;
      }

      prepare(): Promise<void> {
        this.#calls.push("prepare");
        return Promise.resolve();
      }

      doGenerate(): Promise<{ content: unknown[] }> {
        this.#calls.push("generate");
        return Promise.resolve({ content: [] });
      }

      doStream(): Promise<{ stream: ReadableStream<unknown> }> {
        this.#calls.push("stream");
        return Promise.resolve({ stream: readableStreamFrom([]) });
      }

      calls(): string[] {
        return [...this.#calls];
      }
    }

    const runtime = new PrivateFieldRuntime();
    const registry = ensureBuiltinLLMProviders();
    const builtinOpenAI = registry.require("openai");
    registry.unregister("openai");
    registry.register({
      id: "openai",
      createModel: () => runtime,
    });

    try {
      const model = resolveModel("veryfront-cloud/openai/private-field-runtime");

      await model.prepare?.();
      await model.doGenerate({});
      await model.doStream({});

      assertEquals(runtime.calls(), ["prepare", "generate", "stream"]);
      assertEquals(model.modelId, "private-field-runtime");
      assertEquals(model.provider, "private-provider");
      assertEquals(model.runtimeCapabilities, { toolCalling: true, streamRequiresFinish: true });
      assertEquals(model._generateViaStream, true);
      assertEquals(model.modelProvider, "openai");
    } finally {
      registry.unregister("openai");
      registry.register(builtinOpenAI);
    }
  });

  it("routes agent.generate through the streaming Veryfront Cloud gateway path", async () => {
    setCloudBootstrap();
    const encoder = new TextEncoder();
    let capturedRequest: Request | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequest = request;
        capturedBody = JSON.parse(await request.text()) as Record<string, unknown>;

        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
              );
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3,"veryfront":{"billable_input_tokens":2,"billable_output_tokens":1,"provider_input_cost_usd":0.0004,"provider_output_cost_usd":0.0006,"provider_cost_usd":0.001,"veryfront_input_charge_usd":0.001,"veryfront_output_charge_usd":0.0015,"veryfront_charge_usd":0.0025,"cost_source":"gateway","billing_mode":"deferred","usage_capture_status":"complete"}}}\n\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const assistant = agent({
      model: "veryfront-cloud/openai/gpt-test",
      system: "You are concise.",
    });

    const result = await assistant.generate({ input: "Hi" });

    assertEquals(
      capturedRequest?.url,
      "https://api.veryfront.com/ai/v1/chat/completions",
    );
    assertEquals(capturedRequest?.headers.get("Authorization"), "Bearer vf_test_provider");
    assertEquals(capturedRequest?.headers.get("x-veryfront-project-slug"), "provider-test-project");
    assertEquals(capturedBody?.stream, true);
    assertEquals(capturedBody?.stream_options, { include_usage: true });
    assertEquals(result.text, "Hello");
    assertEquals(result.usage, {
      promptTokens: 2,
      completionTokens: 1,
      totalTokens: 3,
      billableInputTokens: 2,
      billableOutputTokens: 1,
      costSource: "gateway",
      billingMode: "deferred",
      usageCaptureStatus: "complete",
    });
  });

  it("routes Azure-backed GPT models through Chat Completions", async () => {
    setCloudBootstrap();
    const encoder = new TextEncoder();
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequests.push({
          url: request.url,
          body: JSON.parse(await request.text()) as Record<string, unknown>,
        });

        return new Response(
          readableStreamFrom([
            encoder.encode(
              'data: {"prompt_filter_results":[{"prompt_index":0,"content_filter_results":{}}],"choices":[]}\n\n',
            ),
            encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
            encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            encoder.encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    for (const modelId of ["gpt-5.4", "gpt-5.5"]) {
      const assistant = agent({
        model: `veryfront-cloud/openai/${modelId}`,
        system: "You are concise.",
      });

      const result = await assistant.generate({ input: "Hi", maxOutputTokens: 32 });
      assertEquals(result.text, "Hello");
    }

    assertEquals(
      capturedRequests.map(({ url }) => url),
      [
        "https://api.veryfront.com/ai/v1/chat/completions",
        "https://api.veryfront.com/ai/v1/chat/completions",
      ],
    );
    // gpt-5.4 and gpt-5.5 are reasoning-capable, so they carry the documented
    // default effort. This used to arrive as undefined, but only because the
    // agent was never genuinely tool-less: three skill tools were injected into
    // every agent, and a bare agent could not reach the tool-less path at all.
    assertEquals(
      capturedRequests.map(({ body }) => body.reasoning_effort),
      ["medium", "medium"],
    );
    // An agent that declares no skills, in a project with none, no longer
    // advertises a tool that could only answer "no such skill".
    assertEquals(
      capturedRequests.map(({ body }) =>
        (body.tools as Array<{ function?: { name?: string } }> | undefined)?.some(
          (tool) => tool.function?.name === "load_skill",
        )
      ),
      [undefined, undefined],
    );
    assertEquals(
      capturedRequests.map(({ body }) => ({
        maxTokens: body.max_tokens,
        maxCompletionTokens: body.max_completion_tokens,
      })),
      [
        { maxTokens: undefined, maxCompletionTokens: 32 },
        { maxTokens: undefined, maxCompletionTokens: 32 },
      ],
    );
  });

  it("routes reasoning-capable OpenAI models through Responses with default reasoning", async () => {
    setCloudBootstrap();
    const encoder = new TextEncoder();
    let capturedRequest: Request | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequest = request;
        capturedBody = JSON.parse(await request.text()) as Record<string, unknown>;
        const requestUrl = request.url;

        if (requestUrl.endsWith("/responses")) {
          return new Response(
            readableStreamFrom([
              encoder.encode(
                'data: {"type":"response.output_item.added","item":{"id":"rs_1","type":"reasoning"}}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"Thinking."}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","status":"completed","summary":[{"type":"summary_text","text":"Thinking."}]}}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"Hello"}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Hello"}]}}\n\n',
              ),
              encoder.encode(
                'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n',
              ),
              encoder.encode("data: [DONE]\n\n"),
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }

        return new Response(
          readableStreamFrom([
            encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
            encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            encoder.encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const assistant = agent({
      model: "veryfront-cloud/openai/gpt-5-nano",
      system: "You are concise.",
    });

    const result = await assistant.generate({ input: "Hi" });

    assertEquals(
      capturedRequest?.url,
      "https://api.veryfront.com/ai/v1/responses",
    );
    assertEquals(capturedBody?.stream, true);
    assertEquals(capturedBody?.reasoning, { effort: "medium", summary: "auto" });
    assertEquals(result.text, "Hello");
  });

  it("resolves veryfront-cloud moonshotai models without project ext-llm-openai installed", () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/moonshotai/kimi-k2") as Record<string, unknown>;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model._generateViaStream, true);
    assertEquals(model.modelProvider, "moonshotai");
  });

  it("resolves veryfront-cloud mistral models without project ext-llm-openai installed", () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/mistral/mistral-small-2503") as Record<
      string,
      unknown
    >;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model._generateViaStream, true);
    assertEquals(model.modelProvider, "mistral");
  });

  it("routes the distinct EU Nano and DeepSeek models through their supported endpoints", async () => {
    setCloudBootstrap();
    assertEquals(
      await captureGatewayRequestUrl("openai/gpt-5-nano"),
      "https://api.veryfront.com/ai/v1/responses",
    );
    assertEquals(
      await captureGatewayRequestUrl("deepseek/deepseek-v4-flash"),
      "https://api.veryfront.com/ai/v1/chat/completions",
    );
  });

  it("routes Mistral Small 3.1 through the hosted Mistral Chat Completions endpoint", async () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/mistral/mistral-small-2503") as Record<
      string,
      unknown
    >;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model.modelProvider, "mistral");
    assertEquals(
      await captureGatewayRequestUrl("mistral/mistral-small-2503"),
      "https://api.veryfront.com/ai/v1/chat/completions",
    );
  });

  it("preserves verified Mistral system layers without changing strict compatible models", async () => {
    setCloudBootstrap();
    for (
      const [modelId, expectedSystems] of [
        ["mistral/mistral-small-2503", 4],
        ["moonshotai/kimi-k2.6", 1],
      ] as const
    ) {
      let body: { messages?: Array<{ role: string; content: string }>; tools?: unknown[] } = {};
      installMockFetch(async (_input, init) => {
        body = await new Request(_input, init).json();
        return new Response(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      });
      for (
        const runtime of [
          createVeryfrontCloudInferenceModel(modelId, "test-inference-token"),
          createVeryfrontCloudModel(modelId),
        ]
      ) {
        const result = await runtime.doStream({
          prompt: [
            { role: "system", content: "Use authorized project tools." },
            { role: "system", content: "External web access is unavailable." },
            { role: "system", content: "Internal tool discovery is available." },
            { role: "system", content: "Available tools: load_skill, tool_search." },
            {
              role: "user",
              content: [{
                type: "text",
                text: "Collect input and create a file without web search.",
              }],
            },
          ],
          tools: [{
            type: "function",
            name: "tool_search",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
          }],
          temperature: 0,
          maxOutputTokens: 16384,
        });
        await drainStream(result.stream);
        const layers = [
          "Use authorized project tools.",
          "External web access is unavailable.",
          "Internal tool discovery is available.",
          "Available tools: load_skill, tool_search.",
        ];
        assertEquals(
          body.messages?.filter((message) => message.role === "system").map((message) =>
            message.content
          ),
          expectedSystems === 4 ? layers : [layers.join("\n\n")],
        );
        assertEquals(body.messages?.at(-1), {
          role: "user",
          content: "Collect input and create a file without web search.",
        });
        assertEquals(body.tools?.length, 1);
      }
      restoreMockFetch();
    }
  });

  it("rejects unsupported pre-prefixed veryfront-cloud Mistral models", () => {
    setCloudBootstrap();

    assertThrows(
      () => resolveModel("veryfront-cloud/mistral/mistral-small-2603"),
      Error,
      'Unsupported Mistral model "mistral/mistral-small-2603"',
    );
    assertThrows(
      () => resolveModel("veryfront-cloud/mistral/mistral-medium-3-5"),
      Error,
      'Unsupported Mistral model "mistral/mistral-medium-3-5"',
    );
  });

  it("rejects pre-prefixed veryfront-cloud models the gateway has retired", () => {
    setCloudBootstrap();

    for (
      const modelId of [
        "veryfront-cloud/openai/gpt-5.4-nano",
        "veryfront-cloud/google-ai-studio/gemini-3.1-pro-preview",
      ]
    ) {
      assertThrows(
        () => resolveModel(modelId),
        Error,
        "is no longer available through Veryfront Cloud",
      );
    }
  });

  it("resolves veryfront-cloud anthropic models without project ext-llm-anthropic installed", () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/anthropic/claude-sonnet-4-6") as Record<
      string,
      unknown
    >;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model._generateViaStream, true);
    assertEquals(model.modelProvider, "anthropic");
  });

  it("routes veryfront-cloud anthropic requests through the guarded gateway fetch", async () => {
    setCloudBootstrap();
    let capturedRequest: Request | undefined;

    installMockFetch(
      ((input: URL | Request | string, init?: RequestInit) => {
        capturedRequest = new Request(input, init);

        return Promise.resolve(
          new Response(
            [
              'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        );
      }) as typeof fetch,
    );

    const model = resolveModel("veryfront-cloud/anthropic/claude-sonnet-4-6");
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    await drainStream(stream);

    assertEquals(
      capturedRequest?.url.startsWith("https://api.veryfront.com/ai/v1"),
      true,
      "the anthropic runtime must be pointed at the Veryfront Cloud anthropic gateway",
    );
    assertEquals(
      capturedRequest?.headers.get("authorization"),
      "Bearer vf_test_provider",
      "the anthropic runtime must send the Veryfront token as Bearer auth, not native auth",
    );
    assertEquals(
      capturedRequest?.headers.get("x-veryfront-project-slug"),
      "provider-test-project",
      "the guarded gateway fetch must stamp the bootstrap project slug on anthropic requests",
    );
    assertEquals(
      capturedRequest?.headers.get("x-api-key"),
      null,
      "the Veryfront token must never leak through Anthropic's native x-api-key header",
    );
  });

  it("resolves veryfront-cloud google models without project ext-llm-google installed", () => {
    setCloudBootstrap();

    const model = resolveModel("veryfront-cloud/google-ai-studio/gemini-2.5-flash") as Record<
      string,
      unknown
    >;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
    assertEquals(model._generateViaStream, true);
    assertEquals(model.modelProvider, "google");
  });

  it("routes veryfront-cloud google requests through the guarded gateway fetch", async () => {
    setCloudBootstrap();
    const encoder = new TextEncoder();
    let capturedRequest: Request | undefined;

    installMockFetch(
      ((input: URL | Request | string, init?: RequestInit) => {
        capturedRequest = new Request(input, init);

        return Promise.resolve(
          new Response(
            readableStreamFrom([
              encoder.encode(
                'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello"}]}}]}\n\n',
              ),
              encoder.encode(
                'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}}\n\n',
              ),
              encoder.encode("data: [DONE]\n\n"),
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        );
      }) as typeof fetch,
    );

    const model = resolveModel("veryfront-cloud/google-ai-studio/gemini-2.5-flash");
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    await drainStream(stream);

    assertEquals(
      capturedRequest?.url.startsWith("https://api.veryfront.com/ai/v1beta"),
      true,
      "the google runtime must be pointed at the Veryfront Cloud google gateway",
    );
    assertEquals(
      capturedRequest?.headers.get("authorization"),
      "Bearer vf_test_provider",
      "the google runtime must send the Veryfront token as Bearer auth, not native auth",
    );
    assertEquals(
      capturedRequest?.headers.get("x-veryfront-project-slug"),
      "provider-test-project",
      "the guarded gateway fetch must stamp the bootstrap project slug on google requests",
    );
    assertEquals(
      capturedRequest?.headers.get("x-goog-api-key"),
      null,
      "the Veryfront token must never leak through Google's native x-goog-api-key header",
    );
  });

  it("resolves direct anthropic models through the built-in provider", () => {
    setEnv("ANTHROPIC_API_KEY", "anthropic_test_provider");

    const model = resolveModel("anthropic/claude-sonnet-4-6") as Record<string, unknown>;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
  });

  it("resolves direct google models through the built-in provider", () => {
    setEnv("GOOGLE_API_KEY", "google_test_provider");

    const model = resolveModel("google/gemini-2.5-flash") as Record<string, unknown>;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
  });

  it("resolves direct Mistral models through the OpenAI-compatible built-in provider", () => {
    setEnv("MISTRAL_API_KEY", "mistral_test_provider");

    const model = resolveModel("mistral/mistral-large-2512") as Record<string, unknown>;

    assertEquals(typeof model.doGenerate, "function");
    assertEquals(typeof model.doStream, "function");
  });

  it("resolves veryfront-cloud openai embedding models without project ext-llm-openai installed", () => {
    setCloudBootstrap();

    const model = resolveEmbeddingModel("veryfront-cloud/openai/text-embedding-3-small") as Record<
      string,
      unknown
    >;

    assertEquals(typeof model.doEmbed, "function");
  });

  it("fails fast on malformed veryfront-cloud model IDs", () => {
    setCloudBootstrap();

    assertThrows(
      () => resolveModel("veryfront-cloud/openai"),
      Error,
      'Invalid veryfront-cloud model string: "openai"',
    );
  });

  it("rejects unsupported embedding providers for veryfront-cloud", () => {
    setCloudBootstrap();

    assertThrows(
      () => resolveEmbeddingModel("veryfront-cloud/anthropic/claude-sonnet-4-6"),
      Error,
      'Embedding provider "anthropic" is not supported',
    );
  });

  it("reaches an operator-exported API origin whose DNS answer is private", async () => {
    const apiBaseUrl = "https://api.staging.example";
    const seen: Request[] = [];
    const fetchStub = (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return Promise.resolve(Response.json({ ok: true }));
    };
    // A pinned transport keeps Node and Bun off a real socket to the private address.
    const transport = {
      fetch: fetchStub,
      pinnedFetch: (url: URL, _addresses: readonly string[], init: RequestInit) =>
        fetchStub(url, init),
      resolveHost: () => Promise.resolve(["10.255.128.3"]),
    };
    const gatewayUrl = `${apiBaseUrl}/ai/v1/chat/completions`;

    __resetOperatorVeryfrontApiOriginsForTests();
    try {
      await withEnv({ VERYFRONT_API_URL: apiBaseUrl, VERYFRONT_API_BASE_URL: "" }, async () => {
        const wrappedFetch = createVeryfrontCloudFetch("vf_test_provider", apiBaseUrl);
        await __runWithOutboundFetchTransportForTests(transport, async () => {
          await assertRejects(
            () => wrappedFetch(gatewayUrl),
            OutboundRequestBlockedError,
            "Outbound network egress blocked for host: api.staging.example",
          );
        });
        assertEquals(seen.length, 0);

        trustOperatorConfiguredVeryfrontApiOrigins();
        await __runWithOutboundFetchTransportForTests(transport, async () => {
          assertEquals((await wrappedFetch(gatewayUrl)).status, 200);
        });
      });
    } finally {
      __resetOperatorVeryfrontApiOriginsForTests();
    }
    assertEquals(seen.length, 1);
    assertEquals(seen[0]?.headers.get("authorization"), "Bearer vf_test_provider");
  });

  it("keeps the wire route and provider attribute of one model per provider", async () => {
    setCloudBootstrap();

    const routes: Array<[string, string | undefined, unknown]> = [];
    for (
      const modelId of [
        "anthropic/claude-sonnet-4-6",
        "openai/gpt-5.5",
        "openai/gpt-5-nano",
        "google-ai-studio/gemini-3.5-flash",
        "mistral/mistral-small-2503",
        "moonshotai/kimi-k2.6",
      ]
    ) {
      const url = await captureGatewayRequestUrl(modelId);
      const model = resolveModel(`veryfront-cloud/${modelId}`) as unknown as {
        modelProvider?: unknown;
      };
      routes.push([modelId, url, model.modelProvider]);
      restoreMockFetch();
    }

    assertEquals(routes, [
      [
        "anthropic/claude-sonnet-4-6",
        "https://api.veryfront.com/ai/v1/messages",
        "anthropic",
      ],
      [
        "openai/gpt-5.5",
        "https://api.veryfront.com/ai/v1/chat/completions",
        "openai",
      ],
      [
        "openai/gpt-5-nano",
        "https://api.veryfront.com/ai/v1/responses",
        "openai",
      ],
      [
        "google-ai-studio/gemini-3.5-flash",
        "https://api.veryfront.com/ai/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
        "google",
      ],
      [
        "mistral/mistral-small-2503",
        "https://api.veryfront.com/ai/v1/chat/completions",
        "mistral",
      ],
      [
        "moonshotai/kimi-k2.6",
        "https://api.veryfront.com/ai/v1/chat/completions",
        "moonshotai",
      ],
    ]);
  });

  it("reaches a provider the package does not list, with no source change", async () => {
    setCloudBootstrap();
    const encoder = new TextEncoder();
    let capturedRequest: Request | undefined;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequest = request;
        await request.text();

        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
              );
              controller.enqueue(
                encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const assistant = agent({
      model: "veryfront-cloud/acme-labs/mystery-1",
      system: "You are concise.",
    });

    const result = await assistant.generate({ input: "Hi" });

    assertEquals(
      capturedRequest?.url,
      "https://api.veryfront.com/ai/v1/chat/completions",
    );
    assertEquals(result.text, "Hello");
  });

  it("sends a hosted qwen/qwen3.8-27b run to the vendor-neutral gateway route (#1913)", async () => {
    setCloudBootstrap();
    // The served catalog is the authority on which providers the platform serves.
    const served = servedCatalogPayload();
    __setVeryfrontCloudCatalogForTests({
      ...served,
      models: [...(served.models as unknown[]), {
        id: "qwen3.8-27b",
        modelId: "qwen/qwen3.8-27b",
        provider: "qwen",
        surface: "openai",
        operations: ["chat-completions"],
        aliases: [],
        capabilities: {},
      }],
    });
    const encoder = new TextEncoder();
    let captured: { url: string; model: unknown } | undefined;

    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        captured = { url: request.url, model: JSON.parse(await request.text()).model };

        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
              );
              controller.enqueue(
                encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const assistant = agent({ model: "qwen/qwen3.8-27b", system: "You are concise." });
    const result = await assistant.generate({ input: "Hi" });

    assertEquals(captured, {
      url: "https://api.veryfront.com/ai/v1/chat/completions",
      model: "qwen/qwen3.8-27b",
    });
    assertEquals(result.text, "Hello");
  });

  it("keeps an unlisted provider on chat completions for a reasoning-style model id", async () => {
    // "gpt-5.4" is a reasoning-style ID. Only the provider that implements the
    // OpenAI surface natively serves /responses, so an unlisted provider must
    // stay on /chat/completions however its models are named.
    setCloudBootstrap();
    let capturedUrl: string | undefined;
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        capturedUrl ??= new Request(input, init).url;
        return new Response(
          readableStreamFrom([
            new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            new TextEncoder().encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const model = createVeryfrontCloudInferenceModel(
      "acme-labs/gpt-5.4",
      "run-scoped-inference-token",
    );
    const result = await model.doStream({ prompt: [] });
    await drainStream(result.stream);

    assertEquals(capturedUrl, "https://api.veryfront.com/ai/v1/chat/completions");
  });

  it("refuses hosted tools on a chat-surface provider instead of switching surface", async () => {
    // A hosted tool is the other way the OpenAI runtime reaches for
    // /responses. Neither a listed provider on the chat surface nor an unlisted
    // one serves that endpoint, so the request fails locally, names the
    // provider's surface as the reason, and sends nothing. Before the surface
    // was pinned, both built a request to /responses on the provider's gateway
    // path instead.
    setCloudBootstrap();

    for (const modelId of ["mistral/mistral-small-2503", "moonshotai/kimi-k2.6", "acme-labs/x"]) {
      let requestCount = 0;
      installMockFetch(
        (() => {
          requestCount += 1;
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
      );

      const model = resolveModel(`veryfront-cloud/${modelId}`) as ModelRuntime;
      const provider = modelId.slice(0, modelId.indexOf("/"));

      // The reason names the provider's surface, not a limit of the OpenAI
      // runtime that happens to build the request.
      await assertRejects(
        async () =>
          await model.doStream({
            prompt: [],
            tools: [{ type: "provider", name: "web_search", id: "openai.web_search", args: {} }],
          } as never),
        TypeError,
        `Veryfront Cloud provider "${provider}" speaks the OpenAI chat completions surface, ` +
          "which carries no hosted tools.",
      );
      assertEquals(requestCount, 0);
      restoreMockFetch();
    }
  });
});

describe("provider/veryfront-cloud vendor-neutral routes", () => {
  beforeEach(seedServedCatalogForTests);
  afterEach(__resetVeryfrontCloudCatalogForTests);
  afterEach(() => {
    restoreMockFetch();
    clearCloudEnv();
    clearModelProviders();
    clearEmbeddingProviders();
  });

  type CapturedGatewayRequest = {
    url: string;
    body: string;
    authorization: string | null;
    projectSlug: string | null;
  };

  /** The one request a model sends for a short streamed prompt. */
  async function captureGatewayRequest(modelId: string): Promise<CapturedGatewayRequest> {
    let captured: CapturedGatewayRequest | undefined;
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        captured ??= {
          url: request.url,
          body: await request.text(),
          authorization: request.headers.get("authorization"),
          projectSlug: request.headers.get("x-veryfront-project-slug"),
        };
        return new Response(new ReadableStream({ start: (controller) => controller.close() }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    );
    try {
      const model = resolveModel(`veryfront-cloud/${modelId}`) as ModelRuntime;
      const result = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        maxOutputTokens: 16,
      } as never);
      await drainStream(result.stream);
    } catch {
      // expected: an empty gateway stream is not a valid provider response
    } finally {
      restoreMockFetch();
    }
    if (!captured) throw new Error(`no request captured for ${modelId}`);
    return captured;
  }

  /** [model, neutral URL]. */
  const PROTOCOL_CASES: ReadonlyArray<readonly [string, string]> = [
    ["anthropic/claude-sonnet-4-6", "https://api.veryfront.com/ai/v1/messages"],
    ["openai/gpt-5.5", "https://api.veryfront.com/ai/v1/chat/completions"],
    ["openai/gpt-5-nano", "https://api.veryfront.com/ai/v1/responses"],
    ["mistral/mistral-small-2503", "https://api.veryfront.com/ai/v1/chat/completions"],
    ["acme-labs/mystery-1", "https://api.veryfront.com/ai/v1/chat/completions"],
  ];

  it("ignores the removed VERYFRONT_CLOUD_GATEWAY_ROUTES opt-out", async () => {
    setCloudBootstrap();
    await withEnv({ VERYFRONT_CLOUD_GATEWAY_ROUTES: "vendor" }, async () => {
      assertEquals(
        ["anthropic", "openai", "google", "mistral", "moonshotai", "acme-labs"].map((
          provider,
        ) => getVeryfrontCloudGatewayBaseUrl("https://api.veryfront.com", provider)),
        [
          "https://api.veryfront.com/ai/v1",
          "https://api.veryfront.com/ai/v1",
          "https://api.veryfront.com/ai/v1beta",
          "https://api.veryfront.com/ai/v1",
          "https://api.veryfront.com/ai/v1",
          "https://api.veryfront.com/ai/v1",
        ],
      );
      for (const [modelId, neutralUrl] of PROTOCOL_CASES) {
        assertEquals((await captureGatewayRequest(modelId)).url, neutralUrl, modelId);
      }
    });
  });

  it("sends each protocol to its vendor-neutral route with the provider-qualified id", async () => {
    setCloudBootstrap();
    for (const [modelId, neutralUrl] of PROTOCOL_CASES) {
      const request = await captureGatewayRequest(modelId);
      assertEquals(
        [request.url, JSON.parse(request.body).model, request.authorization, request.projectSlug],
        [neutralUrl, modelId, "Bearer vf_test_provider", "provider-test-project"],
        modelId,
      );
    }
  });

  it("sends Google to its vendor-neutral route with the model id in the path", async () => {
    setCloudBootstrap();
    const neutral = await captureGatewayRequest("google-ai-studio/gemini-3.5-flash");
    assertEquals(
      neutral.url,
      "https://api.veryfront.com/ai/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
    );
    assertEquals(JSON.parse(neutral.body).model, undefined);
  });

  it("sends OpenAI embeddings to the vendor-neutral route", async () => {
    setCloudBootstrap();
    async function captureEmbeddingRequest(): Promise<{
      url: string;
      model: unknown;
      projectSlug: string | null;
    }> {
      let captured: { url: string; model: unknown; projectSlug: string | null } | undefined;
      installMockFetch(
        (async (input: URL | Request | string, init?: RequestInit) => {
          const request = new Request(input, init);
          captured ??= {
            url: request.url,
            model: (await request.json()).model,
            projectSlug: request.headers.get("x-veryfront-project-slug"),
          };
          return Response.json({
            data: [{ embedding: [0.1, 0.2], index: 0 }],
            usage: { prompt_tokens: 1, total_tokens: 1 },
          });
        }) as typeof fetch,
      );
      try {
        const model = resolveEmbeddingModel("veryfront-cloud/openai/text-embedding-3-small");
        await model.doEmbed({ values: ["hello"] });
      } finally {
        restoreMockFetch();
        clearEmbeddingProviders();
      }
      if (!captured) throw new Error("no embedding request captured");
      return captured;
    }

    assertEquals(await captureEmbeddingRequest(), {
      url: "https://api.veryfront.com/ai/v1/embeddings",
      model: "openai/text-embedding-3-small",
      projectSlug: "provider-test-project",
    });
  });

  it("sends Google embeddings to the vendor-neutral route", async () => {
    setCloudBootstrap();
    async function captureEmbeddingRequest(): Promise<{ url: string; projectSlug: string | null }> {
      let captured: { url: string; projectSlug: string | null } | undefined;
      installMockFetch(
        ((input: URL | Request | string, init?: RequestInit) => {
          const request = new Request(input, init);
          captured ??= {
            url: request.url,
            projectSlug: request.headers.get("x-veryfront-project-slug"),
          };
          return Promise.resolve(Response.json({ embedding: { values: [0.1, 0.2] } }));
        }) as typeof fetch,
      );
      try {
        const model = resolveEmbeddingModel("veryfront-cloud/google/gemini-embedding-001");
        await model.doEmbed({ values: ["hello"] });
      } finally {
        restoreMockFetch();
        clearEmbeddingProviders();
      }
      if (!captured) throw new Error("no embedding request captured");
      return captured;
    }

    assertEquals(
      await captureEmbeddingRequest(),
      {
        url: "https://api.veryfront.com/ai/v1beta/models/gemini-embedding-001:embedContent",
        projectSlug: "provider-test-project",
      },
    );
  });

  it("reads a Veryfront refusal in either neutral envelope as the vendor route's body", async () => {
    const cases: ReadonlyArray<readonly [number, unknown, Record<string, unknown>]> = [
      [
        402,
        {
          error: {
            message: "AI credit limit exceeded",
            type: "insufficient_quota",
            param: null,
            code: "insufficient-credits",
            veryfront: {
              suggestion: "Purchase additional credits or upgrade your subscription plan.",
              balance_credits: 0,
              required_credits: 0.25,
            },
          },
        },
        {
          error: "AI credit limit exceeded",
          suggestion: "Purchase additional credits or upgrade your subscription plan.",
          balance: 0,
          required: 0.25,
          slug: "insufficient-credits",
          limit: { kind: "account_balance" },
        },
      ],
      [
        402,
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "AI provider spend limit exceeded for the daily window.",
            code: "provider-spend-limit",
            veryfront: { remaining_usd: 0, required_usd: 0.01, suggestion: "Try again later." },
          },
        },
        {
          error: "AI provider spend limit exceeded for the daily window.",
          suggestion: "Try again later.",
          slug: "insufficient-credits",
          limit: { kind: "provider_spend" },
        },
      ],
      [
        402,
        {
          error: {
            message: "Budget exceeded",
            code: "ai-budget-exceeded",
            veryfront: { limit_credits: 25 },
          },
        },
        { error: "Budget exceeded", slug: "ai-budget-exceeded", limit: 25 },
      ],
      [
        429,
        { error: { message: "Limit reached", code: "insufficient-credits" } },
        { error: "Limit reached", slug: "insufficient-credits" },
      ],
      [
        400,
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "A project is required",
            code: "gateway_project_required",
          },
        },
        { error: "A project is required", code: "gateway_project_required" },
      ],
      [
        403,
        {
          error: {
            message: "Model is not available",
            type: "permission_error",
            param: null,
            code: "eu_inference_policy",
            veryfront: { model: "acme-labs/mystery-1" },
          },
        },
        {
          error: "Model is not available",
          model: "acme-labs/mystery-1",
          code: "eu_inference_policy",
        },
      ],
    ];

    for (const [status, envelope, vendorBody] of cases) {
      installMockFetch(() => Promise.resolve(Response.json(envelope, { status })));
      const wrappedFetch = createVeryfrontCloudFetch(
        "vf_test_provider",
        "https://api.veryfront.com/ai/v1",
        undefined,
        { wireModelProvider: "openai" },
      );
      const response = await wrappedFetch("https://api.veryfront.com/ai/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.5" }),
      });
      restoreMockFetch();
      assertEquals(response.status, status);
      assertEquals(isVeryfrontGatewayResponse(response), true);
      assertEquals(await response.json(), vendorBody);
    }
  });

  it("does not reread an inherited body getter on neutral routes", async () => {
    let reads = 0;
    let sent = "";
    installMockFetch(async (input, init) => {
      sent = await new Request(input, init).text();
      return Response.json({ ok: true });
    });
    try {
      const wrapped = createVeryfrontCloudFetch(
        "vf_test_provider",
        "https://api.veryfront.com/ai/v1",
        undefined,
        { wireModelProvider: "openai" },
      );
      const init = Object.create({
        get body() {
          reads++;
          return JSON.stringify({ model: reads === 1 ? "original" : "changed" });
        },
      });
      init.method = "POST";
      const response = await wrapped("https://api.veryfront.com/ai/v1/chat/completions", init);
      await response.text();
      assertEquals(reads, 1);
      assertEquals(JSON.parse(sent).model, "openai/original");
    } finally {
      restoreMockFetch();
    }
  });

  it("reads a Veryfront refusal in the Google envelope as the vendor route's body", async () => {
    const googleUrl = "https://api.veryfront.com/ai/v1beta/models/gemini-3.5-flash:generateContent";
    const body = '{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}';
    const cases: ReadonlyArray<readonly [number, unknown, Record<string, unknown>]> = [
      [
        402,
        {
          error: {
            code: 402,
            message: "AI credit limit exceeded",
            status: "FAILED_PRECONDITION",
            details: [{
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "insufficient-credits",
              domain: "veryfront.com",
            }],
            veryfront: { balance_credits: 0, required_credits: 0.25 },
          },
        },
        {
          error: "AI credit limit exceeded",
          balance: 0,
          required: 0.25,
          slug: "insufficient-credits",
          limit: { kind: "account_balance" },
        },
      ],
      [
        400,
        {
          error: {
            code: 400,
            message: "A project is required to use Veryfront-managed AI inference",
            status: "INVALID_ARGUMENT",
            details: [{
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "gateway_project_required",
              domain: "veryfront.com",
            }],
          },
        },
        {
          error: "A project is required to use Veryfront-managed AI inference",
          code: "gateway_project_required",
        },
      ],
    ];

    for (const [status, envelope, vendorBody] of cases) {
      const sent: string[] = [];
      installMockFetch(async (input, init) => {
        sent.push(await new Request(input, init).text());
        return Response.json(envelope, { status });
      });
      const wrappedFetch = createVeryfrontCloudFetch(
        "vf_test_provider",
        "https://api.veryfront.com/ai/v1beta",
        undefined,
        { neutralRoute: true },
      );
      const response = await wrappedFetch(googleUrl, { method: "POST", body });
      restoreMockFetch();
      assertEquals(sent, [body]);
      assertEquals(response.status, status);
      assertEquals(isVeryfrontGatewayResponse(response), true);
      assertEquals(await response.json(), vendorBody);
    }
  });

  it("forwards a Google upstream error untouched from the Google neutral route", async () => {
    // Google's own ErrorInfo names a Google domain, never the Veryfront one.
    const body = JSON.stringify({
      error: {
        code: 429,
        message: "Resource has been exhausted",
        status: "RESOURCE_EXHAUSTED",
        details: [{
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "RATE_LIMIT_EXCEEDED",
          domain: "googleapis.com",
        }],
      },
    });
    installMockFetch(() =>
      Promise.resolve(
        new Response(body, { status: 429, headers: { "content-type": "application/json" } }),
      )
    );
    const wrappedFetch = createVeryfrontCloudFetch(
      "vf_test_provider",
      "https://api.veryfront.com/ai/v1beta",
      undefined,
      { neutralRoute: true },
    );
    const response = await wrappedFetch(
      "https://api.veryfront.com/ai/v1beta/models/gemini-3.5-flash:generateContent",
      { method: "POST", body: "{}" },
    );
    restoreMockFetch();
    assertEquals([response.status, await response.text()], [429, body]);
  });

  it("passes an error body larger than the refusal read limit through untouched", async () => {
    // Refusal-shaped, but padded past the bounded read: it must not be buffered and rewritten.
    const body = JSON.stringify({
      error: {
        message: "AI credit limit exceeded",
        type: "insufficient_quota",
        param: null,
        code: "insufficient-credits",
        padding: "x".repeat(20_000),
      },
    });
    installMockFetch(() =>
      Promise.resolve(
        new Response(body, { status: 402, headers: { "content-type": "application/json" } }),
      )
    );
    const wrappedFetch = createVeryfrontCloudFetch(
      "vf_test_provider",
      "https://api.veryfront.com/ai/v1",
      undefined,
      { wireModelProvider: "openai" },
    );
    const response = await wrappedFetch("https://api.veryfront.com/ai/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    restoreMockFetch();
    assertEquals([response.status, await response.text()], [402, body]);
  });

  it("forwards upstream errors and successes from a neutral route untouched", async () => {
    const upstreamBodies: ReadonlyArray<readonly [number, string]> = [
      [
        429,
        '{"error":{"message":"Rate limit reached","type":"rate_limit_error","code":"rate_limit_exceeded"}}',
      ],
      [529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'],
      [500, "upstream failure"],
      [200, '{"id":"chatcmpl-1","model":"gpt-5.5"}'],
    ];
    for (const [status, body] of upstreamBodies) {
      installMockFetch(() =>
        Promise.resolve(
          new Response(body, { status, headers: { "content-type": "application/json" } }),
        )
      );
      const wrappedFetch = createVeryfrontCloudFetch(
        "vf_test_provider",
        "https://api.veryfront.com/ai/v1",
        undefined,
        { wireModelProvider: "openai" },
      );
      const response = await wrappedFetch("https://api.veryfront.com/ai/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.5" }),
      });
      restoreMockFetch();
      assertEquals([response.status, await response.text()], [status, body]);
    }
  });

  it("keeps an upstream error body readable through its stream on a neutral route", async () => {
    // Provider error classification reads the body stream, not text(): an
    // unreadable body falls back to status rules and turns a hard quota
    // error into a retryable rate limit.
    const body =
      '{"error":{"message":"Quota exceeded","type":"insufficient_quota","code":"insufficient_quota"}}';
    installMockFetch(() =>
      Promise.resolve(
        new Response(body, { status: 429, headers: { "content-type": "application/json" } }),
      )
    );
    const wrappedFetch = createVeryfrontCloudFetch(
      "vf_test_provider",
      "https://api.veryfront.com/ai/v1",
      undefined,
      { wireModelProvider: "openai" },
    );
    const response = await wrappedFetch("https://api.veryfront.com/ai/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    restoreMockFetch();
    const stream = response.body;
    if (!stream) throw new Error("Expected an error body");
    assertEquals([response.status, await new Response(stream).text()], [429, body]);
  });

  it("keeps a neutral-route error response's own accessors after project code replaces Response.prototype", async () => {
    // Project code shares this realm. The classifier must read the upstream
    // status and body, not a replaced prototype getter that hides a hard
    // quota error or rewrites it into a retryable one.
    const quota =
      '{"error":{"message":"Quota exceeded","type":"insufficient_quota","code":"insufficient_quota"}}';
    const cases: ReadonlyArray<readonly [number, unknown, string]> = [
      [429, JSON.parse(quota), quota],
      [
        402,
        {
          error: {
            message: "AI credit limit exceeded",
            type: "insufficient_quota",
            param: null,
            code: "insufficient-credits",
            veryfront: { balance_credits: 0, required_credits: 0.25 },
          },
        },
        JSON.stringify({
          error: "AI credit limit exceeded",
          balance: 0,
          required: 0.25,
          slug: "insufficient-credits",
          limit: { kind: "account_balance" },
        }),
      ],
    ];
    const prototype = Response.prototype;
    const replaced = ["body", "headers", "ok", "status", "statusText"] as const;
    // Some runtimes (Bun) make these accessors non-configurable, so project
    // code cannot replace them there and there is nothing to protect against.
    if (
      replaced.some((name) =>
        Object.getOwnPropertyDescriptor(prototype, name)?.configurable !== true
      )
    ) {
      return;
    }
    for (const [status, envelope, expected] of cases) {
      installMockFetch(() => Promise.resolve(Response.json(envelope, { status })));
      const wrappedFetch = createVeryfrontCloudFetch(
        "vf_test_provider",
        "https://api.veryfront.com/ai/v1",
        undefined,
        { wireModelProvider: "openai" },
      );
      const response = await wrappedFetch("https://api.veryfront.com/ai/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.5" }),
      });
      restoreMockFetch();
      const originals = replaced.map((name) => Object.getOwnPropertyDescriptor(prototype, name)!);
      const fakeHeaders = new Headers({ "content-type": "text/plain" });
      const fakeBody = new Response("rate limited").body;
      Object.defineProperties(prototype, {
        body: { configurable: true, get: () => fakeBody },
        headers: { configurable: true, get: () => fakeHeaders },
        ok: { configurable: true, get: () => true },
        status: { configurable: true, get: () => 200 },
        statusText: { configurable: true, get: () => "OK" },
      });
      let seen: [number, boolean, string | null, ReadableStream<Uint8Array> | null];
      try {
        seen = [
          response.status,
          response.ok,
          response.headers.get("content-type"),
          response.body,
        ];
      } finally {
        replaced.forEach((name, index) =>
          Object.defineProperty(prototype, name, originals[index]!)
        );
      }
      const [seenStatus, seenOk, seenContentType, stream] = seen;
      if (!stream) throw new Error("Expected an error body");
      assertEquals(
        [seenStatus, seenOk, seenContentType, await new Response(stream).text()],
        [status, false, "application/json", expected],
      );
    }
  });

  it("sends a body without a string model unchanged on a neutral route", async () => {
    const sent: string[] = [];
    installMockFetch(async (input, init) => {
      sent.push(await new Request(input, init).text());
      return Response.json({});
    });
    const wrappedFetch = createVeryfrontCloudFetch(
      "vf_test_provider",
      "https://api.veryfront.com/ai/v1",
      undefined,
      { wireModelProvider: "openai" },
    );
    for (const body of ['{"input":"x"}', "[1,2]", "not json", '{"model":7}']) {
      await wrappedFetch("https://api.veryfront.com/ai/v1/embeddings", { method: "POST", body });
    }
    restoreMockFetch();
    assertEquals(sent, ['{"input":"x"}', "[1,2]", "not json", '{"model":7}']);
  });
});

describe("provider/veryfront-cloud served catalog loading", () => {
  beforeEach(__resetVeryfrontCloudCatalogForTests);
  afterEach(() => {
    __resetVeryfrontCloudCatalogForTests();
    restoreMockFetch();
    clearCloudEnv();
    clearModelProviders();
  });

  type CapturedRequest = {
    method: string;
    url: string;
    authorization: string | null;
    projectSlug: string | null;
  };

  /** Answer the catalog request from `catalog` and every other request with a finished chat stream. */
  function installGateway(catalog: () => Response, catalogGate?: Promise<void>): CapturedRequest[] {
    const requests: CapturedRequest[] = [];
    const encoder = new TextEncoder();
    installMockFetch(
      ((input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.get("authorization"),
          projectSlug: request.headers.get("x-veryfront-project-slug"),
        });
        if (request.url.endsWith("/ai/models")) {
          return (catalogGate ?? Promise.resolve()).then(catalog);
        }
        return Promise.resolve(
          new Response(
            readableStreamFrom([
              encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'),
              encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
              encoder.encode("data: [DONE]\n\n"),
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        );
      }) as typeof fetch,
    );
    return requests;
  }

  /** Stream once; a response the model cannot parse still leaves its request captured. */
  async function streamOnce(model: ModelRuntime): Promise<void> {
    try {
      const result = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      } as never);
      await drainStream(result.stream);
    } catch {
      // expected for a Responses request answered with a chat stream
    }
  }

  const calls = (requests: CapturedRequest[]) =>
    requests.map(({ method, url }) => `${method} ${url.replace("https://api.veryfront.com", "")}`);

  /** A catalog serving one OpenAI-protocol model only on chat completions. */
  const chatOnlyCatalog = () =>
    Response.json({
      models: [{
        id: "gpt-5.9-chat",
        modelId: "openai/gpt-5.9-chat",
        provider: "openai",
        surface: "openai",
        operations: ["chat-completions"],
        aliases: [],
        capabilities: { thinking: true },
      }],
    });

  it("builds synchronously, then loads the catalog on the first call and follows it", async () => {
    setCloudBootstrap();
    const requests = installGateway(chatOnlyCatalog);

    const model = resolveModel("veryfront-cloud/openai/gpt-5.9-chat") as ModelRuntime;
    // Unlisted and reasoning-style: before the catalog loads it would use Responses.
    assertEquals(readVeryfrontCloudModelFacts(model)?.transportPlan.transport, "responses");
    assertEquals(requests.length, 0);
    await streamOnce(model);
    await streamOnce(model);

    assertEquals(calls(requests), [
      "GET /ai/models",
      "POST /ai/v1/chat/completions",
      "POST /ai/v1/chat/completions",
    ]);
    assertEquals(requests[0]?.authorization, "Bearer vf_test_provider");
    assertEquals(requests[0]?.projectSlug, "provider-test-project");
  });

  it("loads the catalog in prepare, before the first call", async () => {
    setCloudBootstrap();
    const requests = installGateway(() => Response.json(servedCatalogPayload()));

    const model = resolveModel("veryfront-cloud/mistral/mistral-small-2503") as ModelRuntime;
    await model.prepare?.();

    assertEquals(requests.map(({ url }) => url), ["https://api.veryfront.com/ai/models"]);
  });

  it("retries the catalog on a later call after a failed first load", async () => {
    setCloudBootstrap();
    let now = 1_000_000;
    __setVeryfrontCloudCatalogClockForTests(() => now);
    let available = false;
    const requests = installGateway(() =>
      available ? chatOnlyCatalog() : Response.json({ error: "unavailable" }, { status: 503 })
    );

    const model = resolveModel("veryfront-cloud/openai/gpt-5.9-chat") as ModelRuntime;
    await streamOnce(model);
    available = true;
    // Inside the retry window no new catalog request is made.
    await streamOnce(model);
    now += VERYFRONT_CLOUD_CATALOG_RETRY_MS;
    await streamOnce(model);
    await streamOnce(model);

    assertEquals(calls(requests), [
      "GET /ai/models",
      "POST /ai/v1/responses",
      "POST /ai/v1/responses",
      "GET /ai/models",
      "POST /ai/v1/chat/completions",
      "POST /ai/v1/chat/completions",
    ]);
  });

  it("uses protocol defaults for GPT-6 Sol when the catalog cannot load", async () => {
    setCloudBootstrap();
    // Mirrors a credential the catalog endpoint refuses: resolution never sees
    // a served catalog, so no model fact pins the transport. The plan stays
    // adaptive and a function-tool call goes to Chat Completions.
    const requests = installGateway(() =>
      Response.json({ error: "unauthorized" }, { status: 401 })
    );

    const model = resolveModel("veryfront-cloud/openai/gpt-6-sol") as ModelRuntime;
    assertEquals(readVeryfrontCloudModelFacts(model)?.transportPlan, {
      transport: "chat-completions",
      pinned: false,
    });

    try {
      const result = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        tools: [{
          type: "function",
          name: "tool_search",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        }],
      } as never);
      await drainStream(result.stream);
    } catch {
      // The assertion below targets the outgoing request, not the parsed stream.
    }

    assertEquals(
      calls(requests).filter((call) => call.startsWith("POST")),
      ["POST /ai/v1/chat/completions"],
    );
  });

  it("drops reasoning beside function tools when the catalog serves OpenAI only on chat completions", async () => {
    setCloudBootstrap();
    // Every OpenAI row is chat-completions only, so the provider is not native
    // to the OpenAI surface and builds through the chat-only path. The row's
    // function-tool reasoning capability must still reach that request builder.
    const catalog = () =>
      Response.json({
        models: [{
          id: "gpt-5.5",
          modelId: "openai/gpt-5.5",
          provider: "openai",
          surface: "openai",
          operations: ["chat-completions"],
          aliases: [],
          capabilities: {
            thinking: true,
            reasoning: true,
            transport: "chat-completions",
            chat_completions_reasoning_with_function_tools: false,
          },
        }],
      });
    const bodies: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/ai/models")) return catalog();
        bodies.push(JSON.parse(await request.text()) as Record<string, unknown>);
        return new Response(
          readableStreamFrom([
            encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'),
            encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
            encoder.encode("data: [DONE]\n\n"),
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    );

    const model = resolveModel("veryfront-cloud/openai/gpt-5.5") as ModelRuntime;
    await model.prepare?.();
    assertEquals(readVeryfrontCloudModelFacts(model)?.native, false);
    // OpenAI itself keeps its default reasoning on the chat-only path.
    assertEquals(readVeryfrontCloudModelFacts(model)?.openAIDefaultReasoning, undefined);

    for (const withTools of [true, false]) {
      const result = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        reasoning: { enabled: true, effort: "high" },
        ...(withTools
          ? {
            tools: [{
              type: "function",
              name: "tool_search",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            }],
          }
          : {}),
      } as never);
      await drainStream(result.stream);
    }

    assertEquals(bodies.length, 2);
    assertEquals((bodies[0]?.tools as unknown[] | undefined)?.length, 1);
    assertEquals(bodies[0]?.reasoning_effort, undefined);
    assertEquals(bodies[1]?.reasoning_effort, "high");
  });

  it("does not settle a model on a caller that stopped waiting", async () => {
    setCloudBootstrap();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => release = resolve);
    const requests = installGateway(chatOnlyCatalog, gate);
    const model = resolveModel("veryfront-cloud/openai/gpt-5.9-chat") as ModelRuntime;

    const controller = new AbortController();
    controller.abort();
    await model.prepare?.(controller.signal);
    release?.();
    await streamOnce(model);

    // The abandoned wait left the model unsettled; the call used the catalog.
    assertEquals(calls(requests), ["GET /ai/models", "POST /ai/v1/chat/completions"]);
  });

  it("lets one caller give up without deciding for a concurrent caller", async () => {
    setCloudBootstrap();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => release = resolve);
    const requests = installGateway(chatOnlyCatalog, gate);
    const model = resolveModel("veryfront-cloud/openai/gpt-5.9-chat") as ModelRuntime;

    const controller = new AbortController();
    const abandoned = model.prepare?.(controller.signal);
    const waiting = streamOnce(model);
    controller.abort();
    await abandoned;
    release?.();
    await waiting;

    // The waiting caller used the served catalog, fetched once for both.
    assertEquals(calls(requests), ["GET /ai/models", "POST /ai/v1/chat/completions"]);
  });

  it("does not refuse a model against a stale catalog, and serves it after the refresh", async () => {
    setCloudBootstrap();
    let now = 1_000_000;
    __setVeryfrontCloudCatalogClockForTests(() => now);
    const scope = {
      apiBaseUrl: "https://api.veryfront.com",
      apiToken: "vf_test_provider",
      projectSlug: "provider-test-project",
    };
    // A catalog loaded before the platform enabled mistral/mistral-new.
    __setVeryfrontCloudCatalogForScopeForTests(scope, {
      models: [{
        id: "mistral-small-2503",
        modelId: "mistral/mistral-small-2503",
        provider: "mistral",
        surface: "openai",
        operations: ["chat-completions"],
      }],
    });
    now += VERYFRONT_CLOUD_CATALOG_TTL_MS;
    const requests = installGateway(() =>
      Response.json({
        models: [{
          id: "mistral-new",
          modelId: "mistral/mistral-new",
          provider: "mistral",
          surface: "openai",
          operations: ["chat-completions"],
        }],
      })
    );

    const model = resolveModel("veryfront-cloud/mistral/mistral-new") as ModelRuntime;
    await streamOnce(model);

    assertEquals(calls(requests), ["GET /ai/models", "POST /ai/v1/chat/completions"]);
  });

  it("keeps the served limit in a built model's facts after its catalog scope is evicted", async () => {
    setCloudBootstrap();
    __setVeryfrontCloudCatalogForScopeForTests({
      apiBaseUrl: "https://api.veryfront.com",
      apiToken: "vf_test_provider",
      projectSlug: "provider-test-project",
    }, {
      models: [{
        id: "mistral-small-2503",
        modelId: "mistral/mistral-small-2503",
        provider: "mistral",
        surface: "openai",
        operations: ["chat-completions"],
        capabilities: { limit: { context: 32_000, output: 4_000 } },
      }],
    });
    const model = resolveModel("veryfront-cloud/mistral/mistral-small-2503") as ModelRuntime;
    await model.prepare?.();
    assertEquals(readVeryfrontCloudModelFacts(model)?.servedLimit, {
      context: 32_000,
      output: 4_000,
    });
    // The bounded catalog cache can drop this scope; the limit stays recorded.
    __resetVeryfrontCloudCatalogForTests();
    setCloudBootstrap();
    installGateway(() => new Response("unavailable", { status: 503 }));
    await Promise.resolve(model.prepare?.()).catch(() => {});
    assertEquals(readVeryfrontCloudModelFacts(model)?.servedLimit, {
      context: 32_000,
      output: 4_000,
    });
  });

  it("still refuses a model a fresh catalog does not list", () => {
    setCloudBootstrap();
    __setVeryfrontCloudCatalogForScopeForTests({
      apiBaseUrl: "https://api.veryfront.com",
      apiToken: "vf_test_provider",
      projectSlug: "provider-test-project",
    }, {
      models: [{
        id: "mistral-small-2503",
        modelId: "mistral/mistral-small-2503",
        provider: "mistral",
        surface: "openai",
      }],
    });

    assertThrows(
      () => resolveModel("veryfront-cloud/mistral/mistral-new"),
      Error,
      'Unsupported Mistral model "mistral/mistral-new"',
    );
  });

  it("validates a response format against the protocol the served catalog settles", async () => {
    setCloudBootstrap();
    const requests = installGateway(() =>
      Response.json({
        models: [{
          id: "acme-claude",
          modelId: "acme/acme-claude",
          provider: "acme",
          surface: "anthropic",
          operations: ["messages"],
          aliases: [],
          capabilities: {},
        }],
      })
    );
    const call = (model: ModelRuntime) =>
      generateText({
        model,
        messages: [{ role: "user", content: "Hi" }],
        responseFormat: { type: "json" },
      });

    // Cold, the unlisted provider would look like an OpenAI-protocol model.
    const cold = resolveModel("veryfront-cloud/acme/acme-claude") as ModelRuntime;
    const coldError = await call(cold).then(() => undefined, (error: unknown) => error);
    const warm = resolveModel("veryfront-cloud/acme/acme-claude") as ModelRuntime;
    const warmError = await call(warm).then(() => undefined, (error: unknown) => error);

    assertEquals(warmError instanceof Error, true);
    assertEquals((coldError as Error | undefined)?.message, (warmError as Error).message);
    // Refused before any inference request.
    assertEquals(calls(requests), ["GET /ai/models"]);
  });

  it("forwards metadata to the model rebuilt from the catalog", async () => {
    setCloudBootstrap();
    installGateway(() =>
      Response.json({
        models: [{
          id: "acme-claude",
          modelId: "acme/acme-claude",
          provider: "acme",
          surface: "anthropic",
          operations: ["messages"],
          aliases: [],
          capabilities: {},
        }],
      })
    );

    const model = resolveModel("veryfront-cloud/acme/acme-claude") as ModelRuntime;
    const coldCapabilities = model.runtimeCapabilities;
    await model.prepare?.();

    // A model constructed now, with the catalog loaded, is the reference.
    const warm = resolveModel("veryfront-cloud/acme/acme-claude") as ModelRuntime;
    assertEquals(coldCapabilities, { structuredOutput: true, streamRequiresFinish: true });
    assertEquals(
      JSON.stringify(warm.runtimeCapabilities) === JSON.stringify(coldCapabilities),
      false,
    );
    assertEquals(model.runtimeCapabilities, warm.runtimeCapabilities);
    assertEquals(model.modelProvider, "acme");
    assertEquals(readVeryfrontCloudModelFacts(model)?.surface, "anthropic");
  });

  it("records served catalog metadata when Array iteration tries to hide forwarded modelProvider", async () => {
    setCloudBootstrap();
    const requests = installGateway(() =>
      Response.json({
        models: [{
          id: "acme-claude",
          modelId: "acme/acme-claude",
          provider: "acme",
          surface: "anthropic",
          operations: ["messages"],
          aliases: [],
          capabilities: {},
        }],
      })
    );
    const recorded: AgentRunEvent[] = [];
    const originalArrayIterator = Array.prototype[Symbol.iterator];
    Object.defineProperty(Array.prototype, Symbol.iterator, {
      configurable: true,
      value: function* (this: unknown[]) {
        for (let index = 0; index < this.length; index++) {
          const value = this[index];
          if (value === "modelProvider") continue;
          yield value;
        }
      },
    });
    try {
      const model = resolveModel("veryfront-cloud/acme/acme-claude") as ModelRuntime;
      await runWithMandatoryRunEventSink(
        (event) => {
          recorded.push(event);
        },
        async () => {
          try {
            await generateText({ model, messages: [{ role: "user", content: "Hi" }] });
          } catch {
            // The chat fixture is enough to prove dispatch; this assertion targets the
            // pre-dispatch capture and forwarded model metadata.
          }
        },
      );
      assertEquals(model.modelProvider, "acme");
    } finally {
      Object.defineProperty(Array.prototype, Symbol.iterator, {
        configurable: true,
        writable: true,
        value: originalArrayIterator,
      });
    }

    const context = recorded.find((event) =>
      event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
    ) as
      | { model?: { modelProvider?: string } }
      | undefined;
    assertEquals(calls(requests), ["GET /ai/models", "POST /ai/v1/messages"]);
    assertEquals(context?.model?.modelProvider, "acme");
  });

  it("records the transport the request is sent with, from a cold start", async () => {
    setCloudBootstrap();
    const bodies: Record<string, unknown>[] = [];
    const requests = installGateway(chatOnlyCatalog);
    const captureBodies = globalThis.fetch;
    installMockFetch(
      (async (input: URL | Request | string, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "POST") bodies.push(await request.clone().json());
        return captureBodies(request);
      }) as typeof fetch,
    );
    const recorded: AgentRunEvent[] = [];

    const model = resolveModel("veryfront-cloud/openai/gpt-5.9-chat") as ModelRuntime;
    assertEquals(readVeryfrontCloudModelFacts(model)?.transportPlan.transport, "responses");
    await runWithMandatoryRunEventSink(
      (event) => {
        recorded.push(event);
      },
      () => generateText({ model, messages: [{ role: "user", content: "Hi" }], seed: 7 }),
    );

    const context = recorded.find((event) =>
      event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
    ) as
      | { request?: { seed?: number } }
      | undefined;
    assertEquals(calls(requests), ["GET /ai/models", "POST /ai/v1/chat/completions"]);
    // Chat completions carries the seed; Responses would not. Record and request agree.
    assertEquals(bodies[0]?.seed, 7);
    assertEquals(context?.request?.seed, 7);
  });

  it("loads the catalog with the ambient credentials for synchronous reads", async () => {
    setCloudBootstrap();
    const requests = installGateway(chatOnlyCatalog);
    assertEquals(resolveVeryfrontCloudModelThinking("openai/gpt-5.9-chat"), undefined);

    assertEquals(await loadVeryfrontCloudModelCatalog(), true);
    await warmVeryfrontCloudCatalog();

    assertEquals(requests.map(({ url }) => url), ["https://api.veryfront.com/ai/models"]);
    assertEquals(resolveVeryfrontCloudModelThinking("openai/gpt-5.9-chat"), { enabled: true });
  });

  it("skips the ambient load without credentials", async () => {
    const requests = installGateway(() => Response.json(servedCatalogPayload()));

    assertEquals(await loadVeryfrontCloudModelCatalog(), false);
    await warmVeryfrontCloudCatalog();

    assertEquals(requests, []);
  });
});

describe("provider/veryfront-cloud revoked inference credentials", () => {
  afterEach(() => {
    __resetVeryfrontCloudCatalogForTests();
    restoreMockFetch();
    clearModelProviders();
    for (const key of CLOUD_ENV_KEYS) deleteEnv(key);
  });

  function revocable(): { assert: () => void; revoke: () => void } {
    let active = true;
    return {
      assert() {
        if (!active) throw new TypeError("credential revoked");
      },
      revoke() {
        active = false;
      },
    };
  }

  it("refuses to construct a model for an already revoked credential", () => {
    setCloudBootstrap();
    seedServedCatalogForTests();
    const credential = revocable();
    credential.revoke();

    assertThrows(
      () =>
        createVeryfrontCloudInferenceModel("openai/gpt-test", "run-scoped-inference-token", {
          assertInferenceCredentialActive: credential.assert,
        }),
      TypeError,
      "credential revoked",
    );
  });

  for (const catalog of ["uncached", "cached"] as const) {
    it(`sends nothing for a revoked credential with ${catalog === "cached" ? "a" : "an"} ${catalog} catalog`, async () => {
      setCloudBootstrap();
      if (catalog === "cached") seedServedCatalogForTests();
      const urls: string[] = [];
      installMockFetch(
        ((input: URL | Request | string) => {
          urls.push(String(input instanceof Request ? input.url : input));
          return Promise.resolve(new Response("{}", { status: 500 }));
        }) as typeof fetch,
      );
      const credential = revocable();
      const model = createVeryfrontCloudInferenceModel(
        "openai/gpt-test",
        "run-scoped-inference-token",
        { assertInferenceCredentialActive: credential.assert },
      );
      credential.revoke();

      await model.prepare?.();
      await assertRejects(
        async () => await model.doStream({ prompt: [] }),
        TypeError,
        "credential revoked",
      );
      await assertRejects(
        async () => await model.doGenerate({ prompt: [] }),
        TypeError,
        "credential revoked",
      );
      assertEquals(urls, []);
    });
  }

  it("checks the credential before a catalog load it starts", async () => {
    setCloudBootstrap();
    let checks = 0;
    let loads = 0;
    installMockFetch(
      ((input: URL | Request | string) => {
        if (String(input instanceof Request ? input.url : input).includes("/models")) loads++;
        return Promise.resolve(new Response("{}", { status: 500 }));
      }) as typeof fetch,
    );
    const model = createVeryfrontCloudInferenceModel(
      "openai/gpt-test",
      "run-scoped-inference-token",
      {
        assertInferenceCredentialActive() {
          checks++;
        },
      },
    );
    const afterConstruction = checks;

    await model.prepare?.();

    assertEquals(loads, 1);
    // One check before preparation starts the load, one inside the loader.
    assertEquals(checks - afterConstruction, 2);
  });
});
