import { keepWholeStructuredOutput } from "../output-schema.ts";
import "#veryfront/schemas/_test-setup.ts";
/**
 * Composition globalThis hardening tests
 *
 * Verifies that the globalThis bridge properties (__vfGetAgent,
 * __vfRegisterAgent, __vfGetAllAgentIds) are non-writable,
 * non-enumerable, and non-configurable.
 *
 * @module agent/composition/composition.test
 */

import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import {
  type ApplicationInferenceAdmission,
  runWithApplicationInferenceAdmission,
} from "../runtime/application-inference-admission.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type Agent,
  type AgentResponse,
  type AgentStreamInput,
  type AgentStreamResult,
} from "../types.ts";
import type { ToolExecutionContext } from "#veryfront/tool";

// Side-effect import: registers the globalThis bridges
import { withLocalChildExecution } from "./local-child-execution.ts";
import { DurableRunEventPersistenceError } from "../conversation/private-run-event.ts";
import { AgentRuntime } from "../runtime/index.ts";
import { scriptedModel } from "../runtime/model-runtime.test-helpers.ts";
import {
  agentAsTool,
  agentRegistry,
  createWorkflow,
  getAgentsAsTools,
  registerAgent,
} from "./composition.ts";
import { createInvokeAgentTool } from "../runtime/agent-delegation.ts";
import { parseInvokeAgentStreamValue } from "#veryfront/chat/invoke-agent-stream.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  readInheritedLocalChildResult,
  runInheritedLocalAgent,
  terminalAgentOutput,
} from "./inherited-local-agent.ts";

const BRIDGE_KEYS = ["__vfGetAgent", "__vfRegisterAgent", "__vfGetAllAgentIds"] as const;

type AgentGenerateFixture = (input: Parameters<Agent["generate"]>[0]) => Promise<AgentResponse>;

function createGenerateStub(generate: AgentGenerateFixture): Agent["generate"] {
  return (async (input: Parameters<Agent["generate"]>[0]) => {
    return await generate(input);
  }) as Agent["generate"];
}

describe("globalThis agent registry bridges", () => {
  it("should tolerate repeated module evaluation", async () => {
    await import("./composition.ts?duplicate-agent-bridge-test");
  });

  it("should delegate duplicate module registry reads to the existing bridge", async () => {
    const id = "duplicate-bridge-agent";
    const agent = createMinimalAgent(id);

    registerAgent(id, agent);
    try {
      const duplicate = await import("./composition.ts?duplicate-agent-bridge-delegation-test");

      assertEquals(duplicate.getAgent(id), agent);
      assertEquals(duplicate.getAllAgentIds().includes(id), true);
      const snapshot = duplicate.getAllAgents();
      assertStrictEquals(snapshot.get(id), agent);
      snapshot.delete(id);
      assertStrictEquals(duplicate.getAgent(id), agent);
    } finally {
      agentRegistry.delete(id);
    }
  });

  for (const key of BRIDGE_KEYS) {
    describe(key, () => {
      it("should be defined on globalThis", () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        assertEquals(descriptor !== undefined, true, `${key} should exist on globalThis`);
        assertEquals(typeof descriptor!.value, "function", `${key} should be a function`);
      });

      it("should be non-writable", () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)!;
        assertEquals(descriptor.writable, false, `${key} should not be writable`);
      });

      it("should be non-enumerable", () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)!;
        assertEquals(descriptor.enumerable, false, `${key} should not be enumerable`);
      });

      it("should be non-configurable", () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)!;
        assertEquals(descriptor.configurable, false, `${key} should not be configurable`);
      });

      it("should throw on assignment in strict mode", () => {
        assertThrows(
          () => {
            "use strict";
            (globalThis as Record<string, unknown>)[key] = () => {};
          },
          TypeError,
        );
      });

      it("should not appear in Object.keys(globalThis)", () => {
        const keys = Object.keys(globalThis);
        assertEquals(keys.includes(key), false, `${key} should not be enumerable`);
      });

      it("should not be deletable", () => {
        assertThrows(
          () => {
            "use strict";
            delete (globalThis as Record<string, unknown>)[key];
          },
          TypeError,
        );
      });

      it("should not be reconfigurable", () => {
        assertThrows(
          () => {
            Object.defineProperty(globalThis, key, { value: () => {} });
          },
          TypeError,
        );
      });
    });
  }
});

function createMinimalAgent(id: string): Agent {
  const response: AgentResponse = {
    text: "ok",
    messages: [],
    toolCalls: [],
    status: "completed",
  };

  return {
    id,
    config: {
      model: "anthropic/claude-sonnet-4-6",
      system: "Test agent",
    },
    generate: createGenerateStub(async () => response),
    async stream(input): Promise<AgentStreamResult> {
      input.onFinish?.(response);
      return {
        toDataStreamResponse() {
          return new Response("data: {}\n\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      };
    },
    respond: () => Promise.resolve(new Response(null)),
    getMemory() {
      throw new Error("not used");
    },
    getMemoryStats: () =>
      Promise.resolve({
        totalMessages: 0,
        estimatedTokens: 0,
        type: "test",
      }),
    clearMemory: () => Promise.resolve(),
  };
}

describe("agentAsTool", () => {
  it("uses a stateless agent's custom stream for tool calls", async () => {
    const { createEphemeralAgent } = await import("../factory.ts");
    const child = createEphemeralAgent({
      system: "Process a work item.",
      model: "custom/child",
      resolveModelTransport: () => {
        throw new Error("Expected the custom stream");
      },
    });
    child.stream = createMinimalAgent("custom").stream;
    const result = await agentAsTool(child, "Process item").execute({ input: "Item A" });
    assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
  });

  it("keeps configured instance memory separate from tool invocation state", async () => {
    const { createEphemeralAgent } = await import("../factory.ts");
    const model = scriptedModel([{ text: "Complete" }, { text: "Complete" }], { only: "stream" });
    const child = createEphemeralAgent({
      system: "Process a work item.",
      model: "custom/child",
      resolveModelTransport: () => ({ model }),
      memory: { type: "conversation" },
    });
    const tool = agentAsTool(child, "Process item");
    for (const input of ["Item A", "Item B"]) {
      const result = await tool.execute({ input });
      assertEquals(result.status, "completed");
    }
    const inputs = model.calls.map(({ prompt }) =>
      prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
          : []
      )
    );
    assertEquals(inputs, [["Item A"], ["Item B"]]);
    assertEquals((await child.getMemoryStats()).totalMessages, 0);
  });
  it("streams a local tool result and final child text after a stop-finished preamble", async () => {
    const { createEphemeralAgent } = await import("../factory.ts");
    const { tool } = await import("#veryfront/tool");
    let executions = 0;
    const model = scriptedModel([
      {
        parts: [
          { type: "text-delta", text: "Checking the demo record." },
          { type: "tool-call", toolCallId: "inspect", toolName: "inspect_record", input: {} },
          { type: "finish", finishReason: "stop" },
        ],
      },
      { text: "The demo record is valid.", finishReason: "stop" },
    ], { only: "stream", provider: "custom", modelId: "custom/child-stop" });
    const child = createEphemeralAgent({
      id: "child-stop",
      system: "Inspect the synthetic demo record.",
      model: "custom/child-stop",
      resolveModelTransport: () => ({ model }),
      maxSteps: 3,
      tools: {
        inspect_record: tool({
          id: "inspect_record",
          description: "Inspect a synthetic record",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executions++;
            return Promise.resolve({ valid: true });
          },
        }),
      },
    });
    const events: Array<Record<string, unknown>> = [];
    const result = await agentAsTool(child, "Inspect", { publishChildStream: true }).execute(
      { input: "Check the record" },
      {
        toolCallId: "parent",
        publishDataEvent: (event) => {
          const value = parseInvokeAgentStreamValue(event.value);
          if (value) events.push(value.event);
        },
      },
    );
    assertEquals(executions, 1);
    assertEquals(result.status, "completed");
    assertStringIncludes(result.text, "The demo record is valid.");
    assertEquals(
      events.filter((event) => event.type === "tool-output-available").map((event) => event.output),
      [{ valid: true }],
    );
    assertStringIncludes(
      events.filter((event) => event.type === "text-delta").map((event) => event.delta).join(""),
      "The demo record is valid.",
    );
  });

  for (const sibling of ["provider", "incomplete"] as const) {
    it(`terminalizes a committed local call blocked by an unresolved ${sibling} sibling`, async () => {
      const { createEphemeralAgent } = await import("../factory.ts");
      const { tool } = await import("#veryfront/tool");
      let executions = 0;
      const model = scriptedModel([{
        parts: [
          ...(sibling === "provider"
            ? [{
              type: "tool-call" as const,
              toolCallId: "search",
              toolName: `blocked_${sibling}_search`,
              input: {},
              providerExecuted: true,
            }]
            : [
              {
                type: "tool-input-start" as const,
                id: "search",
                toolName: `blocked_${sibling}_search`,
              },
              { type: "tool-input-delta" as const, id: "search", delta: '{"query":' },
            ]),
          {
            type: "tool-call",
            toolCallId: "inspect",
            toolName: `inspect_blocked_${sibling}_record`,
            input: { record: "demo" },
          },
          { type: "finish", finishReason: "stop" },
        ],
      }], { only: "stream", provider: "custom", modelId: "custom/blocked-child" });
      const child = createEphemeralAgent({
        id: "blocked-child",
        system: "Inspect the demo record.",
        model: "custom/blocked-child",
        resolveModelTransport: () => ({ model }),
        maxSteps: 1,
        tools: {
          [`blocked_${sibling}_search`]: tool({
            id: `blocked_${sibling}_search`,
            description: "Provider search",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => {
              throw new Error("Provider call must not execute locally");
            },
          }),
          [`inspect_blocked_${sibling}_record`]: tool({
            id: `inspect_blocked_${sibling}_record`,
            description: "Inspect a record",
            inputSchema: defineSchema((v) => v.object({ record: v.string() }))(),
            execute: () => {
              executions++;
              return { valid: true };
            },
          }),
        },
      });
      let response: AgentResponse | undefined;
      const stream = await child.stream({
        input: "Inspect the record",
        onFinish: (value) => {
          response = value;
        },
      });
      const wire = await stream.toDataStreamResponse().text();
      assertEquals(executions, 0);
      assertEquals(model.callCount, 1);
      assertStringIncludes(wire, '"type":"tool-output-error","toolCallId":"inspect"');
      const parts = response!.messages.flatMap((message) => message.parts);
      const call = parts.find((part) => "toolCallId" in part && part.toolCallId === "inspect");
      assertEquals(call && "args" in call ? call.args : undefined, {
        record: "demo",
      });
      const result = parts.find((part) =>
        part.type === "tool-result" && part.toolCallId === "inspect"
      );
      assertEquals(result !== undefined, true);
      assertStringIncludes(JSON.stringify(result), "Tool execution skipped");
      if (sibling === "provider") {
        assertEquals(
          parts.some((part) => part.type === "tool-result" && part.toolCallId === "search"),
          false,
        );
      }
    });
  }

  for (const selection of ["all tools", "delegates"] as const) {
    it(`preserves connected child ${selection} when binding its model runtime`, async () => {
      const child = createMinimalAgent(`connected-${selection.replaceAll(" ", "-")}`);
      child.config.model = "veryfront-cloud/openai/gpt-test";
      if (selection === "all tools") child.config.tools = true;
      else child.config.delegates = [];
      const model = scriptedModel([{ text: "connected child", finishReason: "stop" }], {
        only: "stream",
        provider: "custom",
        modelId: "custom/connected-child",
      });
      const result = await withLocalChildExecution(
        (invocation) => invocation.execute({ resolveModelRuntime: () => model }),
        () => agentAsTool(child, "Connected child").execute({ input: "hello" }),
      );
      assertEquals(result.text, "connected child");
      assertEquals(result.status, "completed");
    });
  }
  it("keeps local child streams independent of managed admission", async () => {
    const child = createMinimalAgent("local-child");
    child.config.model = "local/synthetic";
    let admissions = 0;
    const result = await runWithApplicationInferenceAdmission(
      () => {
        admissions++;
        return Promise.reject(new Error("Managed admission must not be used"));
      },
      () => agentAsTool(child, "Local child").execute({ input: "hello" }),
    );
    assertEquals(admissions, 0);
    assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
  });
  it("fails closed when delegated managed admission is cancelled before it resolves", async () => {
    const child = createMinimalAgent("managed-cancelled-child");
    child.config.model = "admitted-alias";
    let streamCalls = 0;
    child.stream = () => {
      streamCalls += 1;
      throw new Error("original child stream must not run after admission cancellation");
    };
    const admissionStarted = Promise.withResolvers<void>();
    const releaseAdmission = Promise.withResolvers<ApplicationInferenceAdmission>();
    const finalizations: string[] = [];
    const controller = new AbortController();

    const execution = runWithApplicationInferenceAdmission(
      () => {
        admissionStarted.resolve();
        return releaseAdmission.promise;
      },
      () =>
        agentAsTool(child, "Managed child").execute(
          { input: "hello" },
          { abortSignal: controller.signal } as ToolExecutionContext,
        ),
      controller.signal,
    );

    await admissionStarted.promise;
    controller.abort(new Error("request aborted"));
    releaseAdmission.resolve({
      runId: "550e8400-e29b-41d4-a716-446655440020",
      inferenceToken: "vf_inference_private_delegate_cancelled",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      finalize: (status) => {
        finalizations.push(status);
      },
    });

    await assertRejects(() => execution, Error, "request aborted");
    assertEquals(streamCalls, 0);
    assertEquals(finalizations, ["cancelled"]);
  });

  it("fails closed when delegated managed admission scope is revoked before the child aborts", async () => {
    const child = createMinimalAgent("managed-revoked-child");
    child.config.model = "admitted-alias";
    let streamCalls = 0;
    child.stream = () => {
      streamCalls += 1;
      throw new Error("original child stream must not run after admission revocation");
    };
    const admissionStarted = Promise.withResolvers<void>();
    const releaseAdmission = Promise.withResolvers<ApplicationInferenceAdmission>();
    const finalizations: string[] = [];
    const scopeController = new AbortController();
    const childController = new AbortController();

    const execution = runWithApplicationInferenceAdmission(
      () => {
        admissionStarted.resolve();
        return releaseAdmission.promise;
      },
      () =>
        agentAsTool(child, "Managed child").execute(
          { input: "hello" },
          { abortSignal: childController.signal } as ToolExecutionContext,
        ),
      scopeController.signal,
    );

    await admissionStarted.promise;
    scopeController.abort(new DOMException("admission revoked", "AbortError"));
    releaseAdmission.resolve({
      runId: "550e8400-e29b-41d4-a716-446655440021",
      inferenceToken: "vf_inference_private_delegate_revoked",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      finalize: (status) => {
        finalizations.push(status);
      },
    });

    await assertRejects(
      () => execution,
      Error,
      "Application inference admission was cancelled",
    );
    assertEquals(childController.signal.aborted, false);
    assertEquals(streamCalls, 0);
    assertEquals(finalizations, ["cancelled"]);
  });

  it("executes child agents through the streaming path", async () => {
    let generated = false;
    let streamedInput: string | undefined;
    let streamedAbortSignal: AbortSignal | undefined;

    const childResponse: AgentResponse = {
      text: "streamed child result",
      messages: [],
      toolCalls: [],
      status: "completed",
    };

    const childAgent: Agent = {
      id: "child",
      config: {
        model: "anthropic/claude-sonnet-4-6",
        system: "Child agent",
      },
      generate: createGenerateStub(async () => {
        generated = true;
        return childResponse;
      }),
      async stream(input): Promise<AgentStreamResult> {
        streamedInput = input.input;
        streamedAbortSignal = input.signal;
        input.onFinish?.(childResponse);
        return {
          toDataStreamResponse() {
            return new Response("data: {}\n\n", {
              headers: { "Content-Type": "text/event-stream" },
            });
          },
        };
      },
      respond: () => Promise.resolve(new Response(null)),
      getMemory() {
        throw new Error("not used");
      },
      getMemoryStats: () =>
        Promise.resolve({
          totalMessages: 0,
          estimatedTokens: 0,
          type: "test",
        }),
      clearMemory: () => Promise.resolve(),
    };

    const tool = agentAsTool(childAgent, "Review with child agent");
    const controller = new AbortController();
    const result = await tool.execute(
      { input: "Review article 30" },
      {
        signal: controller.signal,
        abortSignal: controller.signal,
      } as ToolExecutionContext,
    );

    assertEquals(generated, false);
    assertEquals(streamedInput, "Review article 30");
    assertStrictEquals(
      streamedAbortSignal,
      controller.signal,
      "the parent tool signal must reach the child agent stream unchanged",
    );
    assertEquals(result, {
      text: "streamed child result",
      toolCalls: 0,
      status: "completed",
    });

    controller.abort();
    assertEquals(
      streamedAbortSignal?.aborted,
      true,
      "aborting the parent run must abort the child stream signal",
    );
  });

  // A delegating agent receives the child's accepted value: the parsed object
  // when the child declares an outputSchema.
  it("returns the child's structured object alongside its text", async () => {
    const childAgent = createMinimalAgent("classifier");
    childAgent.config.outputSchema = {
      type: "object",
      properties: { category: { type: "string" }, confidence: { type: "number" } },
      required: ["category", "confidence"],
    };
    const object = { category: "billing", confidence: 0.93 };
    childAgent.stream = (input): Promise<AgentStreamResult> => {
      input.onFinish?.({
        text: JSON.stringify(object),
        object,
        messages: [],
        toolCalls: [],
        status: "completed",
      });
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
        },
      });
    };

    const result = await agentAsTool(childAgent, "Classify the ticket").execute(
      { input: "I was charged twice." },
      {} as ToolExecutionContext,
    );

    assertEquals(result, {
      text: JSON.stringify(object),
      data: object,
      object,
      toolCalls: 0,
      status: "completed",
    });
  });

  it("passes an explicit null object through instead of dropping it", async () => {
    const childAgent = createMinimalAgent("nullable");
    childAgent.config.outputSchema = { type: ["object", "null"] };
    childAgent.stream = (input): Promise<AgentStreamResult> => {
      input.onFinish?.({
        text: "null",
        object: null,
        messages: [],
        toolCalls: [],
        status: "completed",
      });
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
        },
      });
    };

    const result = await agentAsTool(childAgent, "Nullable").execute(
      { input: "Anything?" },
      {} as ToolExecutionContext,
    );

    assertEquals(result, {
      text: "null",
      data: null,
      object: null,
      toolCalls: 0,
      status: "completed",
    });
  });

  it("keeps a parsed undefined object from a schema transform", async () => {
    const childAgent = createMinimalAgent("discarding");
    childAgent.config.outputSchema = { type: "object" };
    childAgent.stream = (input): Promise<AgentStreamResult> => {
      input.onFinish?.({
        text: '{"city":"Berlin"}',
        object: undefined,
        messages: [],
        toolCalls: [],
        status: "completed",
      });
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
        },
      });
    };

    const result = await agentAsTool(childAgent, "Discarding").execute(
      { input: "Berlin?" },
      {} as ToolExecutionContext,
    );

    assertEquals(Object.hasOwn(result, "object"), true);
    assertEquals(result, {
      text: '{"city":"Berlin"}',
      data: undefined,
      object: undefined,
      toolCalls: 0,
      status: "completed",
    });
  });

  it("returns no object key for a child without an outputSchema", async () => {
    const result = await agentAsTool(createMinimalAgent("writer"), "Write").execute(
      { input: "Describe the room." },
      {} as ToolExecutionContext,
    );

    assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
  });

  it("stores a whole structured result only when marked and within the run's output limit", () => {
    const stored = (text: string, data: unknown, whole = false) => {
      const output = { text, data, object: data, toolCalls: 0, status: "completed" };
      return terminalAgentOutput(whole ? keepWholeStructuredOutput(output) : output);
    };
    const isExcerpt = (output: unknown) =>
      typeof output === "object" && output !== null && "captureStatus" in output;
    const long = { ids: Array.from({ length: 300 }, (_, index) => index) };

    assertEquals(isExcerpt(stored("{}", long)), true);
    assertEquals(stored("{}", long, true), long);
    assertEquals(stored("{}", { ok: true }, true), { ok: true });
    // The run stores the text and the value together in at most 1 MiB of JSON.
    const envelope = new TextEncoder().encode(JSON.stringify({ text: "", data: long })).length;
    const room = 1024 * 1024 - envelope;
    assertEquals(stored("x".repeat(room - 100), long, true), long);
    assertEquals(isExcerpt(stored("x".repeat(room + 1), long, true)), true);
  });

  it("never stores a changed copy of a marked structured result", () => {
    const missing = { captureStatus: "partial", reasons: ["not_stored_whole"], value: null };
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    for (
      const data of [
        { at: new Date(0) },
        sparse,
        { ok: true, [Symbol("hidden")]: 1 },
        Object.defineProperty({ ok: true }, "hidden", { value: 1, enumerable: false }),
        { text: "x".repeat(600 * 1024) },
      ]
    ) {
      const text = "text" in data ? JSON.stringify(data) : "{}";
      const output = { text, data, object: data, toolCalls: 0, status: "completed" };
      assertEquals(terminalAgentOutput(keepWholeStructuredOutput(output)), missing);
    }
    // An agent object can leave out fields that the framework's own agents always return.
    for (const fields of [{ status: "completed" }, { status: "idle", toolCalls: [] }]) {
      const output = { text: '{"a":1}', data: { a: 1 }, object: { a: 1 }, ...fields };
      assertEquals(terminalAgentOutput(keepWholeStructuredOutput(output)), { a: 1 });
      assertEquals(terminalAgentOutput({ ...output }), output);
    }
  });

  it("snapshots an explicit undefined structured result for inherited persistence", () => {
    assertEquals(
      terminalAgentOutput({
        text: '{"city":"Berlin"}',
        data: undefined,
        object: undefined,
        toolCalls: 0,
        status: "completed",
      }),
      {
        captureStatus: "unsupported",
        reasons: ["unsupported_undefined"],
        value: "[unsupported undefined]",
      },
    );
  });

  for (
    const data of [
      false,
      { category: "billing" },
      { text: "business" },
      { data: { id: 1 } },
      { object: 42 },
    ]
  ) {
    it(`restores canonical structured replay ${JSON.stringify(data)}`, async () => {
      const result = await runInheritedLocalAgent(
        {
          terminalReceipt: {
            status: "completed",
            output: { data },
            outputFormat: "text-data-v1",
          },
        },
        { projectId: "project", apiUrl: "https://api.example.test", fetch },
        () => {
          throw new Error("must not execute");
        },
      );

      assertEquals(result, {
        success: true,
        output: {
          text: JSON.stringify(data),
          data,
          object: data,
          status: "completed",
        },
        executionTime: 0,
      });
    });
  }

  it("restores a canonical text-only replay without inventing structured data", async () => {
    const result = await runInheritedLocalAgent(
      {
        terminalReceipt: {
          status: "completed",
          output: { text: "done" },
          outputFormat: "text-data-v1",
        },
      },
      { projectId: "project", apiUrl: "https://api.example.test", fetch },
      () => {
        throw new Error("must not execute");
      },
    );

    assertEquals(result, {
      success: true,
      output: { text: "done", status: "completed" },
      executionTime: 0,
    });
    assertEquals(Object.hasOwn(result.output as object, "toolCalls"), false);
  });

  it("restores an explicit canonical no-value replay without structured aliases", async () => {
    const result = await runInheritedLocalAgent(
      {
        terminalReceipt: {
          status: "completed",
          output: null,
          outputFormat: "text-data-v1",
        },
      },
      { projectId: "project", apiUrl: "https://api.example.test", fetch },
      () => {
        throw new Error("must not execute");
      },
    );

    assertEquals(result, {
      success: true,
      output: { text: "", status: "completed" },
      executionTime: 0,
    });
  });

  it("rejects unknown fields in a marked canonical output envelope", async () => {
    await assertRejects(
      () =>
        runInheritedLocalAgent(
          {
            terminalReceipt: {
              status: "completed",
              output: { text: "done", status: "completed" },
              outputFormat: "text-data-v1",
            },
          },
          { projectId: "project", apiUrl: "https://api.example.test", fetch },
          () => {
            throw new Error("must not execute");
          },
        ),
      Error,
      "Stored local child result is invalid",
    );
  });

  it("restores an unmarked legacy agent response without interpreting business keys", async () => {
    const result = await runInheritedLocalAgent(
      {
        terminalReceipt: {
          status: "completed",
          output: {
            text: "stored",
            data: { selected_count: 1 },
            object: { selected_count: 1 },
            toolCalls: 2,
            status: "completed",
          },
        },
      },
      { projectId: "project", apiUrl: "https://api.example.test", fetch },
      () => {
        throw new Error("must not execute");
      },
    );

    assertEquals(result, {
      success: true,
      output: {
        text: "stored",
        data: { selected_count: 1 },
        object: { selected_count: 1 },
        toolCalls: 2,
        status: "completed",
      },
      executionTime: 0,
    });
  });

  for (const stored of [{ text: "stored" }, { data: { id: 1 } }, { object: 42 }]) {
    it(`returns unmarked legacy output unchanged ${JSON.stringify(stored)}`, async () => {
      const result = await runInheritedLocalAgent(
        { terminalReceipt: { status: "completed", output: stored } },
        { projectId: "project", apiUrl: "https://api.example.test", fetch },
        () => {
          throw new Error("must not execute");
        },
      );

      assertEquals(result, { success: true, output: stored, executionTime: 0 });
    });
  }

  for (const stored of [{ text: "stored" }, { data: { id: 1 } }, { object: 42 }]) {
    it(`rejects bare business output at the SDK result boundary ${JSON.stringify(stored)}`, () => {
      assertThrows(
        () => readInheritedLocalChildResult(stored),
        Error,
        "Stored local child result is invalid",
      );
    });
  }

  it("ignores an object value the child response only inherits", async () => {
    const childAgent = createMinimalAgent("writer");
    childAgent.stream = (input): Promise<AgentStreamResult> => {
      const inherited: AgentResponse = Object.assign(
        Object.create({ object: { injected: true } }) as AgentResponse,
        { text: "ok", messages: [], toolCalls: [], status: "completed" as const },
      );
      input.onFinish?.(inherited);
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
        },
      });
    };

    const result = await agentAsTool(childAgent, "Write").execute(
      { input: "Describe the room." },
      {} as ToolExecutionContext,
    );

    assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
  });

  for (const data of [false, 0, "", null, { selected_count: 1 }]) {
    it(`preserves structured child output ${JSON.stringify(data)}`, async () => {
      const child = createMinimalAgent("structured-child");
      child.stream = (input) => {
        input.onFinish?.({
          text: JSON.stringify(data),
          messages: [],
          toolCalls: [],
          status: "completed",
          object: data,
        });
        return Promise.resolve({ toDataStreamResponse: () => new Response("data: {}\n\n") });
      };
      const result = await agentAsTool(child, "Read structured output").execute({ input: "Read" });
      assertEquals(result, {
        text: JSON.stringify(data),
        data,
        object: data,
        status: "completed",
        toolCalls: 0,
      });
    });
  }

  it("preserves a data-only child response", async () => {
    const child = createMinimalAgent("data-only");
    child.stream = (input) => {
      input.onFinish?.({
        text: "false",
        data: false,
        messages: [],
        toolCalls: [],
        status: "completed",
      });
      return Promise.resolve({ toDataStreamResponse: () => new Response("data: {}\n\n") });
    };
    assertEquals(await agentAsTool(child, "Read").execute({ input: "Read" }), {
      text: "false",
      data: false,
      object: false,
      toolCalls: 0,
      status: "completed",
    });
  });

  it("preserves the child stream error when no final response is produced", async () => {
    const childAgent = createMinimalAgent("failing-child");
    childAgent.stream = () =>
      Promise.resolve({
        toDataStreamResponse() {
          return new Response(
            'data: {"type":"error","error":"Veryfront API MCP is unavailable"}\n\n',
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      });

    const tool = agentAsTool(childAgent, "Run failing child agent");

    await assertRejects(
      () => tool.execute({ input: "Process the inbox" }),
      Error,
      "Veryfront API MCP is unavailable",
    );
  });

  it("observes generated-turn finish metadata from a custom provider", async () => {
    const model = scriptedModel([{ text: "generated answer", finishReason: "stop" }], {
      only: "generate",
      provider: "custom",
      modelId: "custom/generated-turn-observer",
      usage: {
        inputTokens: 2,
        outputTokens: 3,
        totalTokens: 5,
        reasoningTokens: 1,
        usageCaptureStatus: "complete",
      },
    });
    const runtime = new AgentRuntime("generated-turn-observer", {
      model: "custom/generated-turn-observer",
      system: "Synthetic instructions",
      maxSteps: 1,
      resolveModelTransport: () => ({ model }),
    });
    const observed: unknown[] = [];

    const response = await withLocalChildExecution(
      () => Promise.reject(new Error("local child dispatch should not run")),
      () => runtime.generate("Synthetic input"),
      (event) => {
        observed.push(event);
        return Promise.resolve();
      },
    );

    assertEquals(response.text, "generated answer");
    assertEquals(observed.map((event) => (event as { type?: string }).type), [
      "message-start",
      "text-start",
      "text-delta",
      "text-end",
      "message-finish",
    ]);
    const finish = observed.at(-1) as Record<string, unknown>;
    assertEquals(finish.finishReason, "stop");
    assertEquals(finish.totalUsage, {
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
      reasoningTokens: 1,
      usageCaptureStatus: "complete",
    });
  });

  it("observes parsed outputSchema objects in generated-turn finish metadata", async () => {
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const model = scriptedModel([{ text: '{"title":"Done","count":2}', finishReason: "stop" }], {
      only: "generate",
      provider: "custom",
      modelId: "custom/generated-turn-observer-structured",
    });
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const runtime = new AgentRuntime("generated-turn-observer-structured", {
      model: "custom/generated-turn-observer-structured",
      system: "Synthetic instructions",
      maxSteps: 1,
      outputSchema,
      resolveModelTransport: () => ({ model }),
    });
    const observed: unknown[] = [];

    const response = await withLocalChildExecution(
      () => Promise.reject(new Error("local child dispatch should not run")),
      () => runtime.generate("Synthetic input"),
      (event) => {
        observed.push(event);
        return Promise.resolve();
      },
    );

    assertEquals(response.object, { title: "Done", count: 2 });
    const finish = observed.at(-1) as Record<string, unknown>;
    assertEquals(finish.type, "message-finish");
    assertEquals(finish.object, { title: "Done", count: 2 });
  });

  it("observes raw generated-turn finish metadata and a sanitized error before rethrowing outputSchema parse errors", async () => {
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const model = scriptedModel(
      [{ text: '{"title":"Wrong","count":"two"}', finishReason: "stop" }],
      {
        only: "generate",
        provider: "custom",
        modelId: "custom/generated-turn-observer-invalid-structured",
        usage: {
          inputTokens: 4,
          outputTokens: 6,
          totalTokens: 10,
          usageCaptureStatus: "complete",
        },
      },
    );
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const runtime = new AgentRuntime("generated-turn-observer-invalid-structured", {
      model: "custom/generated-turn-observer-invalid-structured",
      system: "Synthetic instructions",
      maxSteps: 1,
      outputSchema,
      resolveModelTransport: () => ({ model }),
    });
    const observed: unknown[] = [];

    const error = await withLocalChildExecution(
      () => Promise.reject(new Error("local child dispatch should not run")),
      async () => {
        try {
          await runtime.generate("Synthetic input");
        } catch (caught) {
          return caught;
        }
        throw new Error("expected outputSchema parse failure");
      },
      (event) => {
        observed.push(event);
        return Promise.resolve();
      },
    );

    assertStrictEquals(error instanceof Error, true);
    assertStringIncludes((error as Error).message, "failed outputSchema validation");
    assertEquals(observed.map((event) => (event as { type?: string }).type), [
      "message-start",
      "text-start",
      "text-delta",
      "text-end",
      "message-finish",
      "error",
    ]);
    const finish = observed.at(-2) as Record<string, unknown>;
    assertEquals(finish.finishReason, "stop");
    assertEquals(finish.totalUsage, {
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      usageCaptureStatus: "complete",
    });
    assertEquals(Object.hasOwn(finish, "object"), false);
    assertEquals(
      observed.filter((event) => (event as { type?: string }).type === "error").length,
      1,
    );
    const errorEvent = observed.at(-1) as Record<string, unknown>;
    assertEquals(errorEvent.type, "error");
    assertStringIncludes(String(errorEvent.error), "failed outputSchema validation");
    assertEquals(Object.hasOwn(errorEvent, "object"), false);
    assertEquals(Object.hasOwn(errorEvent, "totalUsage"), false);
  });

  it("propagates observer failures during outputSchema rejection handling", async () => {
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const model = scriptedModel(
      [{ text: '{"title":"Wrong","count":"two"}', finishReason: "stop" }],
      {
        only: "generate",
        provider: "custom",
        modelId: "custom/generated-turn-observer-rejects-invalid-structured",
      },
    );
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const runtime = new AgentRuntime("generated-turn-observer-rejects-invalid-structured", {
      model: "custom/generated-turn-observer-rejects-invalid-structured",
      system: "Synthetic instructions",
      maxSteps: 1,
      outputSchema,
      resolveModelTransport: () => ({ model }),
    });
    const observerFailure = new Error("observer rejected synthetic schema failure event");
    const observed: unknown[] = [];

    const error = await withLocalChildExecution(
      () => Promise.reject(new Error("local child dispatch should not run")),
      async () => {
        try {
          await runtime.generate("Synthetic input");
        } catch (caught) {
          return caught;
        }
        throw new Error("expected outputSchema parse failure");
      },
      (event) => {
        observed.push(event);
        if ((event as { type?: string }).type === "error") return Promise.reject(observerFailure);
        return Promise.resolve();
      },
    );

    assertStrictEquals(error, observerFailure);
    assertEquals(observed.map((event) => (event as { type?: string }).type), [
      "message-start",
      "text-start",
      "text-delta",
      "text-end",
      "message-finish",
      "error",
    ]);
  });

  it("propagates durable observation failures during outputSchema rejection handling", async () => {
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const model = scriptedModel(
      [{ text: '{"title":"Wrong","count":"two"}', finishReason: "stop" }],
      {
        only: "generate",
        provider: "custom",
        modelId: "custom/generated-turn-observer-durable-rejects-invalid-structured",
      },
    );
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const runtime = new AgentRuntime("generated-turn-observer-durable-rejects-invalid-structured", {
      model: "custom/generated-turn-observer-durable-rejects-invalid-structured",
      system: "Synthetic instructions",
      maxSteps: 1,
      outputSchema,
      resolveModelTransport: () => ({ model }),
    });
    const durableFailure = new DurableRunEventPersistenceError(
      "durable generated-turn observation failed",
    );
    const observed: unknown[] = [];

    const error = await withLocalChildExecution(
      () => Promise.reject(new Error("local child dispatch should not run")),
      async () => {
        try {
          await runtime.generate("Synthetic input");
        } catch (caught) {
          return caught;
        }
        throw new Error("expected durable observation failure");
      },
      (event) => {
        observed.push(event);
        if ((event as { type?: string }).type === "message-finish") {
          return Promise.reject(durableFailure);
        }
        return Promise.resolve();
      },
    );

    assertStrictEquals(error, durableFailure);
    assertEquals(observed.map((event) => (event as { type?: string }).type), [
      "message-start",
      "text-start",
      "text-delta",
      "text-end",
      "message-finish",
    ]);
  });

  it("keeps the parent's signal out of the child's context, under both names", async () => {
    const child = createMinimalAgent("research");
    const parent = new AbortController();
    const own = new AbortController();
    let received: AgentStreamInput | undefined;
    const originalStream = child.stream;
    child.stream = (input) => {
      received = input;
      return originalStream(input);
    };
    await withLocalChildExecution(
      (invocation) => invocation.execute({ runId: "child-run", signal: own.signal }),
      async () =>
        await agentAsTool(child, "Research").execute({ input: "Find facts" }, {
          toolCallId: "call-1",
          projectId: "project-1",
          signal: parent.signal,
          abortSignal: parent.signal,
        }),
    );
    assertStrictEquals(received?.signal, own.signal);
    assertEquals(received?.context, {
      projectId: "project-1",
      runId: "child-run",
      runIdBindsToolAuthorization: true,
    });
  });

  it("routes the real generic delegation through its request-scoped owner exactly once", async () => {
    const child = createMinimalAgent("research");
    let streams = 0;
    let owned = 0;
    const originalStream = child.stream;
    child.stream = (input) => {
      streams++;
      return originalStream(input);
    };
    const tool = createInvokeAgentTool({ resolveAgent: () => child });
    const result = await withLocalChildExecution(
      async (invocation) => {
        owned++;
        assertEquals(invocation.agentId, "research");
        assertEquals(invocation.toolName, "veryfront__invoke_agent");
        assertEquals(invocation.context?.toolCallId, "actual-call");
        assertEquals(invocation.input, "Find facts");
        return await invocation.execute();
      },
      async () =>
        await tool.execute({
          agent_id: "research",
          description: "Research",
          prompt: "Find facts",
          context: {},
        }, { toolCallId: "actual-call" }),
    );
    assertEquals([owned, streams], [1, 1]);
    assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
  });

  it("delegates from getAgentsAsTools under the name each tool is registered with", async () => {
    const id = `registered-delegate-${crypto.randomUUID()}`;
    registerAgent(id, createMinimalAgent(id));
    try {
      const tools = getAgentsAsTools();
      const names: string[] = [];
      const result = await withLocalChildExecution(
        async (invocation) => {
          names.push(invocation.toolName);
          assertEquals(invocation.agentId, id);
          return await invocation.execute();
        },
        async () => await tools[id]!.execute({ input: "Find facts" }, { toolCallId: "call-1" }),
      );
      assertEquals(names, [id], "the delegate call must carry the model-facing tool name");
      assertEquals(result, { text: "ok", toolCalls: 0, status: "completed" });
    } finally {
      agentRegistry.delete(id);
    }
  });

  it("publishes child stream events from generic invoke_agent calls", async () => {
    const childResponse: AgentResponse = {
      text: "streamed child result",
      messages: [],
      toolCalls: [],
      status: "completed",
    };
    const childAgent = createMinimalAgent("case-ingest");
    childAgent.stream = (input) => {
      input.onFinish?.(childResponse);
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response(
            [
              'data: {"type":"message-start","messageId":"child-message"}',
              'data: {"type":"text-delta","id":"child-text","delta":"Fetching cases"}',
              "",
            ].join("\n\n"),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      });
    };
    const events: unknown[] = [];
    const tool = createInvokeAgentTool({ resolveAgent: () => childAgent });

    await tool.execute(
      {
        agent_id: "case-ingest",
        description: "Run case ingest",
        prompt: "Fetch cases",
        context: {},
      },
      {
        toolCallId: "parent-tool-call",
        publishDataEvent: (event) => {
          events.push(event);
        },
      },
    );

    assertEquals(events.length, 2);
    assertEquals(parseInvokeAgentStreamValue((events[1] as { value: unknown }).value)?.event, {
      type: "text-delta",
      id: "child-text",
      delta: "Fetching cases",
    });
  });

  it("attaches the child agent's name and avatar to every published event", async () => {
    const childResponse: AgentResponse = {
      text: "streamed child result",
      messages: [],
      toolCalls: [],
      status: "completed",
    };
    const childAgent = createMinimalAgent("case-ingest");
    childAgent.config.name = "Intake Bot";
    childAgent.config.avatarUrl = "https://cdn.example.com/agents/case-ingest.png";
    childAgent.stream = (input) => {
      input.onFinish?.(childResponse);
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response(
            [
              'data: {"type":"message-start","messageId":"child-message"}',
              'data: {"type":"text-delta","id":"child-text","delta":"Fetching cases"}',
              "",
            ].join("\n\n"),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      });
    };
    const published: unknown[] = [];
    const tool = agentAsTool(childAgent, "Run case ingest", { publishChildStream: true });

    await tool.execute(
      { input: "Fetch" },
      {
        toolCallId: "parent-tool-call",
        publishDataEvent: (event) => {
          published.push(event.value);
        },
      },
    );

    // The card header must show the child's identity while it runs, so the
    // identity rides along with the first event, not just the last.
    assertEquals(published.length, 2);
    for (const value of published) {
      const parsed = parseInvokeAgentStreamValue(value);
      assertEquals(parsed?.agentName, "Intake Bot");
      assertEquals(parsed?.avatarUrl, "https://cdn.example.com/agents/case-ingest.png");
    }
  });

  it("falls back to the earlier snake_case avatar field", async () => {
    const childAgent = createMinimalAgent("case-ingest");
    Object.assign(childAgent.config, { avatar_url: "https://cdn.example.com/legacy.png" });
    childAgent.stream = (input) => {
      input.onFinish?.({ text: "ok", messages: [], toolCalls: [], status: "completed" });
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response('data: {"type":"message-start","messageId":"child-message"}\n\n', {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
    };
    const published: unknown[] = [];
    const tool = agentAsTool(childAgent, "Run case ingest", { publishChildStream: true });

    await tool.execute(
      { input: "Fetch" },
      {
        toolCallId: "parent-tool-call",
        publishDataEvent: (event) => {
          published.push(event.value);
        },
      },
    );

    assertEquals(
      parseInvokeAgentStreamValue(published.at(0))?.avatarUrl,
      "https://cdn.example.com/legacy.png",
    );
  });

  it("does not publish child events for fixed agent wrappers", async () => {
    const childAgent = createMinimalAgent("case-ingest");
    const events: unknown[] = [];
    await agentAsTool(childAgent, "Run case ingest").execute(
      { input: "Fetch cases" },
      {
        toolCallId: "fixed-agent-tool-call",
        publishDataEvent: (event) => {
          events.push(event);
        },
      },
    );
    assertEquals(events, []);
  });

  it("publishes child content while the child tool execution is still running", async () => {
    let childController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let finishChild: (() => void) | undefined;
    let resolvePublished: (() => void) | undefined;
    const published = new Promise<void>((resolve) => {
      resolvePublished = resolve;
    });
    const childAgent = createMinimalAgent("case-ingest");
    childAgent.stream = (input) => {
      finishChild = () => {
        input.onFinish?.({ text: "done", messages: [], toolCalls: [], status: "completed" });
      };
      return Promise.resolve({
        toDataStreamResponse() {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                childController = controller;
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      });
    };
    const tool = agentAsTool(childAgent, "Run case ingest", { publishChildStream: true });
    let settled = false;
    const execution = tool.execute(
      { input: "Fetch cases" },
      {
        toolCallId: "parent-tool-call",
        publishDataEvent: () => {
          resolvePublished?.();
        },
      },
    ).then(() => {
      settled = true;
    });

    await Promise.resolve();
    childController?.enqueue(
      new TextEncoder().encode(
        'data: {"type":"text-delta","id":"child-text","delta":"Fetching cases"}\n\n',
      ),
    );
    await published;

    assertEquals(settled, false);
    finishChild?.();
    childController?.close();
    await execution;
  });
});

describe("createWorkflow agent invocation", () => {
  it("keeps configured instance memory separate from workflow state", async () => {
    const { createEphemeralAgent } = await import("../factory.ts");
    const model = scriptedModel([{ text: "Complete" }, { text: "Complete" }], { only: "generate" });
    const agent = createEphemeralAgent({
      system: "Process a work item.",
      model: "custom/step",
      resolveModelTransport: () => ({ model }),
      memory: { type: "conversation" },
    });
    const workflow = createWorkflow({ steps: [{ name: "process", agent }] });
    for (const input of ["Item A", "Item B"]) {
      const result = await workflow.execute(input);
      assertEquals(result.output, "Complete");
    }
    const inputs = model.calls.map(({ prompt }) =>
      prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
          : []
      )
    );
    assertEquals(inputs, [["Item A"], ["Item B"]]);
    assertEquals((await agent.getMemoryStats()).totalMessages, 0);
  });
});
