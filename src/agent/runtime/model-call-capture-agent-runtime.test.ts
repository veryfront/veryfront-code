import {
  __resetVeryfrontCloudCatalogForTests,
  __setVeryfrontCloudCatalogForTests,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithToolResultSequence } from "#veryfront/runtime/tool-result-sequence.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ModelRuntime } from "#veryfront/provider";
import {
  ProviderOverloadedError,
  ProviderRateLimitError,
} from "#veryfront/provider/runtime-loader.ts";
import { getCurrentVeryfrontCloudModelCallCapture } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  registerVeryfrontCloudModelFacts,
  type VeryfrontCloudModelFacts,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import type {
  AgentRunEvent,
  AgentRunEventSink,
  AgentRunModelCallContextEvent,
} from "#veryfront/runtime/model-call-context.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import type { ChatUiMessage } from "../../chat/types.ts";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import { AgentRuntime, type AgentRuntimeInternalOptions } from "./index.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const localRunId = "33333333-3333-4333-8333-333333333333";

function isModelCallContextEvent(event: AgentRunEvent): event is AgentRunModelCallContextEvent {
  return event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
}

function registerVeryfrontCloudTestModel(model: ModelRuntime): ModelRuntime {
  const facts = {
    provider: "openai",
    surface: "openai",
    native: true,
    transportPlan: { transport: "chat-completions", pinned: true },
  } satisfies VeryfrontCloudModelFacts;
  registerVeryfrontCloudModelFacts(model, () => facts);
  return model;
}

async function consumeStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  for await (const _chunk of stream) {
    // Consume the response body so provider dispatch and finalization run.
  }
}

async function readStreamBody(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let body = "";
  for await (const chunk of stream) body += decoder.decode(chunk, { stream: true });
  return body;
}

function overloadedProviderError(): ProviderOverloadedError {
  return new ProviderOverloadedError({
    provider: "openai",
    status: 503,
    message: "OpenAI temporarily overloaded",
    retryable: true,
  });
}

function inStreamRateLimitError(retryAfterMs?: number): ProviderRateLimitError {
  return new ProviderRateLimitError({
    provider: "openai",
    status: 200,
    message: "Provider declared a response stream failure",
    retryable: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

function sseEvents(body: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      events.push(JSON.parse(line.slice("data: ".length)));
    } catch {
      // Ignore non-JSON frames such as the [DONE] terminator.
    }
  }
  return events;
}

function bindSyntheticRunEventSink(): AgentRunEventSink {
  const sink: AgentRunEventSink = (event) =>
    isModelCallContextEvent(event) && event.modelCallId
      ? { eventId: "9007199254740993", projectId, runId, modelCallId: event.modelCallId }
      : undefined;
  bindRuntimeObservationWriterCapability(
    sink,
    createRuntimeObservationWriterCapability({
      scope: { runId: localRunId, canonicalRunId: runId, projectId },
    }),
  );
  return sink;
}

async function streamSyntheticTurn(
  name: string,
  model: ModelRuntime,
  sink: AgentRunEventSink,
  internalOptions: AgentRuntimeInternalOptions = {},
): Promise<string> {
  const runtime = new AgentRuntime(name, {
    model: model.modelId,
    system: "Synthetic instructions",
    maxSteps: 1,
  }, {
    ...internalOptions,
    resolveModelRuntime: () => model,
  });
  const stream = await runWithMandatoryRunEventSink(
    sink,
    () =>
      runtime.stream([{
        id: "synthetic-message",
        role: "user",
        parts: [{ type: "text", text: "Synthetic input" }],
      }]),
  );
  return await readStreamBody(stream);
}

function erroringRuntimeStream(
  parts: readonly unknown[],
  error: unknown,
): ReadableStream<unknown> {
  let index = 0;
  return new ReadableStream<unknown>({
    pull(controller) {
      if (index < parts.length) {
        controller.enqueue(parts[index]);
        index += 1;
        return;
      }
      controller.error(error);
    },
  });
}

function providerStream<T>(chunks: readonly T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("agent runtime model-call capture", () => {
  it("assigns a producer position to provider-executed results forwarded by a runtime step", async () => {
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-test",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () =>
          Promise.resolve({
            stream: providerStream([
              {
                type: "tool-input-start",
                id: "search-1",
                toolName: "web_search",
                providerExecuted: true,
              },
              { type: "tool-input-delta", id: "search-1", delta: "{}" },
              {
                type: "tool-call",
                toolCallId: "search-1",
                toolName: "web_search",
                input: "{}",
                providerExecuted: true,
              },
              {
                type: "tool-result",
                toolCallId: "search-1",
                toolName: "web_search",
                result: { value: "found" },
                providerExecuted: true,
              },
              { type: "finish", finishReason: "stop", usage: {} },
            ]),
          }),
      } satisfies ModelRuntime,
    );
    const runtime = new AgentRuntime("provider-result-position", {
      model: "veryfront-cloud/openai/gpt-test",
      system: "Synthetic instructions",
      maxSteps: 1,
      providerTools: ["web_search"],
    }, { resolveModelRuntime: () => model });
    __setVeryfrontCloudCatalogForTests({
      models: [{
        id: "gpt-test",
        modelId: "openai/gpt-test",
        provider: "openai",
        surface: "openai",
        operations: ["chat-completions"],
        aliases: [],
        capabilities: {},
        supportedProviderTools: ["web_search"],
      }],
    });
    const sessionId = "11111111-1111-4111-8111-111111111111";
    let body: string;
    try {
      body = await runWithToolResultSequence(
        sessionId,
        async () =>
          readStreamBody(
            await runtime.stream([{
              id: "input",
              role: "user",
              parts: [{ type: "text", text: "Search" }],
            }]),
          ),
      );
    } finally {
      __resetVeryfrontCloudCatalogForTests();
    }
    const events = body.split("\n\n").filter((line) => line.startsWith("data: ")).map((line) =>
      JSON.parse(line.slice(6))
    );
    const result = events.find((event) => event.type === "tool-output-available");
    assertEquals(result?.privateToolResultSequence, { sessionId, ordinal: 1 });
  });
  it("preserves Veryfront Cloud facts through the streaming wrapper before dispatch", async () => {
    const order: string[] = [];
    let recordedModelCallId: string | undefined;
    let dispatchCapture: unknown;
    const sink: AgentRunEventSink = (event) => {
      order.push("event");
      if (!isModelCallContextEvent(event)) return;
      recordedModelCallId = event.modelCallId;
      if (!event.modelCallId) return;
      return {
        eventId: "9007199254740993",
        projectId,
        runId,
        modelCallId: event.modelCallId,
      };
    };
    const capability = createRuntimeObservationWriterCapability({
      scope: { runId: localRunId, canonicalRunId: runId, projectId },
    });
    bindRuntimeObservationWriterCapability(sink, capability);

    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-test",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          order.push("dispatch");
          dispatchCapture = getCurrentVeryfrontCloudModelCallCapture();
          return Promise.resolve({
            stream: providerStream([
              { type: "text-delta", delta: "ok" },
              { type: "finish", finishReason: "stop", usage: {} },
            ]),
          });
        },
      } satisfies ModelRuntime,
    );

    const runtime = new AgentRuntime("model-call-capture-stream", {
      model: "veryfront-cloud/openai/gpt-test",
      system: "Synthetic instructions",
      maxSteps: 1,
    }, {
      resolveModelRuntime: () => model,
    });

    const stream = await runWithMandatoryRunEventSink(
      sink,
      () =>
        runtime.stream([{
          id: "synthetic-message",
          role: "user",
          parts: [{ type: "text", text: "Synthetic input" }],
        }]),
    );
    await consumeStream(stream);

    assertEquals(order.slice(0, 2), ["event", "dispatch"]);
    assertEquals(typeof recordedModelCallId, "string");
    assertEquals(dispatchCapture, {
      eventId: "9007199254740993",
      projectId,
      runId,
      modelCallId: recordedModelCallId,
    });
  });

  for (const failure of ["overload", "missing-finish"] as const) {
    it(`retries ${failure} before visible output with fresh capture`, async () => {
      const modelCallIds: string[] = [];
      const dispatchCaptures: unknown[] = [];
      const sink: AgentRunEventSink = (event) => {
        if (!isModelCallContextEvent(event) || !event.modelCallId) return;
        modelCallIds.push(event.modelCallId);
        return {
          eventId: `${9007199254740993n + BigInt(modelCallIds.length - 1)}`,
          projectId,
          runId,
          modelCallId: event.modelCallId,
        };
      };
      const capability = createRuntimeObservationWriterCapability({
        scope: { runId: localRunId, canonicalRunId: runId, projectId },
      });
      bindRuntimeObservationWriterCapability(sink, capability);

      let attempts = 0;
      const model = registerVeryfrontCloudTestModel(
        {
          provider: "veryfront-cloud",
          modelId: "veryfront-cloud/openai/gpt-overload-retry",
          specificationVersion: "v3",
          runtimeCapabilities: { streamRequiresFinish: failure === "missing-finish" },
          doGenerate: () => Promise.reject(new Error("Unexpected generate")),
          doStream: () => {
            attempts += 1;
            dispatchCaptures.push(getCurrentVeryfrontCloudModelCallCapture());
            if (attempts === 1) {
              if (failure === "overload") throw overloadedProviderError();
              return Promise.resolve({ stream: providerStream([]) });
            }
            return Promise.resolve({
              stream: providerStream([
                { type: "text-delta", text: "ok" },
                { type: "finish", finishReason: "stop", totalUsage: {} },
              ]),
            });
          },
        } satisfies ModelRuntime,
      );

      const runtime = new AgentRuntime("model-call-capture-overload-retry", {
        model: "veryfront-cloud/openai/gpt-overload-retry",
        system: "Synthetic instructions",
        maxSteps: 1,
      }, {
        resolveModelRuntime: () => model,
      });

      const stream = await runWithMandatoryRunEventSink(
        sink,
        () =>
          runtime.stream([{
            id: "synthetic-message",
            role: "user",
            parts: [{ type: "text", text: "Synthetic input" }],
          }]),
      );
      const body = await readStreamBody(stream);

      assertEquals(attempts, 2);
      assertEquals(modelCallIds.length, 2);
      assertEquals(modelCallIds[0] === modelCallIds[1], false);
      assertEquals(dispatchCaptures, [
        { eventId: "9007199254740993", projectId, runId, modelCallId: modelCallIds[0] },
        { eventId: "9007199254740994", projectId, runId, modelCallId: modelCallIds[1] },
      ]);
      assertEquals(body.match(/\"type\":\"text-delta\"/g)?.length, 1);
      assertEquals(body.includes("ok"), true);
      assertEquals(body.includes("OVERLOADED_ERROR"), false);
    });
  }

  it("does not retry a retryable provider failure after text is visible", async () => {
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-overload-after-text",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          return Promise.resolve({
            stream: erroringRuntimeStream([
              { type: "text-delta", text: "partial" },
            ], overloadedProviderError()),
          });
        },
      } satisfies ModelRuntime,
    );
    const sink: AgentRunEventSink = (event) =>
      isModelCallContextEvent(event) && event.modelCallId
        ? { eventId: "9007199254740993", projectId, runId, modelCallId: event.modelCallId }
        : undefined;
    bindRuntimeObservationWriterCapability(
      sink,
      createRuntimeObservationWriterCapability({
        scope: { runId: localRunId, canonicalRunId: runId, projectId },
      }),
    );

    const runtime = new AgentRuntime("model-call-capture-overload-after-text", {
      model: "veryfront-cloud/openai/gpt-overload-after-text",
      system: "Synthetic instructions",
      maxSteps: 1,
    }, {
      resolveModelRuntime: () => model,
    });

    const stream = await runWithMandatoryRunEventSink(
      sink,
      () =>
        runtime.stream([{
          id: "synthetic-message",
          role: "user",
          parts: [{ type: "text", text: "Synthetic input" }],
        }]),
    );
    const body = await readStreamBody(stream);

    assertEquals(attempts, 1);
    assertEquals(body.match(/\"type\":\"text-delta\"/g)?.length, 1);
    assertEquals(body.includes("partial"), true);
    assertEquals(body.includes("OVERLOADED_ERROR"), true);
  });

  it("does not retry a retryable provider failure after a custom data event is visible", async () => {
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-overload-after-data",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          return Promise.resolve({
            stream: erroringRuntimeStream([
              { type: "data-progress", data: { stage: "started" } },
            ], overloadedProviderError()),
          });
        },
      } satisfies ModelRuntime,
    );
    const sink: AgentRunEventSink = (event) =>
      isModelCallContextEvent(event) && event.modelCallId
        ? { eventId: "9007199254740993", projectId, runId, modelCallId: event.modelCallId }
        : undefined;
    bindRuntimeObservationWriterCapability(
      sink,
      createRuntimeObservationWriterCapability({
        scope: { runId: localRunId, canonicalRunId: runId, projectId },
      }),
    );

    const runtime = new AgentRuntime("model-call-capture-overload-after-data", {
      model: "veryfront-cloud/openai/gpt-overload-after-data",
      system: "Synthetic instructions",
      maxSteps: 1,
    }, {
      resolveModelRuntime: () => model,
    });

    const stream = await runWithMandatoryRunEventSink(
      sink,
      () =>
        runtime.stream([{
          id: "synthetic-message",
          role: "user",
          parts: [{ type: "text", text: "Synthetic input" }],
        }]),
    );
    const body = await readStreamBody(stream);

    assertEquals(attempts, 1);
    assertEquals(body.match(/\"type\":\"data-progress\"/g)?.length, 1);
    assertEquals(body.includes("started"), true);
    assertEquals(body.includes("OVERLOADED_ERROR"), true);
  });

  it("tries a retryable provider stream failure once and keeps persistent overload terminal", async () => {
    const modelCallIds: string[] = [];
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-overload-persistent",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          throw overloadedProviderError();
        },
      } satisfies ModelRuntime,
    );
    const sink: AgentRunEventSink = (event) => {
      if (!isModelCallContextEvent(event) || !event.modelCallId) return;
      modelCallIds.push(event.modelCallId);
      return {
        eventId: `${9007199254740993n + BigInt(modelCallIds.length - 1)}`,
        projectId,
        runId,
        modelCallId: event.modelCallId,
      };
    };
    bindRuntimeObservationWriterCapability(
      sink,
      createRuntimeObservationWriterCapability({
        scope: { runId: localRunId, canonicalRunId: runId, projectId },
      }),
    );

    const runtime = new AgentRuntime("model-call-capture-overload-persistent", {
      model: "veryfront-cloud/openai/gpt-overload-persistent",
      system: "Synthetic instructions",
      maxSteps: 1,
    }, {
      resolveModelRuntime: () => model,
    });

    const stream = await runWithMandatoryRunEventSink(
      sink,
      () =>
        runtime.stream([{
          id: "synthetic-message",
          role: "user",
          parts: [{ type: "text", text: "Synthetic input" }],
        }]),
    );
    const body = await readStreamBody(stream);

    assertEquals(attempts, 2);
    assertEquals(modelCallIds.length, 2);
    assertEquals(body.includes('"type":"text-delta"'), false);
    assertEquals(body.includes("OVERLOADED_ERROR"), true);
  });

  it("does not retry a retryable provider stream failure after caller abort", async () => {
    const abort = new AbortController();
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-overload-aborted",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          abort.abort(new DOMException("cancelled", "AbortError"));
          throw overloadedProviderError();
        },
      } satisfies ModelRuntime,
    );
    const sink: AgentRunEventSink = (event) =>
      isModelCallContextEvent(event) && event.modelCallId
        ? { eventId: "9007199254740993", projectId, runId, modelCallId: event.modelCallId }
        : undefined;
    bindRuntimeObservationWriterCapability(
      sink,
      createRuntimeObservationWriterCapability({
        scope: { runId: localRunId, canonicalRunId: runId, projectId },
      }),
    );

    const runtime = new AgentRuntime("model-call-capture-overload-aborted", {
      model: "veryfront-cloud/openai/gpt-overload-aborted",
      system: "Synthetic instructions",
      maxSteps: 1,
    }, {
      resolveModelRuntime: () => model,
    });

    const stream = await runWithMandatoryRunEventSink(
      sink,
      () =>
        runtime.stream(
          [{
            id: "synthetic-message",
            role: "user",
            parts: [{ type: "text", text: "Synthetic input" }],
          }],
          undefined,
          undefined,
          undefined,
          undefined,
          abort.signal,
        ),
    );
    await readStreamBody(stream);

    assertEquals(attempts, 1);
  });

  for (const streamRequiresFinish of [false, true]) {
    it(`retries an in-stream rate limit after reasoning-only output (streamRequiresFinish=${streamRequiresFinish})`, async () => {
      let attempts = 0;
      const model = registerVeryfrontCloudTestModel(
        {
          provider: "veryfront-cloud",
          modelId: "veryfront-cloud/openai/gpt-rate-limit-after-reasoning",
          specificationVersion: "v3",
          runtimeCapabilities: { streamRequiresFinish },
          doGenerate: () => Promise.reject(new Error("Unexpected generate")),
          doStream: () => {
            attempts += 1;
            if (attempts === 1) {
              return Promise.resolve({
                stream: erroringRuntimeStream([
                  { type: "reasoning-start", id: "reasoning-1" },
                  { type: "reasoning-delta", id: "reasoning-1", delta: "Counting projects" },
                ], inStreamRateLimitError()),
              });
            }
            return Promise.resolve({
              stream: providerStream([
                { type: "reasoning-start", id: "reasoning-2" },
                { type: "reasoning-delta", id: "reasoning-2", delta: "Counting again" },
                { type: "reasoning-end", id: "reasoning-2" },
                { type: "text-delta", text: "You have 5 projects." },
                { type: "finish", finishReason: "stop", totalUsage: {} },
              ]),
            });
          },
        } satisfies ModelRuntime,
      );

      const body = await streamSyntheticTurn(
        "model-call-capture-rate-limit-after-reasoning",
        model,
        bindSyntheticRunEventSink(),
      );
      const events = sseEvents(body);
      const reasoningLifecycle = events
        .filter((event) => event.type === "reasoning-start" || event.type === "reasoning-end")
        .map((event) => `${event.type as string}:${event.id as string}`);

      assertEquals(attempts, 2);
      // The failed attempt's open reasoning block is closed before the replay opens its own.
      assertEquals(reasoningLifecycle, [
        "reasoning-start:reasoning-1",
        "reasoning-end:reasoning-1",
        "reasoning-start:reasoning-2:retry:1",
        "reasoning-end:reasoning-2:retry:1",
      ]);
      assertEquals(body.includes("You have 5 projects."), true);
      assertEquals(events.some((event) => event.type === "error"), false);
    });
  }

  for (const mode of ["legacy", "active"] as const) {
    it(`waits for the provider retry hint before replaying a rate-limited stream (${mode})`, async () => {
      const dispatchedAt: number[] = [];
      const model = registerVeryfrontCloudTestModel(
        {
          provider: "veryfront-cloud",
          modelId: "veryfront-cloud/openai/gpt-rate-limit-retry-after",
          specificationVersion: "v3",
          doGenerate: () => Promise.reject(new Error("Unexpected generate")),
          doStream: () => {
            dispatchedAt.push(performance.now());
            if (dispatchedAt.length === 1) {
              return Promise.resolve({
                stream: erroringRuntimeStream([], inStreamRateLimitError(80)),
              });
            }
            return Promise.resolve({
              stream: providerStream([
                { type: "text-delta", text: "ok" },
                { type: "finish", finishReason: "stop", totalUsage: {} },
              ]),
            });
          },
        } satisfies ModelRuntime,
      );

      const body = await streamSyntheticTurn(
        "model-call-capture-rate-limit-retry-after",
        model,
        bindSyntheticRunEventSink(),
        { streamLifecycleMode: mode },
      );

      assertEquals(dispatchedAt.length, 2);
      assertEquals(dispatchedAt[1]! - dispatchedAt[0]! >= 75, true);
      assertEquals(body.includes("ok"), true);
    });
  }

  for (const mode of ["legacy", "active"] as const) {
    it(`keeps the retry wait inside the outer stream watchdog (${mode})`, async () => {
      const dispatchedAt: number[] = [];
      const model = registerVeryfrontCloudTestModel(
        {
          provider: "veryfront-cloud",
          modelId: "veryfront-cloud/openai/gpt-rate-limit-short-watchdog",
          specificationVersion: "v3",
          doGenerate: () => Promise.reject(new Error("Unexpected generate")),
          doStream: () => {
            dispatchedAt.push(performance.now());
            return Promise.resolve({
              stream: dispatchedAt.length === 1
                ? erroringRuntimeStream([], inStreamRateLimitError(5_000))
                : providerStream([
                  { type: "text-delta", text: "ok" },
                  { type: "finish", finishReason: "stop", totalUsage: {} },
                ]),
            });
          },
        } satisfies ModelRuntime,
      );

      const body = await streamSyntheticTurn(
        "model-call-capture-rate-limit-short-watchdog",
        model,
        bindSyntheticRunEventSink(),
        { streamIdleTimeoutMs: 2_000, streamLifecycleMode: mode },
      );

      assertEquals(dispatchedAt.length, 2);
      // Without the watchdog bound the replay would wait the full 5 seconds.
      assertEquals(dispatchedAt[1]! - dispatchedAt[0]! < 2_000, true);
      assertEquals(body.includes("ok"), true);
    });
  }

  for (const mode of ["legacy", "active"] as const) {
    it(`keeps the replay's reasoning metadata when it reuses the failed block's id and text (${mode})`, async () => {
      let attempts = 0;
      const model = registerVeryfrontCloudTestModel(
        {
          provider: "veryfront-cloud",
          modelId: "veryfront-cloud/openai/gpt-rate-limit-same-reasoning",
          specificationVersion: "v3",
          doGenerate: () => Promise.reject(new Error("Unexpected generate")),
          doStream: () => {
            attempts += 1;
            const reasoning = [
              { type: "reasoning-start", id: "thinking-0" },
              { type: "reasoning-delta", id: "thinking-0", delta: "Counting projects" },
            ];
            return Promise.resolve({
              stream: attempts === 1
                ? erroringRuntimeStream(reasoning, inStreamRateLimitError())
                : providerStream([
                  ...reasoning,
                  {
                    type: "reasoning-end",
                    id: "thinking-0",
                    signature: "synthetic-signature",
                    redactedData: "synthetic-redacted-data",
                  },
                  { type: "text-delta", text: "You have 5 projects." },
                  { type: "finish", finishReason: "stop", totalUsage: {} },
                ]),
            });
          },
        } satisfies ModelRuntime,
      );

      const body = await streamSyntheticTurn(
        "model-call-capture-rate-limit-same-reasoning",
        model,
        bindSyntheticRunEventSink(),
        { streamLifecycleMode: mode },
      );
      let responseMessage: ChatUiMessage | undefined;
      for await (
        const _chunk of createChatUiMessageStreamFromDataStream({
          stream: new Blob([body]).stream(),
        }, {
          sendReasoning: true,
          onFinish: (finish) => {
            responseMessage = finish.responseMessage;
          },
        })
      ) {
        // Drain the stream so the response message is finalized.
      }

      assertEquals(attempts, 2);
      const reasoningParts = (responseMessage?.parts ?? []).filter((part) =>
        part.type === "reasoning"
      ) as Array<{ text?: string; signature?: string; redactedData?: string }>;
      assertEquals(
        reasoningParts.map(({ text, signature, redactedData }) => ({
          text,
          signature,
          redactedData,
        })),
        [
          { text: "Counting projects", signature: undefined, redactedData: undefined },
          {
            text: "Counting projects",
            signature: "synthetic-signature",
            redactedData: "synthetic-redacted-data",
          },
        ],
      );
    });
  }

  it("does not count late reasoning delimiters or empty deltas as watchdog progress", async () => {
    const watchdogMs = 1_600;
    let attempts = 0;
    let failedAt = 0;
    let replayedAt = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-rate-limit-late-delimiter",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          if (attempts > 1) {
            replayedAt = performance.now();
            return Promise.resolve({
              stream: providerStream([
                { type: "text-delta", text: "ok" },
                { type: "finish", finishReason: "stop", totalUsage: {} },
              ]),
            });
          }
          const lateParts = [
            { type: "reasoning-delta", id: "reasoning-1", delta: "" },
            { type: "reasoning-end", id: "reasoning-1" },
          ];
          let step = 0;
          return Promise.resolve({
            stream: new ReadableStream<unknown>({
              async pull(controller) {
                step += 1;
                if (step === 1) {
                  controller.enqueue({ type: "reasoning-start", id: "reasoning-1" });
                  controller.enqueue({
                    type: "reasoning-delta",
                    id: "reasoning-1",
                    delta: "Counting",
                  });
                  return;
                }
                if (step === 2) await new Promise((resolve) => setTimeout(resolve, watchdogMs));
                const part = lateParts[step - 2];
                if (part) {
                  controller.enqueue(part);
                  return;
                }
                failedAt = performance.now();
                controller.error(inStreamRateLimitError(5_000));
              },
            }),
          });
        },
      } satisfies ModelRuntime,
    );

    const body = await streamSyntheticTurn(
      "model-call-capture-rate-limit-late-delimiter",
      model,
      bindSyntheticRunEventSink(),
      { streamIdleTimeoutMs: watchdogMs, streamLifecycleMode: "active" },
    );

    assertEquals(attempts, 2);
    // The watchdog's budget is spent, so the replay opens at once. Counting the
    // late parts as progress would wait half the budget (800 ms) first.
    assertEquals(replayedAt - failedAt < 500, true);
    assertEquals(body.includes("ok"), true);
  });

  it("does not retry a rate limit after reasoning followed by visible text", async () => {
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-rate-limit-after-reasoning-text",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          return Promise.resolve({
            stream: erroringRuntimeStream([
              { type: "reasoning-start", id: "reasoning-1" },
              { type: "reasoning-delta", id: "reasoning-1", delta: "Thinking" },
              { type: "reasoning-end", id: "reasoning-1" },
              { type: "text-delta", text: "partial" },
            ], inStreamRateLimitError()),
          });
        },
      } satisfies ModelRuntime,
    );

    const body = await streamSyntheticTurn(
      "model-call-capture-rate-limit-after-reasoning-text",
      model,
      bindSyntheticRunEventSink(),
    );

    assertEquals(attempts, 1);
    assertEquals(body.includes("partial"), true);
    assertEquals(sseEvents(body).some((event) => event.type === "error"), true);
  });

  it("does not retry a rate limit after reasoning followed by a tool call", async () => {
    let attempts = 0;
    const model = registerVeryfrontCloudTestModel(
      {
        provider: "veryfront-cloud",
        modelId: "veryfront-cloud/openai/gpt-rate-limit-after-reasoning-tool",
        specificationVersion: "v3",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => {
          attempts += 1;
          return Promise.resolve({
            stream: erroringRuntimeStream([
              { type: "reasoning-start", id: "reasoning-1" },
              { type: "reasoning-delta", id: "reasoning-1", delta: "Searching" },
              { type: "reasoning-end", id: "reasoning-1" },
              { type: "tool-input-start", id: "call-1", toolName: "web_search" },
              { type: "tool-input-delta", id: "call-1", delta: "{}" },
            ], inStreamRateLimitError()),
          });
        },
      } satisfies ModelRuntime,
    );

    const body = await streamSyntheticTurn(
      "model-call-capture-rate-limit-after-reasoning-tool",
      model,
      bindSyntheticRunEventSink(),
    );

    assertEquals(attempts, 1);
    assertEquals(sseEvents(body).some((event) => event.type === "error"), true);
  });
});
