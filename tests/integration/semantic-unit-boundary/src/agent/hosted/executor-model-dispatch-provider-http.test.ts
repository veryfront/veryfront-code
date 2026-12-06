import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type {
  AgentRunEvent,
  AgentRunModelCallContextEvent,
} from "#veryfront/runtime/model-call-context.ts";
import {
  createExecutorChannel,
  type ExecutorOperation,
} from "#veryfront/agent/executor/channel.ts";
import { createExecutorModelRuntimeResolver } from "#veryfront/agent/hosted/executor-model-bridge.ts";
import { createHostedExecutorModelBroker as createHostedBroker } from "#veryfront/agent/hosted/executor-model-dispatch.ts";
import { createOpenAIModelRuntime } from "../../../../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { createAnthropicModelRuntime } from "../../../../../../extensions/ext-llm-anthropic/src/anthropic-provider.ts";

function assertModelCallContextEvent(
  event: AgentRunEvent | undefined,
): asserts event is AgentRunModelCallContextEvent {
  assert(event?.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED");
}

function receiptFor(modelCallId: string | undefined) {
  if (!modelCallId) throw new TypeError("Expected broker-owned logical call identity");
  return {
    eventId: "9007199254740993",
    projectId: "11111111-1111-4111-8111-111111111111",
    runId: "22222222-2222-4222-8222-222222222222",
    modelCallId,
  };
}

const projectId = "11111111-1111-4111-8111-111111111111";
const modelId = "veryfront-cloud/openai/synthetic-model";
const allowedModelIds = new Set([modelId]);
const grant = () => ({
  maxCalls: 256,
  maxConcurrentCalls: 32,
  models: new Map([[modelId, { maxOutputTokens: 4096, providerTools: [] }]]),
});
const binding = { allocationId: "allocation-test", generation: 1, invocationId: "invocation-test" };
const prompt = [{ role: "user", content: [{ type: "text", text: "Synthetic prompt" }] }] as const;

function pair(operations: ReadonlyMap<string, ExecutorOperation>) {
  const forward = new TransformStream<Uint8Array, Uint8Array>();
  const backward = new TransformStream<Uint8Array, Uint8Array>();
  const caller = createExecutorChannel({
    binding,
    transport: { readable: backward.readable, writable: forward.writable },
  });
  const broker = createExecutorChannel({
    binding,
    transport: { readable: forward.readable, writable: backward.writable },
    operations,
  });
  return {
    caller,
    broker,
    async close() {
      caller.close();
      await broker.closed;
    },
  };
}

function scope(signal = new AbortController().signal) {
  return {
    binding,
    signal,
    assertActive() {
      signal.throwIfAborted();
    },
  };
}

async function proxy(channels: ReturnType<typeof pair>) {
  const resolver = await createExecutorModelRuntimeResolver({
    channel: channels.caller,
    allowedModelIds,
  });
  return resolver(modelId)!;
}

describe("hosted executor model dispatch through first-party HTTP builders", () => {
  it("preserves native schema order with and without exact capture through the HTTP builder", async () => {
    const bodies: unknown[] = [];
    for (const capture of [false, true]) {
      const properties = { reasoning: { type: "string" }, answer: { type: "string" } };
      const providerOptions = {
        openai: {
          response_format: {
            type: "json_schema",
            json_schema: { name: "result", schema: { type: "object", properties } },
          },
        },
      };
      const expected = structuredClone(providerOptions);
      await withMockFetch((_url, init) => {
        const body = JSON.parse(String(observeFetchRequestInit(init).body));
        bodies.push(body.response_format);
        assertEquals(Object.keys(body.response_format.json_schema.schema.properties), [
          "reasoning",
          "answer",
        ]);
        return Promise.resolve(
          Response.json({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: {},
          }),
        );
      }, async () => {
        const native = createOpenAIModelRuntime({
          name: "veryfront-cloud",
          apiKey: "test-key",
          baseURL: "https://provider.example.test/v1",
        }, "gpt-4o");
        const broker = createHostedBroker({
          projectId,
          grant: grant(),
          allowedModelIds,
          scope: scope(),
          resolveModelRuntime: () => native,
          ...(capture
            ? {
              modelCallCaptureReceipts: true as const,
              runEventSink: async (event: AgentRunEvent) => {
                assertModelCallContextEvent(event);
                assertEquals(event.request?.providerOptions, expected);
                await Promise.resolve();
                Reflect.deleteProperty(properties, "reasoning");
                Reflect.set(event.request?.providerOptions ?? {}, "openai", {});
                return receiptFor(event.modelCallId);
              },
            }
            : { runEventSink: () => {} }),
        });
        const operation = broker.get("model.generate");
        assert(operation?.mode === "unary");
        await operation.handle({
          modelId,
          options: {
            prompt: [{ role: "user", content: [{ type: "text", text: "Synthetic prompt" }] }],
            providerOptions,
          },
        }, {
          binding,
          signal: new AbortController().signal,
          deadline: Date.now() + 10000,
        });
      });
    }
    assertEquals(bodies.length, 2);
    assertEquals(bodies[0], bodies[1]);
  });

  it("persists native budget defaults before the hosted Anthropic HTTP builder dispatches", async () => {
    const providerOptions = {
      anthropic: { temperature: 1, thinking: { type: "enabled", budget_tokens: 1024 } },
      arbitrary: { nested: [null, true, "value"] },
    };
    let event: AgentRunModelCallContextEvent | undefined;
    let calls = 0;
    await withMockFetch((_url, init) => {
      calls++;
      assert(event);
      const body = JSON.parse(String(observeFetchRequestInit(init).body));
      assertEquals(event.request?.providerOptions, providerOptions);
      assertEquals(event.request?.temperature, 1);
      assertEquals(event.request?.reasoning, { enabled: true, budgetTokens: 1024 });
      assertEquals(body.temperature, 1);
      assertEquals(body.thinking, providerOptions.anthropic.thinking);
      assertEquals(body.max_tokens, 4096);
      return Promise.resolve(
        Response.json({
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
          usage: {},
        }),
      );
    }, async () => {
      const native = createAnthropicModelRuntime({
        name: "veryfront-cloud",
        apiKey: "test-key",
        baseURL: "https://provider.example.test/v1",
      }, "claude-haiku-4-5");
      const channels = pair(createHostedBroker({
        projectId,
        modelCallCaptureReceipts: true,
        grant: grant(),
        allowedModelIds,
        scope: scope(),
        resolveModelRuntime: () => native,
        runEventSink: (value) => {
          assertModelCallContextEvent(value);
          event = value;
          return receiptFor(value.modelCallId);
        },
      }));
      try {
        await (await proxy(channels)).doGenerate({ prompt, providerOptions });
      } finally {
        await channels.close();
      }
    });
    assertEquals(calls, 1);
  });
});
