import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  _resetShimForTests,
  setGlobalTracerProvider,
  type Span,
  trace,
} from "#veryfront/observability/tracing/api-shim.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { ConversationMemory } from "#veryfront/agent/memory/index.ts";
import { resolveAgentModelTransport } from "#veryfront/agent/runtime/model-transport.ts";
import { registerVeryfrontCloudModelFacts } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { prepareTracedAgentRuntimeStep } from "#veryfront/agent/runtime/agent-runtime-step.ts";

it("traces complete step preparation and its child phases on success and failure", async () => {
  const records: { name: string; parent?: Span; span: Span; ended: number }[] = [];
  try {
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan: (name, _options, context) => {
          const record = {
            name,
            parent: context ? trace.getSpan(context) : undefined,
            span: undefined as unknown as Span,
            ended: 0,
          };
          const span: Span = {
            setAttribute: () => span,
            setAttributes: () => span,
            setStatus: () => span,
            recordException: () => undefined,
            addEvent: () => span,
            end: () => {
              record.ended++;
            },
            spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
            updateName: () => undefined,
          };
          record.span = span;
          records.push(record);
          return span;
        },
        startActiveSpan: (() => {
          throw new Error("Unexpected active-span entry");
        }) as never,
      }),
    });
    for (const failure of [undefined, "state", "tools"] as const) {
      records.length = 0;
      const error = new Error("step preparation failed");
      const input: Parameters<typeof prepareTracedAgentRuntimeStep>[0] = {
        agentId: "test",
        activeSkillToolAvailability: undefined,
        allowedRemoteToolNames: undefined,
        config: { model: "auto", system: "Base", tools: false, skills: false },
        forwardedRemoteToolDefinitions: undefined,
        getAvailableTools: () => failure === "tools" ? Promise.reject(error) : Promise.resolve([]),
        supportsToolCalling: true,
        messages: [],
        mode: "stream",
        remoteToolSources: undefined,
        resolveRuntimeState: () =>
          failure === "state" ? Promise.reject(error) : Promise.resolve({ systemPrompt: "Base" }),
        runtimeContext: undefined,
        step: 0,
        systemPrompt: "Base",
        toolContextBase: undefined,
      };
      if (failure) {
        assertStrictEquals(
          await assertRejects(() =>
            withSpan("test.step", () => prepareTracedAgentRuntimeStep(input))
          ),
          error,
        );
      } else {
        assertEquals(
          (await withSpan("test.step", () => prepareTracedAgentRuntimeStep(input))).tools,
          [],
        );
      }
      assertEquals(
        records.map((record) => record.name),
        failure === "state"
          ? ["test.step", "chat.prepareStep", "chat.resolveStepState"]
          : ["test.step", "chat.prepareStep", "chat.resolveStepState", "chat.loadStepTools"],
      );
      assertEquals(records.every((record) => record.ended === 1), true);
      assertStrictEquals(records[1]!.parent, records[0]!.span);
      for (const child of records.slice(2)) assertStrictEquals(child.parent, records[1]!.span);
      if (!failure) {
        records.length = 0;
        await withSpan("test.step", () =>
          prepareTracedAgentRuntimeStep({
            ...input,
            supportsToolCalling: false,
            getAvailableTools: () => {
              throw new Error("Tool loading disabled");
            },
          }));
        assertEquals(records.map((record) => record.name), [
          "test.step",
          "chat.prepareStep",
          "chat.resolveStepState",
        ]);
        assertEquals(records.every((record) => record.ended === 1), true);
      }
    }
    for (const failure of [undefined, "hook", "prepare", "prepare-sync"] as const) {
      records.length = 0;
      const error = new Error("transport setup failed");
      const calls: string[] = [];
      const model = scriptedModel([{ text: "OK" }], { only: "stream" });
      model.prepare = () => {
        calls.push("prepare");
        if (failure === "prepare-sync") throw error;
        return failure === "prepare" ? Promise.reject(error) : Promise.resolve();
      };
      registerVeryfrontCloudModelFacts(model, () => ({
        provider: "openai",
        surface: "openai",
        native: true,
        transportPlan: { transport: "responses", pinned: true },
      }));
      const resolve = () =>
        withSpan("test.transport", () =>
          resolveAgentModelTransport({
            agentId: "transport-tracing",
            config: {
              model: "hosted/preflight",
              resolveModelTransport: () => {
                calls.push("hook");
                return failure === "hook" ? Promise.reject(error) : Promise.resolve({ model });
              },
            },
            mode: "stream",
            context: undefined,
            modelOverride: undefined,
          }));
      if (failure === "hook" || failure === "prepare-sync") {
        assertStrictEquals(await assertRejects(resolve), error);
      } else {
        // Preparation errors remain deferred to the provider call, as before.
        assertStrictEquals((await resolve()).languageModel, model);
      }
      assertEquals(calls, failure === "hook" ? ["hook"] : ["hook", "prepare"]);
      assertEquals(
        records.map((record) => record.name),
        failure === "hook"
          ? ["test.transport", "chat.resolveModelTransportHook"]
          : ["test.transport", "chat.resolveModelTransportHook", "chat.prepareModel"],
      );
      assertEquals(records.every((record) => record.ended === 1), true);
      for (const child of records.slice(1)) assertStrictEquals(child.parent, records[0]!.span);
      assertEquals(model.callCount, 0);
    }
    for (const failure of [undefined, "model", "system", "memory"] as const) {
      records.length = 0;
      const error = new Error("stream preflight failed");
      const model = scriptedModel([{ text: "OK" }], { only: "stream" });
      const assistant = agent({
        id: `preflight-${failure ?? "success"}`,
        model: "hosted/preflight",
        tools: false,
        skills: false,
        maxSteps: 1,
        memory: { type: "conversation" },
        system: () => failure === "system" ? Promise.reject(error) : Promise.resolve("Base"),
        resolveModelTransport: () =>
          failure === "model" ? Promise.reject(error) : Promise.resolve({ model }),
      });
      const getMessages = ConversationMemory.prototype.getMessages;
      if (failure === "memory") {
        ConversationMemory.prototype.getMessages = () => Promise.reject(error);
      }
      try {
        if (failure) {
          assertStrictEquals(
            await assertRejects(() => assistant.stream({ input: "Hello" })),
            error,
          );
          assertEquals(model.callCount, 0);
        } else {
          const response = await assistant.stream({ input: "Hello" });
          await response.toDataStreamResponse().text();
          assertEquals(model.callCount, 1);
        }
      } finally {
        ConversationMemory.prototype.getMessages = getMessages;
      }
      const expected = [
        "chat.resolveModelTransport",
        "chat.resolveSystemPrompt",
        "chat.ensureModelReady",
        "chat.restoreInputReplayMetadata",
        "chat.probeMemory",
      ];
      const phases = records.filter((record) => expected.includes(record.name));
      let count = expected.length;
      if (failure === "model") count = 1;
      if (failure === "system") count = 2;
      assertEquals(phases.map((record) => record.name), expected.slice(0, count));
      for (const phase of phases) {
        assertEquals(phase.ended, 1);
        assertStrictEquals(
          phase.parent,
          records.find((r) => r.name === "agent.factory.stream")!.span,
        );
      }
    }
  } finally {
    _resetShimForTests();
  }
});
