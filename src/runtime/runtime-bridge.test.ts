import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { normalizeConversationRunEvent } from "../agent/conversation/run-event-normalization.ts";
import { buildAnthropicMessagesRequest } from "../../extensions/ext-llm-anthropic/src/anthropic-request-builder.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertMatch,
  assertRejects,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { metricsManager } from "#veryfront/observability/metrics/index.ts";
import { type AgentRunEvent, runWithRunEventSink } from "../agent/index.ts";
import type { AgentRunEventSink, AgentRunModelCallContextEvent } from "./model-call-context.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/conversation/private-run-event.ts";
import { getCurrentVeryfrontCloudModelCallCapture } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  registerVeryfrontCloudModelFacts,
  type VeryfrontCloudModelFacts,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { resolveRuntimeExecutionErrorEvent } from "#veryfront/agent/runtime/chat-stream-handler.ts";
import {
  DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  ProviderOutputTruncatedError,
  ProviderQuotaError,
  ProviderRequestError,
  requestStream,
} from "#veryfront/provider/runtime-loader.ts";
import { runWithMandatoryRunEventSink } from "./run-event-sink-context.ts";
import { captureOperatorFailureCodes } from "#veryfront/observability/operator-failure-code.test-helpers.ts";
import { buildProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { generateText, streamText } from "./runtime-bridge.ts";
import { accumulateUsage } from "../agent/runtime/input-utils.ts";
import { sanitizeRuntimeUsage } from "../provider/runtime-usage.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "./runtime-observation-carrier.ts";
import {
  collectAsync,
  createGenerateModel,
  createStreamModel,
} from "./runtime-bridge.test-helpers.ts";

function isModelCallContextEvent(
  event: AgentRunEvent | undefined,
): event is AgentRunModelCallContextEvent {
  return event?.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
}

function assertModelCallContextEvent(
  event: AgentRunEvent | undefined,
): asserts event is AgentRunModelCallContextEvent {
  assertEquals(isModelCallContextEvent(event), true);
}

/**
 * A provider response body that delivers one chunk and then goes quiet.
 *
 * The first chunk matters: it puts the run past the header deadlines that
 * already existed, so only the body deadline can end it.
 */
function stalledAfterFirstChunkBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("Hel"));
    },
    pull() {
      return new Promise<void>(() => {});
    },
  });
}

/**
 * Minimal provider stream adapter: one text delta per body chunk.
 *
 * Stands in for a real provider extension's SSE decoding so the test exercises
 * the bytes-to-parts boundary a failing body actually crosses, without pulling
 * a whole wire format into a runtime-bridge test.
 */
function textDeltasFromProviderBody(body: ReadableStream<Uint8Array>): ReadableStream<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  return new ReadableStream<unknown>({
    async pull(controller) {
      const result = await reader.read();
      if (result.done) {
        controller.close();
        return;
      }
      controller.enqueue({ type: "text-delta", delta: decoder.decode(result.value) });
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function readableStreamFrom<T>(values: Iterable<T>): ReadableStream<T> {
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      controller.close();
    },
  });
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

function bindTestRuntimeObservationWriter(input: {
  sink: AgentRunEventSink;
  runId: string;
  canonicalRunId: string;
  projectId: string;
  assertActive?: () => void;
}) {
  const capability = createRuntimeObservationWriterCapability({
    scope: {
      runId: input.runId,
      canonicalRunId: input.canonicalRunId,
      projectId: input.projectId,
    },
    ...(input.assertActive ? { assertActive: input.assertActive } : {}),
  });
  bindRuntimeObservationWriterCapability(input.sink, capability);
  return capability;
}

describe("runtime-bridge", () => {
  it("recovers a typed provider truncation only for a capped pending input", async () => {
    const model = createStreamModel("anthropic", "model", () => {
      let started = false;
      return Promise.resolve({
        stream: new ReadableStream({
          pull(controller) {
            if (!started) {
              started = true;
              controller.enqueue({ type: "tool-input-start", id: "a", toolName: "write" });
              return;
            }
            controller.error(
              new ProviderOutputTruncatedError({
                provider: "anthropic",
                status: 200,
                retryable: false,
                message: "truncated",
              }),
            );
          },
        }),
      });
    });
    const options = { model, messages: [], tools: { write: { inputSchema: { jsonSchema: {} } } } };
    await assertRejects(() => collectAsync(streamText(options).fullStream));
    const parts = await collectAsync(
      streamText({ ...options, maxStepOutputTokens: 16384 }).fullStream,
    );
    assertEquals(parts.map((p) => (p as { type: string }).type), [
      "tool-input-start",
      "tool-result",
      "finish",
    ]);
    assertEquals(parts.at(-1), { type: "finish", finishReason: "tool-calls" });
  });

  it("copies request and result arrays without consulting their own iterators", async () => {
    let reads = 0;
    const messages = [{ role: "user" as const, content: "synthetic private request" }];
    const content = [{ type: "text" as const, text: "synthetic private result" }];
    for (const value of [messages, content]) {
      Object.defineProperty(value, Symbol.iterator, {
        get() {
          reads++;
          return Array.prototype[Symbol.iterator];
        },
      });
    }
    const model = createGenerateModel("test", "test/private-arrays", async () => ({
      content,
      finishReason: "stop",
      usage: {},
    }));
    const result = await generateText({ model, messages });
    assertEquals(result.text, "synthetic private result");
    assertEquals(reads, 0);
  });
  it("preserves structured system messages and cache metadata at model dispatch", async () => {
    let capturedPrompt: unknown;
    const model = createGenerateModel("test", "test/layered-system", async (options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: {},
      };
    });

    await generateText({
      model,
      system: [
        {
          role: "system",
          content: "Shared prompt",
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        },
        { role: "system", content: "Dynamic tail" },
      ],
      messages: [{ role: "user", content: "Hello" }],
    });

    assertEquals(capturedPrompt, [
      {
        role: "system",
        content: "Shared prompt",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
      { role: "system", content: "Dynamic tail" },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ]);
  });

  it("persists only replay-safe cache metadata from structured system messages", async () => {
    const sensitiveValue = "CUSTOMER_PROVIDER_SECRET_123";
    let capturedPrompt: unknown;
    let recorded: AgentRunEvent | undefined;
    const model = createGenerateModel("test", "test/sanitized-context", async (options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: {},
      };
    });
    const providerOptions = {
      anthropic: {
        cacheControl: { type: "ephemeral" },
        apiKey: sensitiveValue,
      },
      "veryfront-cloud": {
        cacheControl: { type: "ephemeral", ttl: "1h" },
        headers: { authorization: sensitiveValue },
      },
      openai: { apiKey: sensitiveValue },
      privatePayload: sensitiveValue,
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      async () =>
        await generateText({
          model,
          system: [{ role: "system", content: "Shared prompt", providerOptions }],
          messages: [{ role: "user", content: "Hello" }],
        }),
    );

    assertEquals(capturedPrompt, [
      { role: "system", content: "Shared prompt", providerOptions },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ]);
    assertEquals(recorded, {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      model: { id: "test/sanitized-context", modelProvider: "test" },
      messages: [
        {
          role: "system",
          content: "Shared prompt",
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral" } },
            "veryfront-cloud": {
              cacheControl: { type: "ephemeral", ttl: "1h" },
            },
          },
        },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    assertEquals(JSON.stringify(recorded).includes(sensitiveValue), false);
  });

  it("drops empty provider keys from persisted model call context", async () => {
    let recorded: AgentRunEvent | undefined;
    const model = createGenerateModel("test", "test/empty-provider-key", async () => ({
      content: [{ type: "text", text: "done" }],
      finishReason: "stop",
      usage: {},
    }));

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          system: [{
            role: "system",
            content: "Shared prompt",
            providerOptions: {
              "": { cacheControl: { type: "ephemeral" } },
              anthropic: { cacheControl: { type: "ephemeral" } },
            },
          }],
          messages: [{ role: "user", content: "Hello" }],
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.messages[0], {
      role: "system",
      content: "Shared prompt",
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral" } },
      },
    });
  });

  it("rejects accessor-backed system cache metadata without invoking it", async () => {
    let accessorCalls = 0;
    let dispatches = 0;
    const system = { role: "system" as const, content: "Shared prompt" };
    Object.defineProperty(system, "providerOptions", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return { anthropic: { cacheControl: { type: "ephemeral" } } };
      },
    });
    const model = createGenerateModel("test", "test/layered-system", async () => {
      dispatches += 1;
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: {},
      };
    });

    await assertRejects(
      async () =>
        await generateText({
          model,
          system,
          messages: [{ role: "user", content: "Hello" }],
        }),
      TypeError,
      "providerOptions must be an own enumerable data property",
    );

    assertEquals(accessorCalls, 0);
    assertEquals(dispatches, 0);
  });

  it("rejects accessor-backed system content without invoking it", async () => {
    let accessorCalls = 0;
    let dispatches = 0;
    const system = Object.defineProperty({ role: "system" }, "content", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return "must not run";
      },
    });
    const model = createGenerateModel("test", "test/system-content", async () => {
      dispatches += 1;
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: {},
      };
    });

    for (const systemValue of [system, [system]]) {
      await assertRejects(
        async () =>
          await generateText({
            model,
            system: systemValue,
            messages: [{ role: "user", content: "Hello" }],
          }),
        TypeError,
        "content must be an own enumerable data property",
      );
    }

    assertEquals(accessorCalls, 0);
    assertEquals(dispatches, 0);
  });

  it("skips non-cloneable model context without failing model dispatch", async () => {
    const sensitiveValue = "CUSTOMER_SECRET_123";
    for (
      const testCase of [
        {
          name: "message input",
          messages: [{
            role: "assistant" as const,
            content: [{
              type: "tool-call" as const,
              toolCallId: "call-1",
              toolName: "unsafe",
              input: { secret: Symbol(sensitiveValue) },
            }],
          }, { role: "user" as const, content: "Continue" }],
          tools: undefined,
        },
        {
          name: "tool schema",
          messages: [{ role: "user" as const, content: "Call the tool" }],
          tools: {
            unsafe: {
              inputSchema: {
                jsonSchema: { type: "object", validate: () => true },
              },
            },
          },
        },
      ]
    ) {
      let sinkCalls = 0;
      let dispatches = 0;
      const model = createGenerateModel("test", `test/${testCase.name}`, async () => {
        dispatches += 1;
        return {
          content: [{ type: "text", text: "dispatched" }],
          finishReason: "stop",
          usage: {},
        };
      });

      const recorder = metricsManager.getRecorder();
      const originalRecordError = recorder?.recordError;
      const failureClasses: string[] = [];
      if (recorder) {
        recorder.recordError = (attributes) => {
          if (
            attributes?.slug === "model-call-context-clone-failed" &&
            typeof attributes.failure_class === "string"
          ) {
            failureClasses.push(attributes.failure_class);
          }
        };
      }

      let result;
      try {
        result = await runWithRunEventSink(
          () => {
            sinkCalls += 1;
          },
          () =>
            generateText({
              model,
              messages: testCase.messages,
              tools: testCase.tools as never,
            }),
        );
      } finally {
        if (recorder && originalRecordError) recorder.recordError = originalRecordError;
      }
      assertEquals(result.text, "dispatched");
      assertEquals(sinkCalls, 0);
      assertEquals(dispatches, 1);
      assertEquals(
        failureClasses,
        ["DataCloneError"],
        "a genuinely non-cloneable payload is classified as DataCloneError",
      );
    }
  });

  it("emits one exact run event with normalized messages and resolved tools before direct generate", async () => {
    const order: string[] = [];
    let recorded: unknown;
    const model = createGenerateModel("test", "test/model-call-context", async (options) => {
      order.push("dispatch");
      const event = recorded as Record<string, unknown>;
      assertEquals(event.messages, options.prompt);
      assertEquals(event.tools, options.tools);
      assertEquals(recorded, {
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        model: { id: "test/model-call-context", modelProvider: "test" },
        request: { temperature: 0.7 },
        messages: options.prompt,
        tools: options.tools,
      });
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });

    await runWithRunEventSink(
      (event) => {
        order.push("persist");
        recorded = event;
      },
      () =>
        generateText({
          model,
          system: "System instructions",
          messages: [
            { role: "user", content: "Load the skill" },
            {
              role: "assistant",
              content: [{
                type: "tool-call",
                toolCallId: "skill-1",
                toolName: "load_skill",
                input: { id: "review" },
              }],
            },
            {
              role: "tool",
              content: [{
                type: "tool-result",
                toolCallId: "skill-1",
                toolName: "load_skill",
                output: { type: "json", value: { instructions: "Review carefully" } },
              }],
            },
            { role: "assistant", content: [{ type: "text", text: "removed prefill" }] },
          ],
          tools: {
            search: {
              description: "Search",
              inputSchema: { jsonSchema: Promise.resolve({ type: "object" }) },
              execute: () => "secret handler",
            },
            web_search: {
              type: "provider",
              id: "anthropic.web_search_20250305",
              args: { maxUses: 2 },
              inputSchema: () => ({ jsonSchema: { type: "object" } }),
            },
          },
          temperature: 0.7,
          headers: { authorization: "secret" },
        }),
    );

    assertEquals(order, ["persist", "dispatch"]);
    assertEquals(recorded, {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      model: { id: "test/model-call-context", modelProvider: "test" },
      request: { temperature: 0.7 },
      messages: [
        { role: "system", content: "System instructions" },
        { role: "user", content: [{ type: "text", text: "Load the skill" }] },
        {
          role: "assistant",
          content: [{
            type: "tool-call",
            toolCallId: "skill-1",
            toolName: "load_skill",
            input: { id: "review" },
          }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "skill-1",
            toolName: "load_skill",
            output: { type: "json", value: { instructions: "Review carefully" } },
          }],
        },
      ],
      tools: [
        {
          type: "function",
          name: "search",
          description: "Search",
          inputSchema: { type: "object" },
        },
        {
          type: "provider",
          name: "web_search",
          id: "anthropic.web_search_20250305",
          args: { maxUses: 2 },
        },
      ],
    });
  });

  it("redacts non-cache provider options from persisted model call context", async () => {
    let recorded: AgentRunEvent | undefined;
    const model = createGenerateModel("test", "test/model-call-provider-redaction", async () => ({
      content: [{ type: "text", text: "done" }],
      finishReason: "stop",
      usage: {},
    }));

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          system: [{
            role: "system",
            content: "Cached instructions",
            providerOptions: {
              anthropic: {
                cacheControl: { type: "ephemeral", ttl: "1h" },
                apiKey: "secret-anthropic-key",
              },
              "veryfront-cloud": {
                cacheControl: { type: "ephemeral" },
                headers: { authorization: "Bearer secret" },
              },
              openai: { store: false },
            },
          }],
          messages: [{ role: "user", content: "Hello" }],
        }),
    );

    assertEquals(recorded, {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      model: { id: "test/model-call-provider-redaction", modelProvider: "test" },
      messages: [
        {
          role: "system",
          content: "Cached instructions",
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
            "veryfront-cloud": { cacheControl: { type: "ephemeral" } },
          },
        },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
  });

  it("records exactly one ordered context for each evolving skill-backed dispatch", async () => {
    const contexts: unknown[] = [];
    const order: string[] = [];
    let providerDispatches = 0;
    const model = createGenerateModel("test", "test/evolving-skill-context", async () => {
      providerDispatches += 1;
      order.push(`dispatch:${providerDispatches}`);
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: {},
      };
    });
    const sink = (event: unknown) => {
      contexts.push(event);
      order.push(`persist:${contexts.length}`);
    };
    const tools = {
      load_skill: {
        description: "Load one available skill",
        inputSchema: { jsonSchema: { type: "object" } },
      },
    };
    const system = "Available skills:\n- repo-review: Review a repository carefully.";

    await runWithRunEventSink(sink, () =>
      generateText({
        model,
        system,
        messages: [{ role: "user", content: "Review this change." }],
        tools,
      }));
    await runWithRunEventSink(sink, () =>
      generateText({
        model,
        system,
        messages: [
          { role: "user", content: "Review this change." },
          {
            role: "assistant",
            content: [{
              type: "tool-call",
              toolCallId: "load-1",
              toolName: "load_skill",
              input: { id: "repo-review" },
            }],
          },
          {
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: "load-1",
              toolName: "load_skill",
              output: {
                type: "json",
                value: { instructions: "Inspect behavior, tests, and regressions." },
              },
            }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "REMOVE THIS TRAILING PREFILL" }],
          },
        ],
        tools,
      }));

    const resolvedTools = [{
      type: "function",
      name: "load_skill",
      description: "Load one available skill",
      inputSchema: { type: "object" },
    }];
    assertEquals(contexts, [
      {
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        model: { id: "test/evolving-skill-context", modelProvider: "test" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: [{ type: "text", text: "Review this change." }] },
        ],
        tools: resolvedTools,
      },
      {
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        model: { id: "test/evolving-skill-context", modelProvider: "test" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: [{ type: "text", text: "Review this change." }] },
          {
            role: "assistant",
            content: [{
              type: "tool-call",
              toolCallId: "load-1",
              toolName: "load_skill",
              input: { id: "repo-review" },
            }],
          },
          {
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: "load-1",
              toolName: "load_skill",
              output: {
                type: "json",
                value: { instructions: "Inspect behavior, tests, and regressions." },
              },
            }],
          },
        ],
        tools: resolvedTools,
      },
    ]);
    assertEquals(providerDispatches, 2);
    assertEquals(contexts.length, providerDispatches);
    assertEquals(order, ["persist:1", "dispatch:1", "persist:2", "dispatch:2"]);
    assertEquals(JSON.stringify(contexts).includes("REMOVE THIS TRAILING PREFILL"), false);
  });

  it("emits before stream-backed generate and direct stream dispatch", async () => {
    for (const mode of ["generate", "stream"] as const) {
      const order: string[] = [];
      const model = {
        ...createStreamModel("test", `test/${mode}-record`, async () => {
          order.push("dispatch");
          return {
            stream: readableStreamFrom([
              { type: "text-delta", delta: "ok" },
              { type: "finish", finishReason: "stop", usage: {} },
            ]),
          };
        }),
        ...(mode === "generate" ? { _generateViaStream: true as const } : {}),
      };
      const operation = () => {
        const options = {
          model,
          messages: [{ role: "user" as const, content: "Hello" }],
        };
        return mode === "generate"
          ? generateText(options)
          : collectAsync(streamText(options).fullStream);
      };

      await runWithRunEventSink(
        async () => {
          await Promise.resolve();
          order.push("persist");
        },
        operation,
      );
      assertEquals(order, ["persist", "dispatch"]);
    }
  });

  it("propagates sink failures without dispatching", async () => {
    for (const mode of ["generate", "stream"] as const) {
      let dispatches = 0;
      const model = createGenerateModel("test", "test/rejected-record", async () => {
        dispatches += 1;
        throw new Error("unexpected dispatch");
      });
      const error = new Error(`persist ${mode} failed`);
      const operation = async () => {
        if (mode === "generate") {
          await generateText({
            model,
            messages: [{ role: "user", content: "Hello" }],
          });
          return;
        }
        await collectAsync(
          streamText({
            model: createStreamModel("test", "test/rejected-stream-record", async () => {
              dispatches += 1;
              throw new Error("unexpected dispatch");
            }),
            messages: [{ role: "user", content: "Hello" }],
          }).fullStream,
        );
      };

      await assertRejects(
        () => runWithRunEventSink(() => Promise.reject(error), operation),
        Error,
        error.message,
      );
      assertEquals(dispatches, 0);
    }
  });

  it("preserves generation cancellation without recording a provider failure", async () => {
    for (const stream of [false, true]) {
      const controller = new AbortController();
      const cancellation = new DOMException("Generation cancelled", "AbortError");
      const events: AgentRunEvent[] = [];
      const cancel = async () => {
        controller.abort(cancellation);
        throw cancellation;
      };
      const model: ModelRuntime = stream
        ? {
          ...createStreamModel("test", "test/cancelled-stream-generation", cancel),
          _generateViaStream: true,
        }
        : createGenerateModel("test", "test/cancelled-generation", cancel);
      let rejection: unknown;
      try {
        await runWithMandatoryRunEventSink(
          (event) => {
            events.push(event);
          },
          () =>
            generateText({
              model,
              abortSignal: controller.signal,
              messages: [{ role: "user", content: "Hello" }],
            }),
        );
      } catch (error) {
        rejection = error;
      }
      assertEquals(rejection, cancellation);
      assertEquals(events.map((event) => event.type), ["AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"]);
    }
  });

  it("records a sanitized nonterminal generate failure after mandatory context persistence", async () => {
    const events: AgentRunEvent[] = [];
    const operator = captureOperatorFailureCodes();
    try {
      const privateDetail = "private upstream generate detail";
      const model = createGenerateModel("test", "test/sanitized-generate-failure", async () => {
        throw new Error(privateDetail);
      });

      await assertRejects(
        async () =>
          await runWithMandatoryRunEventSink(
            (event) => {
              events.push(event);
            },
            () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
          ),
        Error,
        privateDetail,
      );

      assertEquals(events.map((event) => event.type), [
        "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        "RUNTIME_EVENT_RECORDED",
      ]);
      assertEquals(events[1], {
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "agent_error",
        value: { message: "Provider stream failed" },
      });
      assertEquals(JSON.stringify(events).includes(privateDetail), false);
      assertEquals(operator.codes(), ["MODEL_CALL_FAILURE_UNCLASSIFIED"]);
      assertEquals(JSON.stringify(operator).includes(privateDetail), false);
    } finally {
      operator.restore();
    }
  });

  it("records the status and safe cause of a rejected model request for a workflow agent step", async () => {
    // A workflow `step(..., { agent })` child and a delegated child both record
    // this event in their run. A provider 400 must name its status and the
    // allowlisted protocol fields instead of "Provider stream failed".
    for (const mode of ["generate", "stream"] as const) {
      const events: AgentRunEvent[] = [];
      const rejection = await buildProviderError(
        "anthropic",
        new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              code: "invalid_value",
              param: "max_tokens",
              message: "Private provider wording <REDACTED>",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      );
      const fail = async (): Promise<never> => {
        throw rejection;
      };
      const messages = [{ role: "user" as const, content: "<PROMPT>" }];

      const rejected = await assertRejects(
        async () =>
          await runWithMandatoryRunEventSink(
            (event) => {
              events.push(event);
            },
            () =>
              mode === "generate"
                ? generateText({
                  model: createGenerateModel("test", "test/rejected-generate", fail),
                  messages,
                })
                : collectAsync(
                  streamText({
                    model: createStreamModel("test", "test/rejected-stream", fail),
                    messages,
                  }).fullStream,
                ),
          ),
        ProviderRequestError,
      );

      assertEquals((rejected as ProviderRequestError).status, 400, `${mode}: provider status`);
      const recorded = events.filter((event) => event.type === "RUNTIME_EVENT_RECORDED");
      assertEquals(recorded, [{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "agent_error",
        value: {
          message:
            "The model provider rejected the request with HTTP 400 (invalid_request_error, invalid_value, parameter max_tokens).",
          code: "PROVIDER_REQUEST_REJECTED",
        },
      }], `${mode}: the run records the status and the safe cause`);
      const serialized = JSON.stringify(recorded);
      assertEquals(
        serialized.includes("<REDACTED>"),
        false,
        `${mode}: provider wording stays private`,
      );
      assertEquals(serialized.includes("<PROMPT>"), false, `${mode}: the prompt stays private`);
    }
  });

  it("records a sanitized nonterminal stream dispatch failure after mandatory context persistence", async () => {
    const events: AgentRunEvent[] = [];
    const operator = captureOperatorFailureCodes();
    try {
      const privateDetail = "private upstream stream dispatch detail";
      const model = createStreamModel(
        "test",
        "test/sanitized-stream-dispatch-failure",
        async () => {
          throw new Error(privateDetail);
        },
      );

      await assertRejects(
        async () =>
          await runWithMandatoryRunEventSink(
            (event) => {
              events.push(event);
            },
            () =>
              collectAsync(
                streamText({ model, messages: [{ role: "user", content: "Hello" }] }).fullStream,
              ),
          ),
        Error,
        privateDetail,
      );

      assertEquals(events.map((event) => event.type), [
        "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        "RUNTIME_EVENT_RECORDED",
      ]);
      assertEquals(events[1], {
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "agent_error",
        value: { message: "Provider stream failed" },
      });
      assertEquals(JSON.stringify(events).includes(privateDetail), false);
      assertEquals(operator.codes(), ["MODEL_CALL_FAILURE_UNCLASSIFIED"]);
      assertEquals(JSON.stringify(operator).includes(privateDetail), false);
    } finally {
      operator.restore();
    }
  });

  it("preserves stream cancellation without recording a provider failure", async () => {
    const controller = new AbortController();
    const cancellation = new DOMException("Stream cancelled", "AbortError");
    const events: AgentRunEvent[] = [];
    const model = createStreamModel("test", "test/cancelled-stream", async () => {
      controller.abort(cancellation);
      throw cancellation;
    });

    let rejection: unknown;
    try {
      await runWithMandatoryRunEventSink(
        (event) => {
          events.push(event);
        },
        () =>
          collectAsync(
            streamText({
              model,
              abortSignal: controller.signal,
              messages: [{ role: "user", content: "Hello" }],
            }).fullStream,
          ),
      );
    } catch (error) {
      rejection = error;
    }

    assertEquals(rejection, cancellation);
    assertEquals(events.map((event) => event.type), ["AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"]);
  });

  it("awaits the mandatory sink before the public sink and provider dispatch", async () => {
    const order: string[] = [];
    const model = createGenerateModel("test", "test/composed-run-event-sinks", async () => {
      order.push("dispatch");
      return { content: [], finishReason: "stop", usage: {} };
    });

    await runWithMandatoryRunEventSink(
      async () => {
        await Promise.resolve();
        order.push("mandatory");
      },
      () =>
        runWithRunEventSink(
          async () => {
            await Promise.resolve();
            order.push("public");
          },
          () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
        ),
    );

    assertEquals(order, ["mandatory", "public", "dispatch"]);
  });

  it("installs exact Veryfront Cloud capture only after a matching mandatory receipt", async () => {
    const projectId = "11111111-1111-7111-8111-111111111111";
    const canonicalRunId = "22222222-2222-7222-8222-222222222222";
    let recordedEvent: AgentRunEvent | undefined;
    let dispatchCapture: unknown;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      recordedEvent = event;
      if (!event.modelCallId) throw new Error("expected model call id");
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId,
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatchCapture = getCurrentVeryfrontCloudModelCallCapture();
          return { content: [{ type: "text", text: "done" }], finishReason: "stop", usage: {} };
        },
      ),
    );

    await runWithMandatoryRunEventSink(
      sink,
      () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
    );

    assertModelCallContextEvent(recordedEvent);
    assertEquals(typeof recordedEvent.modelCallId, "string");
    assertEquals(dispatchCapture, {
      eventId: "9007199254740993",
      projectId,
      runId: canonicalRunId,
      modelCallId: recordedEvent.modelCallId,
    });
  });

  it("accepts nil and max UUIDs for exact capture scope receipts", async () => {
    const cases = [
      {
        name: "nil",
        projectId: "00000000-0000-0000-0000-000000000000",
        canonicalRunId: "00000000-0000-0000-0000-000000000000",
      },
      {
        name: "max",
        projectId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
        canonicalRunId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
      },
    ];

    for (const receiptCase of cases) {
      let recordedEvent: AgentRunEvent | undefined;
      let dispatchCapture: unknown;
      const sink: AgentRunEventSink = (event) => {
        assertModelCallContextEvent(event);
        recordedEvent = event;
        if (!event.modelCallId) throw new Error(`expected model call id for ${receiptCase.name}`);
        return {
          eventId: "9007199254740993",
          projectId: receiptCase.projectId,
          runId: receiptCase.canonicalRunId,
          modelCallId: event.modelCallId,
        };
      };
      bindTestRuntimeObservationWriter({
        sink,
        runId: "33333333-3333-4333-8333-333333333333",
        canonicalRunId: receiptCase.canonicalRunId,
        projectId: receiptCase.projectId,
      });
      const model = registerVeryfrontCloudTestModel(
        createGenerateModel(
          "veryfront-cloud",
          `veryfront-cloud/openai/gpt-test-${receiptCase.name}`,
          async () => {
            dispatchCapture = getCurrentVeryfrontCloudModelCallCapture();
            return {
              content: [{ type: "text", text: "done" }],
              finishReason: "stop",
              usage: {},
            };
          },
        ),
      );

      await runWithMandatoryRunEventSink(
        sink,
        () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
      );

      assertModelCallContextEvent(recordedEvent);
      assertEquals(dispatchCapture, {
        eventId: "9007199254740993",
        projectId: receiptCase.projectId,
        runId: receiptCase.canonicalRunId,
        modelCallId: recordedEvent.modelCallId,
      });
    }
  });

  it("uses captured UUID generation for mandatory Veryfront Cloud capture IDs", async () => {
    const cryptoPrototype = Object.getPrototypeOf(crypto) as Crypto;
    const originalRandomUUID = cryptoPrototype.randomUUID;
    let patchedRandomUUIDCalls = 0;
    cryptoPrototype.randomUUID = () => {
      patchedRandomUUIDCalls += 1;
      throw new Error("project randomUUID hook");
    };

    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let recordedEvent: AgentRunEvent | undefined;
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      recordedEvent = event;
      if (!event.modelCallId) throw new Error("expected model call id");
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId,
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [{ type: "text", text: "done" }], finishReason: "stop", usage: {} };
        },
      ),
    );

    try {
      await runWithMandatoryRunEventSink(
        sink,
        () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
      );
    } finally {
      cryptoPrototype.randomUUID = originalRandomUUID;
    }

    assertEquals(patchedRandomUUIDCalls, 0);
    assertModelCallContextEvent(recordedEvent);
    assertEquals(typeof recordedEvent.modelCallId, "string");
    assertEquals(dispatches, 1);
  });

  it("refuses Veryfront Cloud dispatch when the mandatory capture receipt mismatches", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId === undefined
          ? "33333333-3333-4333-8333-333333333333"
          : "44444444-4444-4444-8444-444444444444",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await assertRejects(
      async () =>
        await runWithMandatoryRunEventSink(
          sink,
          async () => await generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
        ),
      DurableRunEventPersistenceError,
      "Model call capture receipt is missing or invalid",
    );
    assertEquals(dispatches, 0);
  });

  it("refuses Veryfront Cloud dispatch when the mandatory capture receipt has an invalid UUID", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: "11111111-1111-9111-8111-111111111111",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await assertRejects(
      async () =>
        await runWithMandatoryRunEventSink(
          sink,
          async () => await generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
        ),
      DurableRunEventPersistenceError,
      "Model call capture receipt is missing or invalid",
    );
    assertEquals(dispatches, 0);
  });

  it("captures structured Veryfront Cloud response formats before provider dispatch", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const responseJsonSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const responseFormat = {
      type: "json_schema" as const,
      name: "result",
      schema: {
        jsonSchema: responseJsonSchema,
        validate: () => true,
      },
      strict: true,
    };
    const expectedResponseFormat: NonNullable<
      AgentRunModelCallContextEvent["request"]
    >["responseFormat"] = {
      type: "json_schema",
      name: "result",
      schema: {
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false,
      },
      strict: true,
    };
    let dispatches = 0;
    let recorded: AgentRunEvent | undefined;
    const sink: AgentRunEventSink = async (event) => {
      assertModelCallContextEvent(event);
      recorded = event;
      responseFormat.name = "mutated";
      responseJsonSchema.properties.answer.type = "number";
      responseFormat.strict = false;
      await Promise.resolve();
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel({
      provider: "veryfront-cloud",
      modelId: "veryfront-cloud/openai/gpt-test",
      specificationVersion: "v3",
      runtimeCapabilities: { structuredOutput: ["json_schema"] },
      async doGenerate(options) {
        dispatches += 1;
        assert(options !== null && typeof options === "object" && "responseFormat" in options);
        assertEquals(options.responseFormat, expectedResponseFormat);
        return {
          content: [{ type: "text", text: '{"answer":"ok"}' }],
          finishReason: "stop",
          usage: {},
        };
      },
      doStream: () => Promise.reject(new Error("unused doStream")),
    });

    await runWithMandatoryRunEventSink(
      sink,
      async () =>
        await generateText({
          model,
          messages: [{ role: "user", content: "Return JSON" }],
          responseFormat,
        }),
    );

    assertEquals(dispatches, 1);
    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request?.responseFormat, expectedResponseFormat);
  });

  it("persists every exact provider options bucket before dispatch", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      assertEquals(event.request?.providerOptions, {
        "veryfront-cloud": { extra: true },
        other: { nested: [null, 1] },
      });
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await runWithMandatoryRunEventSink(sink, async () =>
      await generateText({
        model,
        messages: [{ role: "user", content: "Hello" }],
        providerOptions: { "veryfront-cloud": { extra: true }, other: { nested: [null, 1] } },
      }));
    assertEquals(dispatches, 1);
  });

  it("captures supported system cache controls unchanged before provider dispatch", async () => {
    for (
      const cacheControl of [
        { type: "ephemeral" },
        { type: "ephemeral", ttl: "5m" },
        { type: "ephemeral", ttl: "1h" },
      ]
    ) {
      const projectId = "11111111-1111-4111-8111-111111111111";
      const canonicalRunId = "22222222-2222-4222-8222-222222222222";
      const providerOptions = { anthropic: { cacheControl } };
      let dispatches = 0;
      let recorded: AgentRunEvent | undefined;
      const sink: AgentRunEventSink = (event) => {
        assertModelCallContextEvent(event);
        recorded = event;
        return {
          eventId: "9007199254740993",
          projectId,
          runId: canonicalRunId,
          modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
        };
      };
      bindTestRuntimeObservationWriter({
        sink,
        runId: "33333333-3333-4333-8333-333333333333",
        canonicalRunId,
        projectId,
      });
      const model = registerVeryfrontCloudTestModel(createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/anthropic/claude-test",
        async (options) => {
          dispatches++;
          assertEquals(options.prompt[0], {
            role: "system",
            content: "Cached instructions",
            providerOptions,
          });
          assertModelCallContextEvent(recorded);
          assertEquals(recorded.messages[0], {
            role: "system",
            content: "Cached instructions",
            providerOptions,
          });
          return { content: [], finishReason: "stop", usage: {} };
        },
      ));
      await runWithMandatoryRunEventSink(sink, () =>
        generateText({
          model,
          system: [{ role: "system", content: "Cached instructions", providerOptions }],
          messages: [{ role: "user", content: "Hello" }],
        }));
      assertEquals(dispatches, 1);
    }
  });

  it("records a named tool choice in exact capture and dispatches it", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const toolChoice = { type: "tool", toolName: "lookup" };
    const recorded: unknown[] = [];
    const dispatched: unknown[] = [];
    let mutatingSink: (() => void) | undefined;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      recorded.push(event.request?.toolChoice);
      mutatingSink?.();
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel({
      provider: "veryfront-cloud",
      modelId: "veryfront-cloud/openai/gpt-test",
      specificationVersion: "v3",
      doGenerate: (options: ModelRuntimeCallOptions) => {
        dispatched.push(options.toolChoice);
        return Promise.resolve({ content: [], finishReason: "stop", usage: {} });
      },
      doStream: () => Promise.reject(new Error("unused doStream")),
    });
    const call = (choice: unknown) =>
      runWithMandatoryRunEventSink(sink, () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          tools: { lookup: { inputSchema: { jsonSchema: { type: "object" } } } },
          toolChoice: choice,
        }));

    await call(toolChoice);
    assertEquals(recorded, [toolChoice]);
    assertEquals(dispatched, [toolChoice]);

    // A caller that changes its choice while the capture persists does not
    // change the request already recorded or the one dispatched.
    const mutable = { type: "tool", toolName: "lookup" };
    mutatingSink = () => {
      mutable.toolName = "changed";
    };
    await call(mutable);
    mutatingSink = undefined;
    assertEquals(recorded, [toolChoice, toolChoice]);
    assertEquals(dispatched, [toolChoice, toolChoice]);

    await assertRejects(
      async () => await call("required"),
      DurableRunEventPersistenceError,
      "Exact model call capture does not support these provider controls: toolChoice",
    );
    assertEquals(dispatched.length, 2);
  });

  it("records and sends a no-tool choice under exact capture", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const recorded: unknown[] = [];
    const dispatched: unknown[] = [];
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      recorded.push(event.request?.toolChoice);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel({
      provider: "veryfront-cloud",
      modelId: "veryfront-cloud/openai/gpt-test",
      specificationVersion: "v3",
      doGenerate: (options: ModelRuntimeCallOptions) => {
        dispatched.push(Object.hasOwn(options, "toolChoice") ? options.toolChoice : "absent");
        return Promise.resolve({ content: [], finishReason: "stop", usage: {} });
      },
      doStream: (options: ModelRuntimeCallOptions) => {
        dispatched.push(Object.hasOwn(options, "toolChoice") ? options.toolChoice : "absent");
        return Promise.resolve({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "finish", finishReason: "stop", totalUsage: {} });
              controller.close();
            },
          }),
        });
      },
    });
    const callOptions = (toolChoice: unknown) => ({
      model,
      messages: [{ role: "user" as const, content: "Hello" }],
      tools: { lookup: { inputSchema: { jsonSchema: { type: "object" } } } },
      toolChoice,
    });
    const call = (toolChoice: unknown) =>
      runWithMandatoryRunEventSink(sink, () => generateText(callOptions(toolChoice)));

    await call("none");
    assertEquals(recorded, ["none"]);
    assertEquals(dispatched, ["none"]);

    await runWithMandatoryRunEventSink(
      sink,
      () => collectAsync(streamText(callOptions("none")).fullStream),
    );
    assertEquals(recorded, ["none", "none"]);
    assertEquals(dispatched, ["none", "none"]);

    // Capture records no other kind of tool choice.
    await assertRejects(
      async () => await call("required"),
      DurableRunEventPersistenceError,
      "Exact model call capture does not support these provider controls: toolChoice",
    );
    assertEquals(dispatched, ["none", "none"]);
  });

  it("sends a no-tool choice when the call is not captured", async () => {
    const dispatched: unknown[] = [];
    const model = {
      provider: "openai",
      modelId: "gpt-test",
      specificationVersion: "v3",
      doGenerate: (options: ModelRuntimeCallOptions) => {
        dispatched.push(options.toolChoice);
        return Promise.resolve({ content: [], finishReason: "stop", usage: {} });
      },
      doStream: () => Promise.reject(new Error("unused doStream")),
    } as unknown as Parameters<typeof generateText>[0]["model"];

    await generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      tools: { lookup: { inputSchema: { jsonSchema: { type: "object" } } } },
      toolChoice: "none",
    });

    assertEquals(dispatched, ["none"]);
  });

  it("refuses exact capture when system provider options are not represented", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await assertRejects(
      async () =>
        await runWithMandatoryRunEventSink(
          sink,
          async () =>
            await generateText({
              model,
              system: [{
                role: "system",
                content: "Shared prompt",
                providerOptions: { openai: { store: false } },
              }],
              messages: [{ role: "user", content: "Hello" }],
            }),
        ),
      DurableRunEventPersistenceError,
      "Exact model call capture does not support these provider controls: system.providerOptions",
    );
    assertEquals(dispatches, 0);
  });

  it("refuses exact capture when system provider options mix recorded and omitted controls", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await assertRejects(
      async () =>
        await runWithMandatoryRunEventSink(
          sink,
          async () =>
            await generateText({
              model,
              system: [{
                role: "system",
                content: "Shared prompt",
                providerOptions: {
                  anthropic: { cacheControl: { type: "ephemeral" } },
                  openai: { store: false },
                },
              }],
              messages: [{ role: "user", content: "Hello" }],
            }),
        ),
      DurableRunEventPersistenceError,
      "Exact model call capture does not support these provider controls: system.providerOptions",
    );
    assertEquals(dispatches, 0);
  });

  it("captures assistant provider replay metadata before a continuation dispatch", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let sinkCalls = 0;
    let capturedMessages: unknown;
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      sinkCalls += 1;
      capturedMessages = event.messages;
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/google/gemini-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    let publicMessages: unknown;
    await runWithRunEventSink((event) => {
      assertModelCallContextEvent(event);
      publicMessages = event.messages;
    }, () =>
      runWithMandatoryRunEventSink(
        sink,
        async () =>
          await generateText({
            model,
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: "Prior answer" }],
              providerMetadata: {
                google: { rawAssistantParts: [{ thoughtSignature: "test-signature" }] },
              },
            }, { role: "user", content: "Continue" }],
          }),
      ));
    assertEquals(publicMessages, [
      { role: "assistant", content: [{ type: "text", text: "Prior answer" }] },
      { role: "user", content: [{ type: "text", text: "Continue" }] },
    ]);
    assertEquals(sinkCalls, 1);
    assertEquals(dispatches, 1);
    assertEquals((capturedMessages as Array<{ providerMetadata?: unknown }>)[0]?.providerMetadata, {
      google: { rawAssistantParts: [{ thoughtSignature: "test-signature" }] },
    });
  });

  it("retains Anthropic tool continuation metadata for exact streamed capture", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const providerMetadata = {
      anthropic: {
        rawAssistantMessages: [[
          { type: "text", text: "Invoke child" },
          {
            type: "tool_use",
            id: "child-call",
            name: "invoke_agent",
            input: { enabled: false, count: 0, value: null },
          },
        ]],
      },
    };
    const contexts: AgentRunModelCallContextEvent[] = [];
    const order: string[] = [];
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      const normalized = normalizeConversationRunEvent(event);
      assertEquals(normalized, [event]);
      contexts.push(event);
      order.push("persist");
      return { eventId: "1", projectId, runId: canonicalRunId, modelCallId: event.modelCallId! };
    };
    bindTestRuntimeObservationWriter({ sink, runId: canonicalRunId, canonicalRunId, projectId });
    let dispatchedPrompt: unknown;
    const model = registerVeryfrontCloudTestModel(createStreamModel(
      "veryfront-cloud",
      "veryfront-cloud/anthropic/claude-haiku-4-5",
      async (options) => {
        order.push("dispatch");
        dispatchedPrompt = options.prompt;
        return {
          stream: readableStreamFrom([
            { type: "text-delta", delta: "Child completed" },
            { type: "finish", finishReason: "stop", usage: {} },
          ]),
        };
      },
    ));
    await runWithMandatoryRunEventSink(sink, () =>
      collectAsync(
        streamText({
          model,
          messages: [
            {
              role: "assistant",
              content: [{
                type: "tool-call",
                toolCallId: "child-call",
                toolName: "invoke_agent",
                input: { enabled: false, count: 0, value: null },
              }],
              providerMetadata,
            },
            {
              role: "tool",
              content: [{
                type: "tool-result",
                toolCallId: "child-call",
                toolName: "invoke_agent",
                output: {
                  type: "json",
                  value: { ok: true, enabled: false, count: 0, value: null },
                },
              }],
            },
          ],
        }).fullStream,
      ));
    assertEquals(order, ["persist", "dispatch"]);
    assertEquals(contexts[0]!.messages, dispatchedPrompt);
    assertEquals(
      (contexts[0]!.messages[0] as { providerMetadata?: unknown }).providerMetadata,
      providerMetadata,
    );
    const replay = buildAnthropicMessagesRequest(
      "claude-haiku-4-5",
      "anthropic",
      { prompt: contexts[0]!.messages, maxOutputTokens: 64 },
      false,
      {
        push() {},
        drain() {
          return [];
        },
      },
    );
    assertEquals(replay.messages[0], {
      role: "assistant",
      content: providerMetadata.anthropic.rawAssistantMessages[0]!,
    });
    providerMetadata.anthropic.rawAssistantMessages[0]![0]!.text = "Mutated";
    assertEquals(JSON.stringify(contexts[0]).includes("Mutated"), false);
  });

  it("rejects unsafe assistant replay metadata before capture or dispatch", async () => {
    let sinkCalls = 0;
    let dispatches = 0;
    const sink: AgentRunEventSink = () => {
      sinkCalls += 1;
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "11111111-1111-4111-8111-111111111111",
      canonicalRunId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel("veryfront-cloud", "veryfront-cloud/anthropic/claude-test", async () => {
        dispatches += 1;
        return { content: [], finishReason: "stop", usage: {} };
      }),
    );
    for (
      const providerMetadata of [
        { anthropic: { value: NaN } },
        {
          anthropic: { value: () => "unsafe" },
        },
        { anthropic: { value: 1n } },
        null,
        [],
        "invalid",
        0,
      ]
    ) {
      await assertRejects(
        async () =>
          await runWithMandatoryRunEventSink(sink, () =>
            generateText({
              model,
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Prior" }],
                  providerMetadata: providerMetadata as unknown as Record<string, unknown>,
                },
                { role: "user", content: "Continue" },
              ],
            })),
        TypeError,
      );
    }
    assertEquals(sinkCalls, 0);
    assertEquals(dispatches, 0);
  });

  it("keeps legacy assistant provider metadata default-off outside exact capture", async () => {
    let recordedEvent: AgentRunEvent | undefined;
    let dispatches = 0;
    let dispatchedPrompt: unknown;
    const providerMetadata = {
      anthropic: {
        rawAssistantMessages: [[{
          type: "thinking",
          thinking: "private chain",
          signature: "test-signature",
        }]],
      },
    };
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/anthropic/claude-test",
        async (options) => {
          dispatches += 1;
          dispatchedPrompt = options.prompt;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await runWithRunEventSink(
      (event) => {
        recordedEvent = event;
      },
      () =>
        generateText({
          model,
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: "Prior answer" }],
            providerMetadata,
          }, { role: "user", content: "Continue" }],
        }),
    );

    assertEquals(dispatches, 1);
    assertModelCallContextEvent(recordedEvent);
    assertEquals(recordedEvent.modelCallId, undefined);
    const firstRecordedMessage = recordedEvent.messages[0];
    assert(firstRecordedMessage !== undefined);
    assertEquals(
      "providerMetadata" in firstRecordedMessage
        ? firstRecordedMessage.providerMetadata
        : undefined,
      undefined,
    );
    assertEquals(
      (dispatchedPrompt as Array<{ providerMetadata?: unknown }>)[0]?.providerMetadata,
      providerMetadata,
    );
  });

  it("revalidates exact capture authority before provider dispatch", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    const capability = bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const model = registerVeryfrontCloudTestModel(
      createGenerateModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async () => {
          dispatches += 1;
          return { content: [], finishReason: "stop", usage: {} };
        },
      ),
    );

    await assertRejects(
      async () =>
        await runWithMandatoryRunEventSink(
          sink,
          async () => {
            const result = generateText({ model, messages: [{ role: "user", content: "Hello" }] });
            revokeRuntimeObservationWriterCapability(capability);
            await result;
          },
        ),
      Error,
      "Runtime observation writer capability is no longer active",
    );
    assertEquals(dispatches, 0);
  });

  it("fails closed when the mandatory context cannot be cloned", async () => {
    const sensitiveFailureClass = "CUSTOMER_SECRET_FAILURE_CLASS";
    const cloneError = new Error("clone failed");
    cloneError.name = sensitiveFailureClass;
    let cloneReads = 0;
    const statefulInput = {};
    Object.defineProperty(statefulInput, "value", {
      enumerable: true,
      get() {
        cloneReads += 1;
        if (cloneReads === 1) throw cloneError;
        return "safe";
      },
    });

    const recorder = metricsManager.getRecorder();
    const originalRecordError = recorder?.recordError;
    const failureClasses: string[] = [];
    if (recorder) {
      recorder.recordError = (attributes) => {
        if (
          attributes?.slug === "model-call-context-clone-failed" &&
          typeof attributes.failure_class === "string"
        ) {
          failureClasses.push(attributes.failure_class);
        }
      };
    }

    let mandatoryCalls = 0;
    let publicEvent: AgentRunEvent | undefined;
    let dispatches = 0;
    const model = createGenerateModel("test", "test/partial-clone", async () => {
      dispatches += 1;
      return { content: [], finishReason: "stop", usage: {} };
    });

    try {
      const error = await assertRejects(
        async () =>
          await runWithMandatoryRunEventSink(
            () => {
              mandatoryCalls += 1;
            },
            () =>
              runWithRunEventSink(
                (event) => {
                  publicEvent = event;
                },
                () =>
                  generateText({
                    model,
                    messages: [{
                      role: "assistant",
                      content: [{
                        type: "tool-call",
                        toolCallId: "call-1",
                        toolName: "stateful",
                        input: statefulInput,
                      }],
                    }, { role: "user", content: "Continue" }],
                  }),
              ),
          ),
        DurableRunEventPersistenceError,
        "Mandatory model call context event is not cloneable",
      );
      assertInstanceOf(error, DurableRunEventPersistenceError);
      assertInstanceOf(error.cause, TypeError);
      assertEquals(cloneReads, 0);
    } finally {
      if (recorder && originalRecordError) recorder.recordError = originalRecordError;
    }

    assertEquals(mandatoryCalls, 0);
    assertEquals(publicEvent, undefined);
    assertEquals(dispatches, 0);
    assertEquals(failureClasses, ["unknown"]);
  });

  it("persists canonical cloud providers and explicitly projected reasoning", async () => {
    for (
      const [modelId, modelProvider] of [
        ["veryfront-cloud/anthropic/claude-sonnet-4-6", "anthropic"],
        ["veryfront-cloud/openai/gpt-5.4", "openai"],
        ["veryfront-cloud/google/gemini-3.5-flash", "google"],
        ["veryfront-cloud/mistral/mistral-small-2503", "mistral"],
      ] as const
    ) {
      let recorded: AgentRunEvent | undefined;
      const bareModelId = modelId.split("/").at(-1)!;
      const model = {
        ...createGenerateModel("veryfront-cloud", bareModelId, async () => ({
          content: [],
          finishReason: "stop",
          usage: {},
        })),
        modelProvider,
      };
      await runWithRunEventSink(
        (event) => {
          recorded = event;
        },
        () =>
          generateText({
            model,
            messages: [{ role: "user", content: "Hello" }],
            reasoning: {
              enabled: true,
              effort: "high",
              budgetTokens: 2048,
              ignored: "private-runtime-detail",
            } as never,
          }),
      );
      assertModelCallContextEvent(recorded);
      assertEquals(recorded.model, { id: bareModelId, modelProvider });
      assertEquals(
        recorded.request?.reasoning,
        // Cloud Mistral uses the same OpenAI-compatible effort-only builder.
        modelProvider === "openai" || modelProvider === "mistral"
          ? { enabled: true, effort: "high" }
          : { enabled: true, effort: "high", budgetTokens: 2048 },
      );
    }
  });

  it("persists default OpenAI transport reasoning for direct reasoning models", async () => {
    for (const modelId of ["o1", "o3-mini", "o4-mini", "gpt-5.4-nano"]) {
      let recorded: AgentRunEvent | undefined;
      const model = createGenerateModel("openai", modelId, async (options) => {
        assertEquals(options.reasoning, undefined);
        return { content: [], finishReason: "stop", usage: {} };
      });

      await runWithRunEventSink(
        (event) => {
          recorded = event;
        },
        () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
      );

      assertModelCallContextEvent(recorded);
      assertEquals(recorded.request?.reasoning, { enabled: true, effort: "medium" });
    }
  });

  it("uses canonical OpenAI modelProvider when the runtime has a distinct display label", async () => {
    let recorded: AgentRunEvent | undefined;
    const model = {
      ...createGenerateModel("prod-openai", "gpt-5.4-nano", async () => ({
        content: [],
        finishReason: "stop",
        usage: {},
      })),
      modelProvider: "openai",
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.model, { id: "gpt-5.4-nano", modelProvider: "openai" });
    assertEquals(recorded.request?.reasoning, { enabled: true, effort: "medium" });
  });

  it("omits reasoning when no canonical fields can be projected", async () => {
    let recorded: AgentRunEvent | undefined;
    const model = createGenerateModel("test", "test/empty-reasoning", async () => ({
      content: [],
      finishReason: "stop",
      usage: {},
    }));

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          reasoning: { ignored: "provider-private" } as never,
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request, undefined);
  });

  it("keeps neutral controls stable while mandatory event persistence awaits", async () => {
    const stopSequences = ["original"];
    const reasoning = { enabled: true, budgetTokens: 2048 };
    let recorded: AgentRunEvent | undefined;
    let dispatchedStops: ModelRuntimeCallOptions["stopSequences"];
    let dispatchedBudget: number | undefined;
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
      async doGenerate(options) {
        dispatchedStops = options.stopSequences;
        dispatchedBudget = options.reasoning?.budgetTokens;
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };

    await runWithMandatoryRunEventSink(async (event) => {
      recorded = event;
      stopSequences[0] = "mutated";
      reasoning.budgetTokens = 4096;
      await Promise.resolve();
    }, () =>
      generateText({
        model,
        messages: [{ role: "user", content: "Synthetic request" }],
        stopSequences,
        reasoning,
        maxOutputTokens: 8192,
      }));

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request?.stopSequences, ["original"]);
    assertEquals(recorded.request?.reasoning, { enabled: true, budgetTokens: 2048 });
    assertEquals(dispatchedStops, ["original"]);
    assertEquals(dispatchedBudget, 2048);
  });

  it("uses one OpenAI provider-options snapshot for capture and dispatch", async () => {
    let bucketReads = 0;
    let reasoningReads = 0;
    let recorded: AgentRunEvent | undefined;
    let dispatchedMaxTokens: unknown;
    let dispatchedReasoningEffort: unknown;
    const reasoning = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key !== "effort") return undefined;
        reasoningReads += 1;
        return {
          configurable: true,
          enumerable: true,
          value: reasoningReads === 1 ? "low" : "high",
          writable: true,
        };
      },
      ownKeys() {
        return ["effort"];
      },
    });
    const providerOptions = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key !== "openai") return undefined;
        bucketReads += 1;
        return {
          configurable: true,
          enumerable: true,
          value: {
            max_output_tokens: bucketReads === 1 ? 111 : 777,
            reasoning,
          },
          writable: true,
        };
      },
      ownKeys() {
        return ["openai"];
      },
    });
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "openai",
      modelId: "gpt-5.4-mini",
      openAITransport: "responses",
      async doGenerate(options) {
        const bucket = Object.getOwnPropertyDescriptor(options.providerOptions, "openai")?.value;
        dispatchedMaxTokens = bucket?.max_output_tokens;
        dispatchedReasoningEffort = Object.getOwnPropertyDescriptor(
          bucket?.reasoning,
          "effort",
        )?.value;
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          providerOptions,
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request?.maxOutputTokens, 111);
    assertEquals(recorded.request?.reasoning, { enabled: true, effort: "low" });
    assertEquals(dispatchedMaxTokens, 111);
    assertEquals(dispatchedReasoningEffort, "low");
    assertEquals(bucketReads, 1);
    assertEquals(reasoningReads, 1);
  });

  it("shares a Google bucket snapshot between the owned event and dispatch", async () => {
    let reads = 0;
    let recorded: AgentRunEvent | undefined;
    let dispatchedMaxTokens: unknown;
    const providerOptions = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key !== "google") return undefined;
        reads += 1;
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: { generationConfig: { maxOutputTokens: reads === 1 ? 111 : 777 } },
        };
      },
    });
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "google",
      modelId: "gemini-synthetic",
      async doGenerate(options) {
        const bucket = Object.getOwnPropertyDescriptor(options.providerOptions, "google")?.value;
        dispatchedMaxTokens = bucket?.generationConfig?.maxOutputTokens;
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };
    await runWithRunEventSink((event) => {
      recorded = event;
    }, () =>
      generateText({
        model,
        messages: [{ role: "user", content: "Hello" }],
        providerOptions,
      }));
    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request?.maxOutputTokens, 111);
    assertEquals(dispatchedMaxTokens, 111);
    assertEquals(reads, 1);
  });

  it("does not reuse OpenAI providerOptions when boundary snapshot finds no bucket", async () => {
    let bucketReads = 0;
    let recorded: AgentRunEvent | undefined;
    let dispatchedProviderOptions: unknown;
    const providerOptions = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key !== "openai") return undefined;
        bucketReads += 1;
        if (bucketReads === 1) return undefined;
        return {
          configurable: true,
          enumerable: true,
          value: { max_output_tokens: 777 },
          writable: true,
        };
      },
      ownKeys() {
        return ["openai"];
      },
    });
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "openai",
      modelId: "gpt-5.4-mini",
      openAITransport: "responses",
      async doGenerate(options) {
        dispatchedProviderOptions = options.providerOptions;
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          providerOptions,
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request?.maxOutputTokens, undefined);
    assertEquals(dispatchedProviderOptions, {});
    assertEquals(bucketReads, 1);
  });

  it("persists adaptive Anthropic thinking as canonical reasoning without raw provider options", async () => {
    let recorded: AgentRunEvent | undefined;
    const providerOptions = {
      anthropic: {
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "high" },
      },
    };
    const model: ModelRuntime = {
      provider: "veryfront-cloud",
      modelId: "anthropic/claude-opus-4-8",
      modelProvider: "anthropic",
      async doGenerate(options) {
        const dispatched = options as {
          providerOptions?: Record<string, unknown>;
          reasoning?: unknown;
        };
        assertEquals(dispatched.providerOptions, providerOptions);
        assertEquals(dispatched.reasoning, undefined);
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          providerOptions,
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request, {
      maxOutputTokens: 128_000,
      reasoning: { enabled: true, effort: "high" },
    });
    assertEquals("providerOptions" in (recorded.request ?? {}), false);
  });

  it("persists enabled Anthropic thinking with its canonical token budget", async () => {
    let recorded: AgentRunEvent | undefined;
    const model: ModelRuntime = {
      provider: "veryfront-cloud",
      modelId: "anthropic/claude-sonnet-4-6",
      modelProvider: "anthropic",
      async doGenerate() {
        return { content: [], finishReason: "stop", usage: {} };
      },
      async doStream() {
        throw new Error("unexpected stream dispatch");
      },
    };

    await runWithRunEventSink(
      (event) => {
        recorded = event;
      },
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Hello" }],
          providerOptions: { anthropic: { thinking: { type: "enabled", budget_tokens: 2048 } } },
        }),
    );

    assertModelCallContextEvent(recorded);
    assertEquals(recorded.request, {
      maxOutputTokens: 64_000,
      reasoning: { enabled: true, budgetTokens: 2048 },
    });
  });

  it("persists raw enabled Anthropic thinking when neutral reasoning has no effect", async () => {
    for (const reasoning of [{}, { enabled: false }] as const) {
      let recorded: AgentRunEvent | undefined;
      const providerOptions = {
        anthropic: { thinking: { type: "enabled", budget_tokens: 2048 } },
      };
      const model: ModelRuntime = {
        provider: "veryfront-cloud",
        modelId: "anthropic/claude-sonnet-4-6",
        modelProvider: "anthropic",
        async doGenerate(options) {
          const dispatched = options as {
            reasoning?: unknown;
            providerOptions?: Record<string, unknown>;
          };
          assertEquals(dispatched.reasoning, reasoning);
          assertEquals(dispatched.providerOptions, providerOptions);
          return { content: [], finishReason: "stop", usage: {} };
        },
        async doStream() {
          throw new Error("unexpected stream dispatch");
        },
      };

      await runWithRunEventSink(
        (event) => {
          recorded = event;
        },
        () =>
          generateText({
            model,
            messages: [{ role: "user", content: "Hello" }],
            providerOptions,
            reasoning,
          }),
      );

      assertModelCallContextEvent(recorded);
      assertEquals(recorded.request, {
        maxOutputTokens: 64_000,
        reasoning: { enabled: true, budgetTokens: 2048 },
      });
    }
  });

  it("calls a sink shared by both lanes only once", async () => {
    let calls = 0;
    const sink = () => {
      calls += 1;
    };
    const model = createGenerateModel("test", "test/deduplicated-run-event-sink", async () => ({
      content: [],
      finishReason: "stop",
      usage: {},
    }));

    await runWithMandatoryRunEventSink(
      sink,
      () =>
        runWithRunEventSink(
          sink,
          () => generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
        ),
    );

    assertEquals(calls, 1);
  });

  it("fails closed in either sink lane", async () => {
    for (const failingLane of ["mandatory", "public"] as const) {
      let dispatches = 0;
      let publicCalls = 0;
      const error = new Error(`${failingLane} sink failed`);
      const model = createGenerateModel("test", `test/${failingLane}-sink-failure`, async () => {
        dispatches += 1;
        return { content: [], finishReason: "stop", usage: {} };
      });

      await assertRejects(
        () =>
          runWithMandatoryRunEventSink(
            failingLane === "mandatory" ? () => Promise.reject(error) : () => {},
            () =>
              runWithRunEventSink(
                () => {
                  publicCalls += 1;
                  return failingLane === "public" ? Promise.reject(error) : undefined;
                },
                async () =>
                  await generateText({ model, messages: [{ role: "user", content: "Hello" }] }),
              ),
          ),
        Error,
        error.message,
      );
      assertEquals(dispatches, 0);
      assertEquals(publicCalls, failingLane === "mandatory" ? 0 : 1);
    }
  });

  it("isolates nested sink mutations from generate and stream provider inputs", async () => {
    for (const mode of ["generate", "stream"] as const) {
      const expectedPrompt = [{
        role: "user" as const,
        content: [{ type: "text" as const, text: "keep me" }],
      }];
      const expectedTools = [{
        type: "function" as const,
        name: "lookup",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
      }];
      const assertProviderInput = (options: Record<string, unknown>) => {
        assertEquals(options.prompt, expectedPrompt);
        assertEquals(options.tools, expectedTools);
      };
      const model = mode === "generate"
        ? createGenerateModel("test", "test/mutation-generate", async (options) => {
          assertProviderInput(options);
          return { content: [], finishReason: "stop", usage: {} };
        })
        : createStreamModel("test", "test/mutation-stream", async (options) => {
          assertProviderInput(options);
          return {
            stream: readableStreamFrom([
              { type: "finish", finishReason: "stop", usage: {} },
            ]),
          };
        });
      const options = {
        model,
        messages: [{ role: "user" as const, content: "keep me" }],
        tools: {
          lookup: {
            inputSchema: {
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          },
        },
      };

      const sink = (event: AgentRunEvent) => {
        const context = event as unknown as Record<string, unknown>;
        const messages = context.messages as Array<Record<string, unknown>>;
        const message = messages[0] as { role?: string; content?: Array<Record<string, unknown>> };
        const content = message?.content;
        if (message?.role === "user" && content?.[0]?.type === "text") {
          content[0].text = "mutated messages";
        }
        const tool = (context.tools as Array<Record<string, unknown>> | undefined)?.[0];
        if (tool?.type === "function") {
          const schema = tool.inputSchema as {
            properties: { id: { type: string } };
          };
          schema.properties.id.type = "number";
        }
      };

      if (mode === "generate") {
        await runWithRunEventSink(sink, () => generateText(options));
      } else {
        await runWithRunEventSink(sink, () => collectAsync(streamText(options).fullStream));
      }
    }
  });

  it("uses the direct generate path for models without tools", async () => {
    let called = false;

    const model = createGenerateModel("test", "test/direct-generate", async (options) => {
      called = true;
      assertEquals(options.prompt, [{
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      }]);
      return {
        content: [{ type: "text", text: "World" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 3 },
          outputTokens: { total: 4 },
        },
      };
    });

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
    });

    assertEquals(called, true);
    assertEquals(result.text, "World");
    assertEquals(result.finishReason, "stop");
    assertEquals(result.usage, {
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
    });
  });

  it("preserves internal provider cost through flat usage and sums it across steps", async () => {
    const total: Parameters<typeof accumulateUsage>[0] = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    for (const costUsd of [0.125, undefined, 0, 0.375]) {
      const usage = sanitizeRuntimeUsage({
        inputTokens: 3,
        outputTokens: 4,
        costUsd,
        providerCostUsd: 0.25,
      });
      const model = createGenerateModel("test", "test/internal-provider-cost", async () => ({
        content: [{ type: "text", text: "ok" }],
        finishReason: "stop",
        usage,
      }));
      const result = await generateText({
        model,
        messages: [{ role: "user", content: "Hello" }],
      });
      assert(result.usage);
      assertEquals(result.usage.costUsd, costUsd);
      assertEquals(result.usage.providerCostUsd, 0.25);
      assertEquals(result.usage.costCredits, undefined);
      assertEquals(
        Object.keys(legacyCharges).some((key) => Object.hasOwn(result.usage ?? {}, key)),
        false,
      );
      accumulateUsage(total, {
        promptTokens: result.usage.inputTokens,
        completionTokens: result.usage.outputTokens,
        totalTokens: result.usage.totalTokens,
        costUsd: result.usage.costUsd,
        providerCostUsd: result.usage.providerCostUsd,
      });
    }
    assertEquals(total.costUsd, 0.5);
    assertEquals(total.providerCostUsd, 1);
    assertEquals(total.promptTokens, 12);
    assertEquals(total.completionTokens, 16);
    assertEquals(total.totalTokens, 28);
    assertEquals(total.costCredits, undefined);
    assertEquals(Object.keys(legacyCharges).some((key) => Object.hasOwn(total ?? {}, key)), false);
  });

  for (const source of ["flat usage", "stream total"] as const) {
    it(`keeps credits and provider costs without customer USD from ${source}`, async () => {
      const expected = {
        inputTokens: 3,
        outputTokens: 4,
        totalTokens: 7,
        billableInputTokens: 3,
        billableOutputTokens: 4,
        costUsd: 0.0021,
        providerInputCostUsd: 0.0008,
        providerOutputCostUsd: 0.001,
        providerCostUsd: 0.0018,
        costCredits: 2,
        costSource: "gateway" as const,
        billingMode: "deferred" as const,
        usageCaptureStatus: "complete" as const,
      };
      const usage = {
        ...expected,
        ...legacyCharges,
      };
      const model = source === "flat usage"
        ? createGenerateModel("test", "test/flat-usage-billing", async () => ({
          content: [{ type: "text", text: "billed" }],
          finishReason: "stop",
          usage,
        }))
        : {
          ...createStreamModel("test", "test/stream-usage-billing", async () => ({
            stream: readableStreamFrom([
              { type: "finish", finishReason: "stop", totalUsage: usage },
            ]),
          })),
          _generateViaStream: true,
        };

      const result = await generateText({
        model,
        messages: [{ role: "user", content: "Hello" }],
      });

      assertEquals(result.usage, expected);
    });
  }

  it("keeps the flat one-hour cache-write share only beside a valid total", async () => {
    const cases: Array<[unknown, unknown, Record<string, number>]> = [
      [1000, 600, { cacheCreationInputTokens: 1000, cacheCreation1hInputTokens: 600 }],
      [500, 600, { cacheCreationInputTokens: 500, cacheCreation1hInputTokens: 500 }],
      [1000, 1.5, { cacheCreationInputTokens: 1000 }],
      [1000, -1, { cacheCreationInputTokens: 1000 }],
      [1.5, 1, { cacheCreationInputTokens: 1.5 }],
      [-1, 1, { cacheCreationInputTokens: -1 }],
      [undefined, 600, {}],
    ];
    for (const [total, share, expected] of cases) {
      const model = createGenerateModel("test", "test/flat-usage-1h-share", async () => ({
        content: [{ type: "text", text: "ok" }],
        finishReason: "stop",
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          totalTokens: 7,
          ...(total === undefined ? {} : { cacheCreationInputTokens: total }),
          cacheCreation1hInputTokens: share,
        },
      }));

      const result = await generateText({
        model,
        messages: [{ role: "user", content: "Hello" }],
      });

      assertEquals(
        result.usage,
        { inputTokens: 3, outputTokens: 4, totalTokens: 7, ...expected },
        `total ${String(total)}, share ${String(share)}`,
      );
    }
  });

  it("drops flat usage billing labels outside the supported allowlists", async () => {
    const model = createGenerateModel("test", "test/flat-usage-bogus-labels", async () => ({
      content: [{ type: "text", text: "billed" }],
      finishReason: "stop",
      usage: {
        inputTokens: 3,
        outputTokens: 4,
        totalTokens: 7,
        costSource: "bogus",
        billingMode: "bogus",
        usageCaptureStatus: "bogus",
      },
    }));

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });

    assertEquals(
      result.usage,
      { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      "unknown cost source, billing mode and capture status labels are not forwarded",
    );
  });

  it("forwards reasoning options to direct generate models", async () => {
    const model = createGenerateModel("test", "test/reasoning-generate", async (options) => {
      assertEquals(options.reasoning, { enabled: false });
      return {
        content: [{ type: "text", text: "ok" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      reasoning: { enabled: false },
    });

    assertEquals(result.text, "ok");
  });

  it("buffers the stream path for models that prefer streamed generate", async () => {
    let called = false;
    const providerMetadata = {
      google: { rawAssistantParts: [{ thoughtSignature: "test-thought-signature" }] },
    };

    const model = {
      ...createStreamModel(
        "veryfront-cloud",
        "veryfront-cloud/openai/gpt-test",
        async (options) => {
          called = true;
          assertEquals(options.prompt, [{
            role: "user",
            content: [{ type: "text", text: "Hello" }],
          }]);
          return {
            stream: readableStreamFrom([
              { type: "reasoning-delta", id: "reason", delta: "Consider " },
              { type: "reasoning-delta", id: "reason", delta: "facts" },
              { type: "text-delta", delta: "Hel" },
              { type: "text-delta", delta: "lo" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 2 },
                  outputTokens: { total: 5 },
                },
                providerMetadata,
              },
            ]),
          };
        },
      ),
      _generateViaStream: true,
    };

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
    });

    assertEquals(called, true);
    assertEquals(result.text, "Hello");
    assertEquals(result.reasoning, "Consider facts");
    assertEquals(result.finishReason, "stop");
    assertEquals(result.usage, {
      inputTokens: 2,
      outputTokens: 5,
      totalTokens: 7,
    });
    assertEquals(result.providerMetadata, providerMetadata);
  });

  it("buffers streamed tool calls for models that prefer streamed generate", async () => {
    const model = {
      ...createStreamModel("veryfront-cloud", "veryfront-cloud/anthropic/claude-test", async () => {
        return {
          stream: readableStreamFrom([
            { type: "tool-input-start", id: "tool-1", toolName: "search" },
            { type: "tool-input-delta", id: "tool-1", delta: '{"query":' },
            { type: "tool-input-delta", id: "tool-1", delta: '"webgpu"}' },
            { type: "tool-input-end", id: "tool-1" },
            {
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 4, outputTokens: 3 },
            },
          ]),
        };
      }),
      _generateViaStream: true,
    };

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Search" }],
      temperature: 0,
    });

    assertEquals(result.finishReason, "tool-calls");
    assertEquals(result.toolCalls, [{
      toolCallId: "tool-1",
      toolName: "search",
      input: { query: "webgpu" },
    }]);
    assertEquals(result.usage, {
      inputTokens: 4,
      outputTokens: 3,
      totalTokens: 7,
    });
  });

  it("buffers streamed tool results and tool errors for models that prefer streamed generate", async () => {
    const model = {
      ...createStreamModel("veryfront-cloud", "veryfront-cloud/anthropic/claude-test", async () => {
        return {
          stream: readableStreamFrom([
            { type: "tool-result", toolCallId: "tool-1", toolName: "search", output: { ok: true } },
            { type: "tool-error", toolCallId: "tool-2", toolName: "search", error: "boom" },
            {
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 4, outputTokens: 3 },
            },
          ]),
        };
      }),
      _generateViaStream: true,
    };

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Search" }],
      temperature: 0,
    });

    assertEquals(
      result.toolResults,
      [
        { toolCallId: "tool-1", toolName: "search", result: { ok: true } },
        { toolCallId: "tool-2", toolName: "search", result: "boom", isError: true },
      ],
      "buffered generate surfaces provider tool results and failures",
    );
  });

  it("bounds a stalled provider body reached through generate", async () => {
    // End-to-end over the real `requestStream` body deadline rather than a
    // hand-built error: a stalled HTTP body must abort the request and surface
    // through the buffering drain loop that `generate` runs, which has no
    // watchdog of its own. Nothing configures the
    // deadline, so the shipped 120s default is the one under test.
    using time = new FakeTime();
    let requestSignal: AbortSignal | undefined;
    const model = {
      ...createStreamModel(
        "veryfront-cloud",
        "veryfront-cloud/anthropic/claude-test",
        async () => ({
          stream: textDeltasFromProviderBody(
            await requestStream({
              url: "https://provider.test/v1/messages",
              fetchImpl: (_input, init) => {
                // Observe the signal fetch receives. Node can collect a temporary
                // Request's dependent controller before the deadline fires.
                requestSignal = init?.signal ?? undefined;
                return Promise.resolve(new Response(stalledAfterFirstChunkBody()));
              },
              init: { method: "POST" },
              providerLabel: "veryfront-cloud",
              providerKind: "anthropic",
              modelId: "anthropic/claude-test",
            }),
          ),
        }),
      ),
      _generateViaStream: true,
    };

    const generated = generateText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    await time.tickAsync(DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS);
    const error = await generated;

    assertInstanceOf(error, ProviderRequestError);
    assertMatch(
      error.message,
      /request timed out after \d+ms waiting for the next stream chunk \(120000ms deadline/,
    );
    assertEquals(error.retryable, true);
    assertEquals(
      requestSignal?.aborted,
      true,
      "the stalled request must be aborted, not left holding a connection",
    );
  });

  it("preserves a provider-reported total that differs from input plus output", async () => {
    const model = createStreamModel("test", "test/authoritative-total", async () => ({
      stream: readableStreamFrom([
        { type: "text-delta", delta: "ok" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: 2, outputTokens: 5, totalTokens: 11 },
        },
      ]),
    }));

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
    });

    const fullStreamParts = await collectAsync(result.fullStream);

    assertEquals(
      fullStreamParts.at(-1),
      {
        type: "finish",
        finishReason: "stop",
        totalUsage: { inputTokens: 2, outputTokens: 5, totalTokens: 11 },
      },
      "a provider-reported total that differs from input plus output is preserved",
    );
  });

  it("uses the direct stream path for models without tools", async () => {
    const model = createStreamModel("test", "test/direct-stream", async (options) => {
      assertEquals(options.prompt, [{
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      }]);
      return {
        stream: readableStreamFrom([
          { type: "text-delta", delta: "Hel" },
          { type: "text-delta", delta: "lo" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 2 },
              outputTokens: { total: 5, reasoning: 3 },
            },
          },
        ]),
      };
    });

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
    });

    const [textDeltas, fullStreamParts] = await Promise.all([
      collectAsync(result.textStream),
      collectAsync(result.fullStream),
    ]);

    assertEquals(textDeltas, ["Hel", "lo"]);
    assertEquals(fullStreamParts, [
      { type: "text-delta", text: "Hel" },
      { type: "text-delta", text: "lo" },
      {
        type: "finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 2,
          outputTokens: 5,
          reasoningTokens: 3,
        },
      },
    ]);
  });

  it("terminates a sole text stream consumer on an unknown provider error part", async () => {
    const privateMarker = "private-text-stream-provider-error";
    const model = createStreamModel("test", "test/text-stream-provider-error", async () => ({
      stream: readableStreamFrom([
        { type: "error", error: new Error(privateMarker) },
      ]),
    }));
    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });

    const error = await assertRejects(
      () => collectAsync(result.textStream),
      Error,
      "Provider stream failed",
    );

    assertInstanceOf(error, Error);
    assertEquals(error.message.includes(privateMarker), false);
    assertEquals(resolveRuntimeExecutionErrorEvent(error), {
      type: "error",
      error: "Provider stream failed",
    });
  });

  it("terminates concurrent stream consumers with the same curated provider code", async () => {
    const privateMarker = "private-dual-stream-provider-error";
    const providerError = new ProviderQuotaError({
      provider: "openai",
      status: 429,
      message: privateMarker,
      retryable: false,
    });
    const model = createStreamModel("test", "test/dual-stream-provider-error", async () => ({
      stream: readableStreamFrom([
        { type: "error", error: providerError },
      ]),
    }));
    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error("stream consumers did not settle")),
      1000,
    );

    try {
      const settled = await Promise.race([
        Promise.allSettled([
          collectAsync(result.textStream),
          collectAsync(result.fullStream),
        ]),
        timeout.promise,
      ]);

      assertEquals(settled.length, 2);
      for (const outcome of settled) {
        assertEquals(outcome.status, "rejected");
        if (outcome.status !== "rejected") continue;
        assertEquals(outcome.reason instanceof Error, true);
        assertEquals(String(outcome.reason).includes(privateMarker), false);
        assertEquals(resolveRuntimeExecutionErrorEvent(outcome.reason), {
          type: "error",
          error:
            "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
          code: "AI_PROVIDER_BILLING_ERROR",
        });
      }
    } finally {
      clearTimeout(timer);
    }
  });

  it("records one sanitized nonterminal stream error-part failure for concurrent consumers", async () => {
    const events: AgentRunEvent[] = [];
    const privateMarker = "private-dual-stream-observed-provider-error";
    const providerError = new ProviderQuotaError({
      provider: "openai",
      status: 429,
      message: privateMarker,
      retryable: false,
    });
    const model = createStreamModel(
      "test",
      "test/dual-stream-observed-provider-error",
      async () => ({
        stream: readableStreamFrom([
          { type: "error", error: providerError },
        ]),
      }),
    );

    await runWithMandatoryRunEventSink(
      (event) => {
        events.push(event);
      },
      async () => {
        const result = streamText({
          model,
          messages: [{ role: "user", content: "Hello" }],
        });
        const settled = await Promise.allSettled([
          collectAsync(result.textStream),
          collectAsync(result.fullStream),
        ]);
        assertEquals(settled.map((outcome) => outcome.status), ["rejected", "rejected"]);
      },
    );

    assertEquals(events.map((event) => event.type), [
      "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      "RUNTIME_EVENT_RECORDED",
    ]);
    assertEquals(events[1], {
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "agent_error",
      value: {
        message:
          "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
        code: "AI_PROVIDER_BILLING_ERROR",
      },
    });
    assertEquals(JSON.stringify(events).includes(privateMarker), false);
  });

  it("records stream error-part failure without waiting for provider cleanup", async () => {
    const events: AgentRunEvent[] = [];
    const privateMarker = "private-stalled-provider-cleanup-error";
    let cleanupStarted = false;
    const operator = captureOperatorFailureCodes();
    const model = createStreamModel("test", "test/stalled-provider-cleanup-error", async () => ({
      stream: new ReadableStream<unknown>({
        start(controller) {
          controller.enqueue({ type: "error", error: new Error(privateMarker) });
        },
        cancel() {
          cleanupStarted = true;
          return new Promise<void>(() => {});
        },
      }),
    }));
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error("provider cleanup delayed stream failure observation")),
      1000,
    );

    try {
      await Promise.race([
        runWithMandatoryRunEventSink(
          (event) => {
            events.push(event);
          },
          () =>
            assertRejects(
              () =>
                collectAsync(
                  streamText({ model, messages: [{ role: "user", content: "Hello" }] })
                    .fullStream,
                ),
              Error,
              "Provider stream failed",
            ),
        ),
        timeout.promise,
      ]);
    } finally {
      clearTimeout(timer);
      operator.restore();
    }

    assertEquals(cleanupStarted, true);
    assertEquals(events.map((event) => event.type), [
      "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      "RUNTIME_EVENT_RECORDED",
    ]);
    assertEquals(events[1], {
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "agent_error",
      value: { message: "Provider stream failed" },
    });
    // A provider-originated failure gets its own operator code; the observation stays generic.
    assertEquals(operator.codes(), ["MODEL_CALL_PROVIDER_FAILURE_UNCLASSIFIED"]);
    assertEquals(JSON.stringify(operator).includes(privateMarker), false);
    assertEquals(JSON.stringify(events).includes(privateMarker), false);
  });

  it("rejects a second stream view started after direct consumption", async () => {
    const model = createStreamModel("test", "test/late-second-stream", async () => ({
      stream: readableStreamFrom([
        { type: "text-delta", delta: "Hel" },
        { type: "text-delta", delta: "lo" },
      ]),
    }));
    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });

    const fullIterator = result.fullStream[Symbol.asyncIterator]();
    assertEquals(await fullIterator.next(), {
      value: { type: "text-delta", text: "Hel" },
      done: false,
    });
    await assertRejects(
      () => collectAsync(result.textStream),
      Error,
      "must start consumption concurrently",
    );
    await fullIterator.return?.();
  });

  it("cancels a sole stream consumer without waiting for an unused branch", async () => {
    let cancelled = false;
    const model = createStreamModel("test", "test/sole-stream-cancel", async () => ({
      stream: new ReadableStream({
        pull(controller) {
          controller.enqueue({ type: "text-delta", delta: "chunk" });
        },
        cancel() {
          cancelled = true;
        },
      }),
    }));
    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });

    for await (const _part of result.fullStream) break;

    assertEquals(cancelled, true);
  });

  it("handles an abandoned stream request rejection", async () => {
    let called = false;
    const model = createStreamModel("test", "test/abandoned-stream", async () => {
      called = true;
      throw new Error("stream failed");
    });

    streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(called, true);
  });

  it("forwards reasoning options to direct stream models", async () => {
    const model = createStreamModel("test", "test/reasoning-stream", async (options) => {
      assertEquals(options.reasoning, { enabled: true, budgetTokens: 2048 });
      return {
        stream: readableStreamFrom([
          { type: "text-delta", delta: "ok" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      };
    });

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Hello" }],
      reasoning: { enabled: true, budgetTokens: 2048 },
    });

    assertEquals(await collectAsync(result.textStream), ["ok"]);
  });

  it("uses the direct generate path for ordinary function tools", async () => {
    let called = false;

    const model = createGenerateModel("test", "test/direct-generate-tools", async (options) => {
      called = true;
      assertEquals(options.prompt, [{
        role: "user",
        content: [{ type: "text", text: "Check weather" }],
      }]);
      assertEquals(options.tools, [{
        type: "function",
        name: "weather",
        description: "Get the weather",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
          additionalProperties: false,
        },
      }]);
      return {
        content: [{
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "weather",
          input: '{"city":"Tokyo"}',
        }],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: { total: 8 },
          outputTokens: { total: 2 },
        },
      };
    });

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Check weather" }],
      tools: {
        weather: {
          description: "Get the weather",
          inputSchema: {
            jsonSchema: {
              type: "object",
              properties: {
                city: { type: "string" },
              },
              required: ["city"],
              additionalProperties: false,
            },
          },
        },
      },
      temperature: 0,
    });

    assertEquals(called, true);
    assertEquals(result.text, "");
    assertEquals(result.finishReason, "tool-calls");
    assertEquals(result.toolCalls, [{
      toolCallId: "tool-1",
      toolName: "weather",
      input: { city: "Tokyo" },
    }]);
  });

  it("uses the direct stream path for ordinary function tools", async () => {
    const model = createStreamModel("test", "test/direct-stream-tools", async (options) => {
      assertEquals(options.prompt, [{
        role: "user",
        content: [{ type: "text", text: "Check weather" }],
      }]);
      assertEquals(options.tools, [{
        type: "function",
        name: "weather",
        description: "Get the weather",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
          additionalProperties: false,
        },
      }]);
      return {
        stream: readableStreamFrom([
          { type: "tool-input-start", id: "tool-1", toolName: "weather" },
          { type: "tool-input-delta", id: "tool-1", delta: '{"city":' },
          { type: "tool-input-delta", id: "tool-1", delta: '"Tokyo"}' },
          {
            type: "tool-call",
            toolCallId: "tool-1",
            toolName: "weather",
            input: '{"city":"Tokyo"}',
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_use" },
            usage: {
              inputTokens: { total: 8 },
              outputTokens: { total: 2 },
            },
          },
        ]),
      };
    });

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Check weather" }],
      tools: {
        weather: {
          description: "Get the weather",
          inputSchema: {
            jsonSchema: {
              type: "object",
              properties: {
                city: { type: "string" },
              },
              required: ["city"],
              additionalProperties: false,
            },
          },
        },
      },
      temperature: 0,
    });

    const [textDeltas, fullStreamParts] = await Promise.all([
      collectAsync(result.textStream),
      collectAsync(result.fullStream),
    ]);

    assertEquals(textDeltas, []);
    assertEquals(fullStreamParts, [
      { type: "tool-input-start", id: "tool-1", toolName: "weather" },
      { type: "tool-input-delta", id: "tool-1", delta: '{"city":' },
      { type: "tool-input-delta", id: "tool-1", delta: '"Tokyo"}' },
      {
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "weather",
        input: '{"city":"Tokyo"}',
      },
      {
        type: "finish",
        finishReason: "tool-calls",
        totalUsage: {
          inputTokens: 8,
          outputTokens: 2,
        },
      },
    ]);
  });

  it("uses the direct stream path for provider-native tools", async () => {
    const model = createStreamModel(
      "anthropic",
      "anthropic/test-direct-provider-tools",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Research Veryfront" }],
        }]);
        assertEquals(options.tools, [{
          type: "provider",
          name: "web_search",
          id: "anthropic.web_search_20250305",
          args: {
            maxUses: 5,
          },
        }]);

        return {
          stream: readableStreamFrom([
            {
              type: "tool-call",
              toolCallId: "tool-web-1",
              toolName: "web_search",
              input: '{"query":"Veryfront"}',
              providerExecuted: true,
            },
            {
              type: "tool-result",
              toolCallId: "tool-web-1",
              toolName: "web_search",
              result: [{
                url: "https://veryfront.com",
                title: "Veryfront",
                pageAge: null,
                encryptedContent: "opaque",
                type: "web_search_result",
              }],
              providerExecuted: true,
            },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 6 },
                outputTokens: { total: 9 },
              },
            },
          ]),
        };
      },
    );

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Research Veryfront" }],
      tools: {
        web_search: {
          type: "provider",
          id: "anthropic.web_search_20250305",
          args: {
            maxUses: 5,
          },
          inputSchema: () => ({
            jsonSchema: {
              type: "object",
              properties: {
                query: { type: "string" },
              },
              required: ["query"],
              additionalProperties: false,
            },
          }),
          outputSchema: () => ({
            jsonSchema: {
              type: "array",
            },
          }),
          supportsDeferredResults: true,
        },
      },
      temperature: 0,
    });

    const [textDeltas, fullStreamParts] = await Promise.all([
      collectAsync(result.textStream),
      collectAsync(result.fullStream),
    ]);

    assertEquals(textDeltas, []);
    assertEquals(fullStreamParts, [
      {
        type: "tool-call",
        toolCallId: "tool-web-1",
        toolName: "web_search",
        input: '{"query":"Veryfront"}',
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "tool-web-1",
        toolName: "web_search",
        result: [{
          url: "https://veryfront.com",
          title: "Veryfront",
          pageAge: null,
          encryptedContent: "opaque",
          type: "web_search_result",
        }],
        providerExecuted: true,
      },
      {
        type: "finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 6,
          outputTokens: 9,
        },
      },
    ]);
  });

  it("uses the direct generate path for provider-native tools", async () => {
    const model = createGenerateModel(
      "anthropic",
      "anthropic/test-direct-provider-generate",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Research Veryfront" }],
        }]);
        assertEquals(options.tools, [{
          type: "provider",
          name: "web_search",
          id: "anthropic.web_search_20250305",
          args: {
            maxUses: 5,
          },
        }]);

        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "tool-web-2",
              toolName: "web_search",
              input: '{"query":"Veryfront"}',
            },
            {
              type: "tool-result",
              toolCallId: "tool-web-2",
              toolName: "web_search",
              result: [{
                url: "https://veryfront.com",
                title: "Veryfront",
                pageAge: null,
                encryptedContent: "opaque",
                type: "web_search_result",
              }],
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 6 },
            outputTokens: { total: 9 },
          },
        };
      },
    );

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Research Veryfront" }],
      tools: {
        web_search: {
          type: "provider",
          id: "anthropic.web_search_20250305",
          args: {
            maxUses: 5,
          },
          inputSchema: () => ({
            jsonSchema: {
              type: "object",
              properties: {
                query: { type: "string" },
              },
              required: ["query"],
              additionalProperties: false,
            },
          }),
          outputSchema: () => ({
            jsonSchema: {
              type: "array",
            },
          }),
          supportsDeferredResults: true,
        },
      },
      temperature: 0,
    });

    assertEquals(result.text, "");
    assertEquals(result.finishReason, "stop");
    assertEquals(result.toolCalls, [{
      toolCallId: "tool-web-2",
      toolName: "web_search",
      input: { query: "Veryfront" },
    }]);
    assertEquals(result.toolResults, [{
      toolCallId: "tool-web-2",
      toolName: "web_search",
      result: [{
        url: "https://veryfront.com",
        title: "Veryfront",
        pageAge: null,
        encryptedContent: "opaque",
        type: "web_search_result",
      }],
    }]);
  });

  it("keeps providerExecuted on direct generate provider tool results", async () => {
    // Mirrors what ext-llm-anthropic's buildAnthropicGenerateResult and
    // ext-llm-openai's Responses normalizer actually return from doGenerate:
    // server-side tool results always carry providerExecuted: true.
    const model = createGenerateModel(
      "anthropic",
      "anthropic/test-direct-provider-executed-generate",
      async () => ({
        content: [
          {
            type: "tool-call",
            toolCallId: "tool-web-3",
            toolName: "web_search",
            input: '{"query":"Veryfront"}',
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "tool-web-3",
            toolName: "web_search",
            result: [{ url: "https://veryfront.com", title: "Veryfront" }],
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "tool-web-4",
            toolName: "web_fetch",
            result: { message: "fetch blocked" },
            isError: true,
            providerExecuted: true,
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 6 },
          outputTokens: { total: 9 },
        },
      }),
    );

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Research Veryfront" }],
      temperature: 0,
    });

    assertEquals(result.toolResults, [
      {
        toolCallId: "tool-web-3",
        toolName: "web_search",
        result: [{ url: "https://veryfront.com", title: "Veryfront" }],
        providerExecuted: true,
      },
      {
        toolCallId: "tool-web-4",
        toolName: "web_fetch",
        result: { message: "fetch blocked" },
        isError: true,
        providerExecuted: true,
      },
    ]);
  });

  it("uses the direct stream path for provider-native web_fetch", async () => {
    const model = createStreamModel(
      "anthropic",
      "anthropic/test-direct-provider-web-fetch-stream",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Fetch the docs page" }],
        }]);
        assertEquals(options.tools, [{
          type: "provider",
          name: "web_fetch",
          id: "anthropic.web_fetch_20250910",
          args: {},
        }]);

        return {
          stream: readableStreamFrom([
            {
              type: "tool-call",
              toolCallId: "tool-fetch-1",
              toolName: "web_fetch",
              input: '{"url":"https://veryfront.com/docs"}',
              providerExecuted: true,
            },
            {
              type: "tool-result",
              toolCallId: "tool-fetch-1",
              toolName: "web_fetch",
              result: {
                type: "web_fetch_result",
                url: "https://veryfront.com/docs",
                content: {
                  type: "document",
                  source: {
                    type: "text",
                    mediaType: "text/plain",
                    data: "Veryfront docs",
                  },
                },
                retrievedAt: "2026-04-11T10:10:00Z",
              },
              providerExecuted: true,
            },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 5 },
                outputTokens: { total: 8 },
              },
            },
          ]),
        };
      },
    );

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Fetch the docs page" }],
      tools: {
        web_fetch: {
          type: "provider",
          id: "anthropic.web_fetch_20250910",
          args: {},
          inputSchema: () => ({
            jsonSchema: {
              type: "object",
              properties: {
                url: { type: "string" },
              },
              required: ["url"],
              additionalProperties: false,
            },
          }),
          outputSchema: () => ({
            jsonSchema: {
              type: "object",
            },
          }),
          supportsDeferredResults: true,
        },
      },
      temperature: 0,
    });

    const [textDeltas, fullStreamParts] = await Promise.all([
      collectAsync(result.textStream),
      collectAsync(result.fullStream),
    ]);

    assertEquals(textDeltas, []);
    assertEquals(fullStreamParts, [
      {
        type: "tool-call",
        toolCallId: "tool-fetch-1",
        toolName: "web_fetch",
        input: '{"url":"https://veryfront.com/docs"}',
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "tool-fetch-1",
        toolName: "web_fetch",
        result: {
          type: "web_fetch_result",
          url: "https://veryfront.com/docs",
          content: {
            type: "document",
            source: {
              type: "text",
              mediaType: "text/plain",
              data: "Veryfront docs",
            },
          },
          retrievedAt: "2026-04-11T10:10:00Z",
        },
        providerExecuted: true,
      },
      {
        type: "finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 5,
          outputTokens: 8,
        },
      },
    ]);
  });

  it("uses the direct generate path for provider-native web_fetch", async () => {
    const model = createGenerateModel(
      "anthropic",
      "anthropic/test-direct-provider-web-fetch-generate",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Fetch the docs page" }],
        }]);
        assertEquals(options.tools, [{
          type: "provider",
          name: "web_fetch",
          id: "anthropic.web_fetch_20250910",
          args: {},
        }]);

        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "tool-fetch-2",
              toolName: "web_fetch",
              input: '{"url":"https://veryfront.com/docs"}',
            },
            {
              type: "tool-result",
              toolCallId: "tool-fetch-2",
              toolName: "web_fetch",
              result: {
                type: "web_fetch_result",
                url: "https://veryfront.com/docs",
                content: {
                  type: "document",
                  source: {
                    type: "text",
                    mediaType: "text/plain",
                    data: "Veryfront docs",
                  },
                },
                retrievedAt: "2026-04-11T10:12:00Z",
              },
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 4 },
            outputTokens: { total: 6 },
          },
        };
      },
    );

    const result = await generateText({
      model,
      messages: [{ role: "user", content: "Fetch the docs page" }],
      tools: {
        web_fetch: {
          type: "provider",
          id: "anthropic.web_fetch_20250910",
          args: {},
          inputSchema: () => ({
            jsonSchema: {
              type: "object",
              properties: {
                url: { type: "string" },
              },
              required: ["url"],
              additionalProperties: false,
            },
          }),
          outputSchema: () => ({
            jsonSchema: {
              type: "object",
            },
          }),
          supportsDeferredResults: true,
        },
      },
      temperature: 0,
    });

    assertEquals(result.text, "");
    assertEquals(result.finishReason, "stop");
    assertEquals(result.toolCalls, [{
      toolCallId: "tool-fetch-2",
      toolName: "web_fetch",
      input: { url: "https://veryfront.com/docs" },
    }]);
    assertEquals(result.toolResults, [{
      toolCallId: "tool-fetch-2",
      toolName: "web_fetch",
      result: {
        type: "web_fetch_result",
        url: "https://veryfront.com/docs",
        content: {
          type: "document",
          source: {
            type: "text",
            mediaType: "text/plain",
            data: "Veryfront docs",
          },
        },
        retrievedAt: "2026-04-11T10:12:00Z",
      },
    }]);
  });

  it("drops trailing assistant prefill messages before direct stream requests", async () => {
    const model = createStreamModel(
      "anthropic",
      "anthropic/test-drop-prefill-stream",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Continue after the tool result." }],
        }]);
        return {
          stream: readableStreamFrom([
            { type: "text-delta", delta: "Continuing" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" } },
          ]),
        };
      },
    );

    const result = streamText({
      model,
      messages: [
        { role: "user", content: "Continue after the tool result." },
        { role: "assistant", content: [{ type: "text", text: "Draft prefill" }] },
      ],
    });

    assertEquals(await collectAsync(result.textStream), ["Continuing"]);
  });

  it("drops trailing assistant prefill messages before direct generate requests", async () => {
    const model = createGenerateModel(
      "anthropic",
      "anthropic/test-drop-prefill-generate",
      async (options) => {
        assertEquals(options.prompt, [{
          role: "user",
          content: [{ type: "text", text: "Continue after the tool result." }],
        }]);
        return {
          content: [{ type: "text", text: "Continuing" }],
          finishReason: { unified: "stop", raw: "stop" },
        };
      },
    );

    const result = await generateText({
      model,
      messages: [
        { role: "user", content: "Continue after the tool result." },
        { role: "assistant", content: [{ type: "text", text: "Draft prefill" }] },
      ],
    });

    assertEquals(result.text, "Continuing");
  });
});

it("exact managed capture retains parallel tool control before provider dispatch", async () => {
  const projectId = "11111111-1111-7111-8111-111111111111",
    canonicalRunId = "22222222-2222-7222-8222-222222222222";
  for (const value of [false, true, undefined]) {
    let recorded: AgentRunEvent | undefined;
    let dispatches = 0;
    const sink: AgentRunEventSink = (event) => {
      assertModelCallContextEvent(event);
      recorded = event;
      return {
        eventId: "9007199254740993",
        projectId,
        runId: canonicalRunId,
        modelCallId: event.modelCallId ?? "33333333-3333-4333-8333-333333333333",
      };
    };
    bindTestRuntimeObservationWriter({
      sink,
      runId: "33333333-3333-4333-8333-333333333333",
      canonicalRunId,
      projectId,
    });
    const runtime: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "veryfront-cloud",
      modelId: "gpt-4o",
      specificationVersion: "v3",
      doGenerate(options) {
        dispatches++;
        assertModelCallContextEvent(recorded);
        assertEquals(typeof getCurrentVeryfrontCloudModelCallCapture()?.eventId, "string");
        assertEquals(recorded.request?.parallelToolCalls, options.parallelToolCalls);
        assertEquals(recorded.request?.parallelToolCalls, value);
        assertEquals(
          recorded.request === undefined
            ? false
            : Object.hasOwn(recorded.request, "parallelToolCalls"),
          value !== undefined,
        );
        return Promise.resolve({
          content: [{ type: "text", text: "done" }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
      doStream: () => Promise.reject(new Error("unused")),
    };
    const model = registerVeryfrontCloudTestModel(runtime);
    await runWithMandatoryRunEventSink(
      sink,
      () =>
        generateText({
          model,
          messages: [{ role: "user", content: "Fixture" }],
          ...(value === undefined ? {} : { parallelToolCalls: value }),
        }),
    );
    assertEquals(dispatches, 1);
  }
});

it("preserves durable neutral serialization with and without exact native options", async () => {
  for (const nativeOptions of [false, true]) {
    for (const mode of ["generate", "stream"] as const) {
      for (const scenario of ["optional-filename", "optional-output", "date-output"] as const) {
        let writes = 0;
        let dispatches = 0;
        const sink: AgentRunEventSink = (event) => {
          assert(event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED");
          const serialized = privateJsonStringify(normalizeConversationRunEvent({ ...event }));
          assertEquals(serialized.includes('"filename"'), false);
          assertEquals(serialized.includes('"optional"'), false);
          if (scenario === "date-output") assert(serialized.includes("2026-01-01T00:00:00.000Z"));
          writes++;
          return {
            eventId: "1",
            projectId: "11111111-1111-4111-8111-111111111111",
            runId: "22222222-2222-4222-8222-222222222222",
            modelCallId: event.modelCallId ?? "",
          };
        };
        bindTestRuntimeObservationWriter({
          sink,
          projectId: "11111111-1111-4111-8111-111111111111",
          runId: "22222222-2222-4222-8222-222222222222",
          canonicalRunId: "22222222-2222-4222-8222-222222222222",
        });
        const model: ModelRuntime = {
          provider: "veryfront-cloud",
          modelProvider: "openai",
          modelId: "gpt-4o",
          doGenerate() {
            dispatches++;
            return Promise.resolve({ content: [] });
          },
          doStream() {
            dispatches++;
            return Promise.resolve({
              stream: new ReadableStream({
                start(controller) {
                  controller.close();
                },
              }),
            });
          },
        };
        registerVeryfrontCloudModelFacts(
          model,
          () => ({
            provider: "openai",
            surface: "openai",
            native: true,
            transportPlan: { transport: "chat-completions", pinned: true },
          }),
        );
        const messages:
          import("#veryfront/agent/runtime/text-generation-runtime-message-types.ts").TextGenerationRuntimeMessage[] =
            scenario === "optional-filename"
              ? [{
                role: "user",
                content: [{
                  type: "image",
                  mediaType: "image/png",
                  url: "https://example.test/image.png",
                  filename: undefined,
                }],
              }]
              : [{
                role: "tool",
                content: [{
                  type: "tool-result",
                  toolCallId: "tool-1",
                  toolName: "lookup",
                  output: {
                    type: "json",
                    value: scenario === "optional-output"
                      ? { optional: undefined, found: true }
                      : { date: new Date("2026-01-01T00:00:00Z") },
                  },
                }],
              }];
        await runWithMandatoryRunEventSink(sink, async () => {
          const options = {
            model,
            messages,
            ...(nativeOptions ? { providerOptions: { arbitrary: { value: true } } } : {}),
          };
          if (mode === "generate") await generateText(options);
          else {for await (const _ of streamText(options).textStream) {
              /* Drain the provider stream. */
            }}
        });
        assertEquals(writes, 1);
        assertEquals(dispatches, 1);
      }
    }
  }
});

it("rejects exact direct contexts above the aggregate node budget before persistence", async () => {
  let writes = 0;
  let dispatches = 0;
  const sink: AgentRunEventSink = () => {
    writes++;
  };
  bindTestRuntimeObservationWriter({
    sink,
    projectId: "11111111-1111-4111-8111-111111111111",
    runId: "22222222-2222-4222-8222-222222222222",
    canonicalRunId: "22222222-2222-4222-8222-222222222222",
  });
  const model: ModelRuntime = {
    provider: "veryfront-cloud",
    modelProvider: "openai",
    modelId: "gpt-4o",
    openAITransport: "chat-completions",
    doGenerate: () => {
      dispatches++;
      return Promise.resolve({ content: [] });
    },
    doStream: () => {
      throw new Error("unused");
    },
  };
  registerVeryfrontCloudModelFacts(
    model,
    () => ({
      provider: "openai",
      surface: "openai",
      native: true,
      transportPlan: { transport: "chat-completions", pinned: true },
    }),
  );
  await assertRejects(async () =>
    runWithMandatoryRunEventSink(sink, () =>
      generateText({
        model,
        messages: [{ role: "user", content: "Synthetic" }],
        providerOptions: {
          openai: {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "result",
                schema: {
                  type: "number",
                  examples: Array.from({ length: 52_000 }, (_, index) => index),
                },
              },
            },
          },
        },
      }))
  );
  assertEquals(writes, 0);
  assertEquals(dispatches, 0);
});

it("rejects malformed exact provider JSON and persistence failures before provider dispatch", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canonicalRunId = "22222222-2222-4222-8222-222222222222";
  let dispatches = 0;
  let writes = 0;
  let getterReads = 0;
  const getter = Object.defineProperty({}, "hidden", {
    enumerable: true,
    get() {
      getterReads++;
      return {};
    },
  });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const sink: AgentRunEventSink = () => {
    writes++;
    throw new Error("persistence failed");
  };
  bindTestRuntimeObservationWriter({ sink, runId: canonicalRunId, canonicalRunId, projectId });
  const model = registerVeryfrontCloudTestModel(
    createGenerateModel("veryfront-cloud", "veryfront-cloud/openai/gpt-test", async () => {
      dispatches++;
      return { content: [], usage: {}, finishReason: "stop" };
    }),
  );
  for (
    const providerOptions of [
      getter,
      { unused: null },
      { unused: [] },
      { unused: { bad: undefined } },
      { unused: { bad: Infinity } },
      { unused: cycle },
      { unused: { bad: () => 1 } },
      { unused: { bad: "x".repeat(8 * 1024 * 1024) } },
      { unused: { ["é".repeat(8192) + "x"]: true } },
    ]
  ) {
    await assertRejects(async () =>
      await runWithMandatoryRunEventSink(
        sink,
        () => generateText({ model, messages: [], providerOptions }),
      )
    );
  }
  assertEquals(writes, 0);
  assertEquals(getterReads, 0);
  await assertRejects(
    async () =>
      await runWithMandatoryRunEventSink(
        sink,
        () => generateText({ model, messages: [], providerOptions: { unused: { valid: true } } }),
      ),
    Error,
    "persistence failed",
  );
  assertEquals(writes, 1);
  assertEquals(dispatches, 0);
});
