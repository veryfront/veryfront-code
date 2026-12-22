import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  AGENT_DELEGATE_TOOL_PREFIX,
  buildAgentDelegateTools,
  CANONICAL_INVOKE_AGENT_TOOL_ID,
  createInvokeAgentTool,
  isFrameworkChildRunTool,
  isProviderSafeDelegateId,
} from "./agent-delegation.ts";
import type { Agent } from "../types.ts";
import { withLocalChildExecution } from "../composition/local-child-execution.ts";
import {
  getRuntimeSourceIntegrationPolicy,
  SOURCE_INTEGRATION_POLICY_CONTEXT_KEY,
} from "./runtime-tool-config.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { getAvailableTools } from "./tool-helpers.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { convertToolsToRuntimeTools } from "./model-tool-converter.ts";

it("buildAgentDelegateTools exposes one tool per delegate, excluding self and dupes", () => {
  const tools = buildAgentDelegateTools({
    delegates: ["writer", "researcher", "writer", "lead", "  "],
    selfId: "lead",
    resolveAgent: () => undefined,
  });

  assertEquals(Object.keys(tools).sort(), [
    `${AGENT_DELEGATE_TOOL_PREFIX}researcher`,
    `${AGENT_DELEGATE_TOOL_PREFIX}writer`,
  ]);
  assertEquals(
    tools[`${AGENT_DELEGATE_TOOL_PREFIX}writer`]!.id,
    `${AGENT_DELEGATE_TOOL_PREFIX}writer`,
  );
});

it("buildAgentDelegateTools returns no tools when there are no delegates", () => {
  assertEquals(buildAgentDelegateTools({ delegates: [], resolveAgent: () => undefined }), {});
});

it("buildAgentDelegateTools skips ids that produce provider-unsafe tool names", () => {
  const tools = buildAgentDelegateTools({
    delegates: ["data.fetcher", "writer", "über-agent"],
    resolveAgent: () => undefined,
  });

  assertEquals(Object.keys(tools), [`${AGENT_DELEGATE_TOOL_PREFIX}writer`]);
});

it("isProviderSafeDelegateId accepts safe ids and rejects unsafe ones", () => {
  assertEquals(isProviderSafeDelegateId("writer"), true);
  assertEquals(isProviderSafeDelegateId("writer-2_b"), true);
  assertEquals(isProviderSafeDelegateId("data.fetcher"), false);
  assertEquals(isProviderSafeDelegateId("a".repeat(64)), false);
});

it("delegate tool runs the resolved specialist agent and returns its result", async () => {
  const writer = {
    id: "writer",
    config: {},
    stream: (input: { onFinish?: (response: unknown) => void }) => {
      input.onFinish?.({ text: "drafted copy", toolCalls: [], status: "completed" });
      return Promise.resolve({ toDataStreamResponse: () => new Response("") });
    },
  } as unknown as Agent;

  const tools = buildAgentDelegateTools({
    delegates: ["writer"],
    resolveAgent: (id) => (id === "writer" ? writer : undefined),
  });

  const result = await tools[`${AGENT_DELEGATE_TOOL_PREFIX}writer`]!.execute({
    input: "Draft it.",
  });

  assertEquals(result, { text: "drafted copy", toolCalls: 0, status: "completed" });
});

// A finite path lets even an unguarded cycle finish without a provider call.
async function runDelegatePath(root: string | undefined, ...targets: string[]) {
  const started: string[] = [];
  let innermost: unknown;
  async function delegate(selfId: string | undefined, index: number) {
    const target = targets[index]!;
    const tools = buildAgentDelegateTools({
      selfId,
      delegates: [target],
      resolveAgent: (id) => ({
        id,
        config: {},
        stream: async ({ onFinish }: { onFinish: (response: unknown) => void }) => {
          started.push(id);
          if (index + 1 < targets.length) await delegate(id, index + 1);
          onFinish({ text: "done", toolCalls: [], status: "completed" });
          return { toDataStreamResponse: () => new Response("") };
        },
      } as unknown as Agent),
    });
    const result = await tools[`agent_${target}`]!.execute({ input: "Continue" });
    innermost ??= result;
  }
  await delegate(root, 0);
  return { started, innermost };
}

it("local delegation rejects a return to the coordinator before starting it", async () => {
  assertEquals(await runDelegatePath("lead", "writer", "lead"), {
    started: ["writer"],
    innermost: {
      text: 'Delegation cycle detected for agent "lead".',
      toolCalls: 0,
      status: "error",
    },
  });
});

it("local delegation detects repeated specialists even without a coordinator ID", async () => {
  assertEquals(await runDelegatePath(undefined, "writer", "editor", "writer"), {
    started: ["writer", "editor"],
    innermost: {
      text: 'Delegation cycle detected for agent "writer".',
      toolCalls: 0,
      status: "error",
    },
  });
});

it("local delegation allows eight nested calls per branch and stops the ninth", async () => {
  const eight = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const [allowed, blocked] = await Promise.all([
    runDelegatePath("lead", ...eight),
    runDelegatePath("lead", ...eight, "i"),
  ]);
  assertEquals(allowed, {
    started: eight,
    innermost: { text: "done", toolCalls: 0, status: "completed" },
  });
  assertEquals(blocked, {
    started: eight,
    innermost: {
      text: "Local delegation depth limit exceeded: maximum depth is 8.",
      toolCalls: 0,
      status: "error",
    },
  });
});

it("delegate tool keeps host execution fixed to its declared target", async () => {
  const writer = {
    id: "writer",
    config: {},
  } as unknown as Agent;
  const calls: unknown[] = [];
  const tools = buildAgentDelegateTools({
    delegates: ["writer"],
    resolveAgent: () => writer,
    executeDelegate: (input) => {
      calls.push(input);
      return Promise.resolve({ status: "completed" });
    },
  });

  const result = await tools[`${AGENT_DELEGATE_TOOL_PREFIX}writer`]!.execute({
    input: "Draft it.",
  });

  assertEquals(result, { status: "completed" });
  assertEquals(calls, [{
    delegateId: "writer",
    agent: writer,
    toolInput: { input: "Draft it." },
    context: undefined,
  }]);
});

it("delegate tool reports an error when the target agent is unavailable", async () => {
  const tools = buildAgentDelegateTools({
    delegates: ["writer"],
    resolveAgent: () => undefined,
  });

  const result = await tools[`${AGENT_DELEGATE_TOOL_PREFIX}writer`]!.execute({
    input: "Draft it.",
  });

  assertEquals(result, {
    text: 'Delegate agent "writer" is not available.',
    toolCalls: 0,
    status: "error",
  });
});

describe("invoke_agent", () => {
  it("exports provider-compatible selection bounds through the direct runtime conversion", () => {
    const invokeAgent = createInvokeAgentTool();
    const definition = toolToProviderDefinition(invokeAgent);
    const runtimeTools = convertToolsToRuntimeTools([definition], {
      model: "openai/qwen2.5-7b-instruct",
    });
    const runtimeTool = runtimeTools?.[CANONICAL_INVOKE_AGENT_TOOL_ID] as {
      inputSchema: { jsonSchema: { properties: { agent_id: Record<string, unknown> } } };
    };
    const selection = runtimeTool.inputSchema.jsonSchema.properties.agent_id;
    assertEquals(selection.type, "string");
    assertEquals(selection.minLength, 1);
    assertEquals(selection.pattern, undefined);

    for (
      const [agentId, accepted] of [
        ["writer", true],
        [" \nwriter\r\n ", true],
        ["first\nsecond", true],
        ["\u2003writer\u2028", true],
        ["", false],
        [" \t\r\n", false],
        ["\u2003\u2028\uFEFF", false],
      ] as const
    ) {
      assertEquals(
        invokeAgent.inputSchema.safeParse({
          agent_id: agentId,
          description: "Draft reply",
          prompt: "Draft it.",
        }).success,
        accepted,
      );
    }
  });

  it("rejects blank selections before resolving a direct-runtime child", async () => {
    let childResolutions = 0;
    const invokeAgent = createInvokeAgentTool({
      resolveAgent: () => {
        childResolutions++;
        return undefined;
      },
    });
    for (const agentId of ["   ", " \t\r\n", "\u2003\u2028\uFEFF"]) {
      await assertRejects(
        () =>
          invokeAgent.execute({
            agent_id: agentId,
            description: "Draft reply",
            prompt: "Draft it.",
          }),
        Error,
        "agent_id must not be blank",
      );
    }
    assertEquals(childResolutions, 0);
  });

  it("resolves and runs a registered project agent", async () => {
    let streamedInput: string | undefined;
    const writer = {
      id: "writer",
      config: {},
      stream: (input: { input?: string; onFinish?: (response: unknown) => void }) => {
        streamedInput = input.input;
        input.onFinish?.({ text: "drafted copy", toolCalls: [], status: "completed" });
        return Promise.resolve({ toDataStreamResponse: () => new Response("") });
      },
    } as unknown as Agent;
    const invokeAgent = createInvokeAgentTool({
      selfId: "orchestrator",
      resolveAgent: (id) => id === "writer" ? writer : undefined,
    });

    assertEquals(invokeAgent.id, "veryfront__invoke_agent");
    const result = await invokeAgent.execute({
      agent_id: "writer",
      description: "Draft support reply",
      prompt: "Draft a concise reply.",
      context: { case_id: "500-test" },
    });

    assertEquals(
      streamedInput,
      'Draft a concise reply.\n\n<structured_context>\n{"case_id":"500-test"}\n</structured_context>',
    );
    assertEquals(result, { text: "drafted copy", toolCalls: 0, status: "completed" });
  });

  it("forwards generic invoke_agent child stream events to its parent chat", async () => {
    const writer = {
      id: "writer",
      config: {},
      stream: (input: { onFinish?: (response: unknown) => void }) => {
        input.onFinish?.({ text: "hi", toolCalls: [], status: "completed" });
        return Promise.resolve({
          toDataStreamResponse: () =>
            new Response(
              'data: {"type":"text-delta","id":"child-1","delta":"hi"}\n\n',
              { headers: { "Content-Type": "text/event-stream" } },
            ),
        });
      },
    } as unknown as Agent;
    const published: unknown[] = [];
    const invokeAgent = createInvokeAgentTool({
      selfId: "orchestrator",
      resolveAgent: (id) => id === "writer" ? writer : undefined,
    });

    await invokeAgent.execute({
      agent_id: "writer",
      description: "Draft reply",
      prompt: "Draft it.",
    }, {
      toolCallId: "call-1",
      publishDataEvent: (event) => {
        published.push(event.value);
      },
    });

    assertEquals(published, [{
      toolCallId: "call-1",
      agentId: "writer",
      event: { type: "text-delta", id: "child-1", delta: "hi" },
    }]);
  });

  it("reports an error when the invoked agent id is unknown", async () => {
    const invokeAgent = createInvokeAgentTool({
      selfId: "orchestrator",
      resolveAgent: () => undefined,
    });

    const result = await invokeAgent.execute({
      agent_id: "ghost",
      description: "Draft reply",
      prompt: "Draft it.",
    });

    assertEquals(
      result,
      { text: 'Agent "ghost" is not available.', toolCalls: 0, status: "error" },
      "an unresolvable agent_id must return a recoverable error result, not throw",
    );
  });

  it("rejects self-invocation", async () => {
    const invokeAgent = createInvokeAgentTool({
      selfId: "orchestrator",
      resolveAgent: () => ({ id: "orchestrator" } as unknown as Agent),
    });

    const result = await invokeAgent.execute({
      agent_id: "orchestrator",
      description: "Loop forever",
      prompt: "Invoke yourself.",
      context: {},
    });

    assertEquals(result, {
      text: 'Agent "orchestrator" cannot invoke itself.',
      toolCalls: 0,
      status: "error",
    });
  });

  it("runs a model call that omits description", async () => {
    let streamedInput: string | undefined;
    const writer = {
      id: "writer",
      config: {},
      stream: (input: { input?: string; onFinish?: (response: unknown) => void }) => {
        streamedInput = input.input;
        input.onFinish?.({ text: "done", toolCalls: [], status: "completed" });
        return Promise.resolve({ toDataStreamResponse: () => new Response("") });
      },
    } as unknown as Agent;
    const invokeAgent = createInvokeAgentTool({ resolveAgent: () => writer });

    const result = await invokeAgent.execute({
      agent_id: "writer",
      prompt: "Draft it.",
      context: { source: "notes" },
    });

    assertEquals(
      streamedInput,
      'Draft it.\n\n<structured_context>\n{"source":"notes"}\n</structured_context>',
    );
    assertEquals(result, { text: "done", toolCalls: 0, status: "completed" });
  });

  it("accepts omitted optional context", async () => {
    let streamedInput: string | undefined;
    const writer = {
      id: "writer",
      config: {},
      stream: (input: { input?: string; onFinish?: (response: unknown) => void }) => {
        streamedInput = input.input;
        input.onFinish?.({ text: "done", toolCalls: [], status: "completed" });
        return Promise.resolve({ toDataStreamResponse: () => new Response("") });
      },
    } as unknown as Agent;
    const invokeAgent = createInvokeAgentTool({ resolveAgent: () => writer });

    await invokeAgent.execute({
      agent_id: "writer",
      description: "Draft reply",
      prompt: "Draft it.",
    });

    assertEquals(streamedInput, "Draft it.");
  });

  it("forwards the parent abort signal to the invoked agent", async () => {
    let streamedAbortSignal: AbortSignal | undefined;
    const writer = {
      id: "writer",
      config: {},
      stream: (input: {
        abortSignal?: AbortSignal;
        onFinish?: (response: unknown) => void;
      }) => {
        streamedAbortSignal = input.abortSignal;
        input.onFinish?.({ text: "done", toolCalls: [], status: "completed" });
        return Promise.resolve({ toDataStreamResponse: () => new Response("") });
      },
    } as unknown as Agent;
    const invokeAgent = createInvokeAgentTool({ resolveAgent: () => writer });
    const abortController = new AbortController();

    await invokeAgent.execute({
      agent_id: "writer",
      description: "Draft reply",
      prompt: "Draft it.",
    }, { abortSignal: abortController.signal });

    assertEquals(streamedAbortSignal, abortController.signal);
  });
});

it("delegate agent execution inherits the exact project source restriction", async () => {
  let observedPolicy: ReturnType<typeof getRuntimeSourceIntegrationPolicy>;
  let observedToolNames: string[] | undefined;
  const writer = {
    id: "writer",
    config: {},
    stream: async (input: { onFinish?: (response: unknown) => void }) => {
      observedPolicy = getRuntimeSourceIntegrationPolicy({
        model: "auto",
        system: "writer",
      });
      observedToolNames = (await getAvailableTools(
        { gmail__delete_email: true },
        {
          includeIntegrationTools: false,
          sourceIntegrationPolicy: observedPolicy,
        },
      )).map((definition) => definition.name);
      input.onFinish?.({ text: "drafted copy", toolCalls: [], status: "completed" });
      return { toDataStreamResponse: () => new Response("") };
    },
  } as unknown as Agent;
  const tools = buildAgentDelegateTools({
    delegates: ["writer"],
    resolveAgent: () => writer,
  });
  const policy = normalizeSourceIntegrationPolicy({
    allow: { gmail: { allowedTools: ["list_emails"] } },
  });

  await runWithExactSourceIntegrationPolicy(
    policy,
    () => tools.agent_writer!.execute({ input: "Draft it." }),
  );

  assertEquals(observedPolicy, policy);
  assertEquals(observedToolNames, []);
});

it("delegate agent execution preserves an explicit process-boundary restriction", async () => {
  let observedPolicy: ReturnType<typeof getRuntimeSourceIntegrationPolicy>;
  let observedDuringStreamConsumption: ReturnType<typeof getRuntimeSourceIntegrationPolicy>;
  const writer = {
    id: "writer",
    config: {},
    stream: async (input: { onFinish?: (response: unknown) => void }) => {
      observedPolicy = getRuntimeSourceIntegrationPolicy({
        model: "auto",
        system: "writer",
      });
      input.onFinish?.({ text: "drafted copy", toolCalls: [], status: "completed" });
      return {
        toDataStreamResponse: () => {
          observedDuringStreamConsumption = getRuntimeSourceIntegrationPolicy({
            model: "auto",
            system: "writer",
          });
          return new Response("");
        },
      };
    },
  } as unknown as Agent;
  const tools = buildAgentDelegateTools({
    delegates: ["writer"],
    resolveAgent: () => writer,
  });
  const policy = normalizeSourceIntegrationPolicy({
    allow: { gmail: { allowedTools: ["list_emails"] } },
  });

  await tools.agent_writer!.execute(
    { input: "Draft it." },
    { [SOURCE_INTEGRATION_POLICY_CONTEXT_KEY]: policy },
  );

  assertEquals(observedPolicy, policy);
  assertEquals(observedDuringStreamConsumption, policy);
});

it("isFrameworkChildRunTool recognizes framework invoke_agent and delegate tools only", () => {
  const delegateTools = buildAgentDelegateTools({
    delegates: ["researcher"],
    resolveAgent: () => undefined,
  });

  assertEquals(isFrameworkChildRunTool(createInvokeAgentTool()), true);
  assertEquals(isFrameworkChildRunTool(delegateTools.agent_researcher), true);
  assertEquals(
    isFrameworkChildRunTool({ id: "agent_researcher", type: "function", execute: () => ({}) }),
    false,
  );
  assertEquals(isFrameworkChildRunTool(true), false);
});

for (const connected of [false, true]) {
  it(`streams child activity before completion ${connected ? "with a local execution owner" : "without a Cloud connection"}`, async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let firstEvent!: () => void;
    const first = new Promise<void>((resolve) => {
      firstEvent = resolve;
    });
    const published: unknown[] = [];
    const observed: unknown[] = [];
    let completed = false;
    const child = {
      id: "writer",
      config: { name: "Writer" },
      stream: async (input: { onFinish?: (response: unknown) => void }) => ({
        toDataStreamResponse: () =>
          new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode(
                  'data: {"type":"text-delta","id":"child-text","delta":"Working"}\n\n',
                ));
                await finished;
                input.onFinish?.({ text: "Done", toolCalls: [], status: "completed" });
                controller.close();
              },
            }),
          ),
      }),
    } as unknown as Agent;
    const tool = createInvokeAgentTool({ resolveAgent: () => child });
    const execute = () =>
      tool.execute({ agent_id: "writer", description: "Write", prompt: "Write" }, {
        toolCallId: "parent-call",
        publishDataEvent: (event) => {
          published.push(event.value);
          firstEvent();
        },
      }).then((value) => {
        completed = true;
        return value;
      });
    const result = connected
      ? withLocalChildExecution((invocation) =>
        invocation.execute({
          onEvent: async (event) => {
            observed.push(event);
          },
        }), execute)
      : execute();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        first,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("Child event was not forwarded")), 5000);
        }),
      ]);
      assertEquals(completed, false);
      assertEquals(published, [{
        toolCallId: "parent-call",
        agentId: "writer",
        agentName: "Writer",
        event: { type: "text-delta", id: "child-text", delta: "Working" },
      }]);
      assertEquals(observed.length, connected ? 1 : 0);
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      finish();
    }
    assertEquals(await result, { text: "Done", toolCalls: 0, status: "completed" });
  });
}

it("forwards partial child activity and preserves a child stream failure", async () => {
  const published: unknown[] = [];
  const child = {
    id: "writer",
    config: {},
    stream: async () => ({
      toDataStreamResponse: () =>
        new Response(
          'data: {"type":"text-delta","id":"child-text","delta":"Checking"}\n\n' +
            'data: {"type":"error","error":"Child failed"}\n\n',
        ),
    }),
  } as unknown as Agent;
  const tool = createInvokeAgentTool({ resolveAgent: () => child });
  await assertRejects(
    () =>
      tool.execute({ agent_id: "writer", description: "Write", prompt: "Write" }, {
        toolCallId: "parent-call",
        publishDataEvent: (event) => {
          published.push(event.value);
        },
      }),
    Error,
    "Child failed",
  );
  assertEquals(published, [
    {
      toolCallId: "parent-call",
      agentId: "writer",
      event: { type: "text-delta", id: "child-text", delta: "Checking" },
    },
    {
      toolCallId: "parent-call",
      agentId: "writer",
      event: { type: "error", error: "Child failed" },
    },
  ]);
});
