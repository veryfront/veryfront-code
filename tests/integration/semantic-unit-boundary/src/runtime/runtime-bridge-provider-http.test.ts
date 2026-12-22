import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { runWithRunEventSink } from "#veryfront/agent/index.ts";
import type {
  AgentRunEventSink,
  AgentRunModelCallContextEvent,
} from "#veryfront/runtime/model-call-context.ts";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import {
  registerVeryfrontCloudModelFacts,
  resolveVeryfrontCloudModelThinking,
  resolveVeryfrontCloudThinkingProviderOptions,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { generateText } from "#veryfront/runtime/runtime-bridge.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { createOpenAIModelRuntime } from "../../../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { createAnthropicModelRuntime } from "../../../../../extensions/ext-llm-anthropic/src/anthropic-provider.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const canonicalRunId = "22222222-2222-4222-8222-222222222222";

function bindTestRuntimeObservationWriter(sink: AgentRunEventSink): void {
  bindRuntimeObservationWriterCapability(
    sink,
    createRuntimeObservationWriterCapability({
      scope: { runId: canonicalRunId, canonicalRunId, projectId },
    }),
  );
}

describe("runtime-bridge exact capture through first-party HTTP builders", () => {
  it("preserves native response schema order through direct exact capture and dispatch", async () => {
    const bodies: unknown[] = [];
    for (const capture of [false, true]) {
      const properties = { reasoning: { type: "string" }, answer: { type: "string" } };
      const providerOptions = {
        openai: {
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "result",
              schema: { type: "object", properties },
            },
          },
        },
      };
      const expected = structuredClone(providerOptions);
      const sink: AgentRunEventSink = async (event) => {
        if (event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") return;
        assertEquals(event.request?.providerOptions, expected);
        await Promise.resolve();
        Reflect.deleteProperty(properties, "reasoning");
        Reflect.set(event.request?.providerOptions ?? {}, "openai", {});
        return {
          eventId: "1",
          projectId,
          runId: canonicalRunId,
          modelCallId: event.modelCallId ?? "",
        };
      };
      if (capture) bindTestRuntimeObservationWriter(sink);
      await withMockFetch((_url, init) => {
        const body = JSON.parse(String(observeFetchRequestInit(init).body));
        assertEquals(Object.keys(body.response_format.json_schema.schema.properties), [
          "reasoning",
          "answer",
        ]);
        bodies.push(body.response_format);
        return Promise.resolve(
          Response.json({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: {},
          }),
        );
      }, async () => {
        const model = createOpenAIModelRuntime({
          name: "veryfront-cloud",
          apiKey: "test-key",
          baseURL: "https://provider.example.test/v1",
        }, "gpt-4o");
        registerVeryfrontCloudModelFacts(
          model,
          () => ({
            provider: "openai",
            surface: "openai",
            native: true,
            transportPlan: { transport: "chat-completions", pinned: true },
          }),
        );
        const dispatch = () =>
          generateText({
            model,
            messages: [{ role: "user", content: "Synthetic" }],
            providerOptions,
          });
        if (capture) await runWithMandatoryRunEventSink(sink, dispatch);
        else await dispatch();
      });
    }
    assertEquals(bodies.length, 2);
    assertEquals(bodies[0], bodies[1]);
  });

  it("captures immutable native Anthropic options before the real HTTP builder dispatches", async () => {
    using _catalog = useServedCatalogForTests();
    for (const modelId of ["anthropic/claude-haiku-4-5-20251001", "anthropic/claude-opus-4-8"]) {
      const derived = resolveVeryfrontCloudThinkingProviderOptions(
        modelId,
        resolveVeryfrontCloudModelThinking(modelId),
      );
      assert(derived);
      const native = derived.anthropic;
      assert(native && typeof native === "object" && "thinking" in native);
      const thinking = native.thinking;
      assert(thinking && typeof thinking === "object" && "type" in thinking);
      const providerOptions = { ...derived, unused: { nested: ["original", null] } };
      const expected = structuredClone(providerOptions);
      const thinkingBefore = structuredClone(thinking);
      const order: string[] = [];
      let recorded: AgentRunModelCallContextEvent | undefined;
      let observed: AgentRunModelCallContextEvent | undefined;
      const sink: AgentRunEventSink = async (event) => {
        if (event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") return;
        recorded = event;
        order.push("persist");
        await Promise.resolve();
        providerOptions.unused.nested[0] = "mutated";
        thinking.type = "disabled";
        // The sink owns its event copy; changing it cannot change provider dispatch.
        if (event.request?.providerOptions) {
          assertEquals(event.request.providerOptions, expected);
          Reflect.set(event.request.providerOptions, "anthropic", {
            thinking: { type: "disabled" },
          });
        }
        return {
          eventId: "1",
          projectId,
          runId: canonicalRunId,
          modelCallId: event.modelCallId ?? "",
        };
      };
      bindTestRuntimeObservationWriter(sink);
      await withMockFetch((_url, init) => {
        order.push("dispatch");
        assertEquals(typeof observeFetchRequestInit(init).body, "string");
        const body = JSON.parse(String(observeFetchRequestInit(init).body));
        assertEquals(body.thinking, thinkingBefore);
        if ("temperature" in native) assertEquals(body.temperature, native.temperature);
        if ("output_config" in native) assertEquals(body.output_config, native.output_config);
        assertEquals(body.max_tokens, recorded?.request?.maxOutputTokens);
        assertEquals(body.max_tokens, modelId.includes("haiku") ? 64000 : 128000);
        return Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
            usage: {},
          }),
        );
      }, async () => {
        const model = createAnthropicModelRuntime({
          name: "veryfront-cloud",
          apiKey: "test-key",
          baseURL: "https://provider.example.test/v1",
        }, modelId.slice("anthropic/".length));
        registerVeryfrontCloudModelFacts(
          model,
          () => ({
            provider: "anthropic",
            surface: "anthropic",
            native: true,
            transportPlan: { transport: "chat-completions", pinned: true },
          }),
        );

        const dispatch = model.doGenerate.bind(model);
        model.doGenerate = (options) => {
          assert(options && typeof options === "object" && "providerOptions" in options);
          assertEquals(options.providerOptions, expected);
          assert(Object.isFrozen(options.providerOptions));
          return dispatch(options);
        };
        await runWithRunEventSink(
          (event) => {
            if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") observed = event;
          },
          () =>
            runWithMandatoryRunEventSink(sink, () =>
              generateText({
                model,
                messages: [{ role: "user", content: "Synthetic" }],
                providerOptions,
              })),
        );
      });
      assert(recorded);
      assertEquals(observed?.request?.providerOptions, undefined);
      assertEquals(order, ["persist", "dispatch"]);
    }
  });
});
