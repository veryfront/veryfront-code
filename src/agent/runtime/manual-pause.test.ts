import { registerTurnProviderRequestValidator } from "#veryfront/agent/middleware/turn-validation.ts";
import { agentManualPauseBoundary } from "./manual-pause.ts";
import { createRunBoundAgentManualPause } from "../hosted/manual-pause-credential.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { ModelRuntime } from "#veryfront/provider/types.ts";
import { tool } from "#veryfront/tool";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { InMemorySlotProvider } from "../memory/slots.ts";
import { AgentRuntime } from "./index.ts";
import { markRuntimeLocalTool } from "./local-tool.ts";
import type { AgentConfig, Message } from "../types.ts";
import type { RuntimeToolFilterConfig } from "./runtime-tool-config.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";

function userMessage(text: string): Message[] {
  return [{ id: "pause-input", role: "user", parts: [{ type: "text", text }] }];
}

describe("agent manual pause", () => {
  it("recalls fresh slots on resume without saving them in checkpoints or history", async () => {
    const provider = new InMemorySlotProvider();
    const scope = { type: "team", key: "design" } as const;
    await provider.write(scope, { name: "format", value: "old-format" });
    const model = scriptedModel([
      { toolCalls: [{ id: "read-1", name: "read", input: {} }] },
      { text: "Done" },
    ]);
    const config = {
      memory: { type: "conversation" as const, slots: { provider, scope } },
      model: "test/manual-pause",
      system: "Write a report.",
      tools: {
        read: tool({
          id: "read",
          description: "Read the report",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => "Report",
        }),
      },
      resolveModelTransport: () => ({ model }),
    };
    const messages = userMessage("Go");
    let saved: unknown = null;
    const boundaries: unknown[] = [];
    const paused = new AgentRuntime("pause-slots", config, {
      persistRecoveryBoundary: async (boundary) => {
        boundaries.push(structuredClone(boundary));
      },
      manualPause: {
        load: async () => null,
        acknowledge: async (checkpoint) => {
          if (checkpoint.nextStep !== 1) return false;
          saved = structuredClone(checkpoint);
          return true;
        },
      },
    });
    await new Response(await paused.stream(messages)).text();
    assertEquals(saved !== null, true);
    assertEquals(boundaries.length > 0, true);
    assertEquals(JSON.stringify(model.calls[0]?.prompt).includes("old-format"), true);
    await provider.delete(scope, "format");
    await provider.write(scope, { name: "format", value: "new-format" });

    const resumed = new AgentRuntime("pause-slots", config, {
      manualPause: { load: async () => saved, acknowledge: async () => false },
    });
    let transcript: Message[] | undefined;
    await new Response(
      await resumed.stream(messages, undefined, {
        onFinish: (response) => {
          transcript = response.messages;
        },
      }),
    ).text();
    assertEquals(transcript !== undefined, true);
    const history = await resumed.getMemory().getMessages();
    assertEquals(
      JSON.stringify([history, transcript, saved, boundaries]).includes("-format"),
      false,
    );
    assertEquals(history.some((message) => message.role === "tool"), true);
    const prompt = JSON.stringify(model.calls[1]?.prompt);
    assertEquals(prompt.includes("old-format"), false);
    assertEquals(prompt.includes("new-format"), true);
  });

  for (const [pauseStep, exhaustBudget] of [[1, false], [2, false], [1, true]] as const) {
    const terminalWinner = pauseStep === 2 && !exhaustBudget;
    it(
      terminalWinner
        ? "lets an already streamed terminal answer win a pending pause"
        : `parks at settled step ${pauseStep} and resumes without repeating it (budget=${exhaustBudget})`,
      async () => {
        let modelCalls = 0;
        let toolCalls = 0;
        let finishes = 0;
        let saved: unknown = null;
        let resumedTokens = 0;
        let resumedCost = 0;
        const model: ModelRuntime = {
          provider: "test",
          modelId: "test/manual-pause",
          async doGenerate() {
            throw new Error("Only streaming is used");
          },
          async doStream() {
            modelCalls++;
            const parts = modelCalls === 1 || exhaustBudget
              ? [{
                type: "tool-call",
                toolCallId: `charge-${modelCalls}`,
                toolName: "charge",
                input: {},
              }]
              : [{ type: "text-delta", text: "Done" }];
            return {
              stream: new ReadableStream<unknown>({
                start(controller) {
                  for (const part of parts) controller.enqueue(part);
                  controller.enqueue({
                    type: "finish",
                    finishReason: modelCalls === 1 || exhaustBudget ? "tool-calls" : "stop",
                    totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.25 },
                  });
                  controller.close();
                },
              }),
            };
          },
        };
        const config = {
          memory: { type: "conversation" as const },
          model: "test/manual-pause",
          system: "Charge once and finish.",
          maxSteps: exhaustBudget ? 2 : 3,
          tools: {
            charge: tool({
              id: "charge",
              description: "Charge once",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => {
                toolCalls++;
                return { charged: true };
              },
            }),
          },
          resolveModelTransport: () => ({ model }),
        };
        const messages: Message[] = [{
          id: "request-1",
          role: "user",
          parts: [{ type: "text", text: "Go" }],
        }];
        const paused = new AgentRuntime("manual-pause", config, {
          manualPause: {
            load: async () => null,
            requested: async () => modelCalls >= pauseStep,
            acknowledge: async (checkpoint: { nextStep: number }) => {
              if (checkpoint.nextStep !== pauseStep) return false;
              saved = structuredClone(checkpoint);
              return true;
            },
          },
        });
        const pausedBody = await new Response(
          await paused.stream(messages, undefined, {
            onFinish: () => finishes++,
          }),
        ).text();
        if (terminalWinner) {
          // The answer is already visible; completion wins before pause ACK.
          assertEquals(modelCalls, 2);
          assertEquals(toolCalls, 1);
          assertEquals(finishes, 1);
          assertEquals(saved, null);
          assertEquals(pausedBody.includes("data-veryfront.manual_pause"), false);
          assertEquals(pausedBody.includes('"type":"message-finish"'), true);
          assertEquals(pausedBody.split('"delta":"Done"').length - 1, 1);
          return;
        }
        assertEquals(modelCalls, pauseStep);
        assertEquals(toolCalls, 1);
        assertEquals(finishes, 0);
        assertEquals(pausedBody.includes('"type":"message-finish"'), false);
        assertEquals(saved !== null, true);

        const resumed = new AgentRuntime("manual-pause", config, {
          manualPause: {
            load: async () => saved,
            acknowledge: async () => false,
          },
        });
        const resumedBody = await new Response(
          await resumed.stream(messages, undefined, {
            onFinish: (response) => {
              finishes++;
              resumedTokens = response.usage?.totalTokens ?? 0;
              resumedCost = response.usage?.costUsd ?? 0;
            },
          }),
        ).text();
        assertEquals(modelCalls, 2);
        assertEquals(toolCalls, exhaustBudget ? 2 : 1);
        const memory = await resumed.getMemory().getMessages();
        assertEquals(memory.some((message) => message.role === "tool"), true);
        assertEquals(memory.filter((message) => message.id === "request-1").length, 1);
        assertEquals(finishes, 1);
        assertEquals(resumedTokens, 4);
        assertEquals(resumedCost, 0.5);
        assertEquals(resumedBody.includes("Done"), !exhaustBudget);
      },
    );
  }
});

for (const pauseStep of [1, 2]) {
  it(`retains deferred tool exposure and empty-response recovery at step ${pauseStep}`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "search-1",
          name: "veryfront__tool_search",
          input: { query: "read_marker" },
        }],
      },
      {
        parts: [{
          type: "finish",
          finishReason: "stop",
          totalUsage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
        }],
      },
      { toolCalls: [{ id: "marker-1", name: "read_marker", input: {} }] },
      { text: "Marker read." },
    ], { only: "stream" });
    let executions = 0;
    let saved: unknown = null;
    const config = {
      model: model.modelId,
      system: "Read a marker and report it.",
      maxSteps: 5,
      skills: false,
      __vfToolLoadingMode: "deferred",
      tools: {
        read_marker: tool({
          id: "read_marker",
          description: "Read the marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executions++;
            return { marker: "one" };
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig;
    const messages: Message[] = [{
      id: "request",
      role: "user",
      parts: [{ type: "text", text: "Read marker" }],
    }];
    const paused = new AgentRuntime("marker", config, {
      manualPause: {
        load: async () => null,
        acknowledge: async (checkpoint) => {
          if (checkpoint.nextStep !== pauseStep) return false;
          saved = structuredClone(checkpoint);
          return true;
        },
      },
    });
    await new Response(await paused.stream(messages)).text();
    assertEquals(model.callCount, pauseStep);
    const resumed = new AgentRuntime("marker", config, {
      manualPause: {
        load: async () => saved,
        acknowledge: async () => false,
      },
    });
    const body = await new Response(await resumed.stream(messages)).text();
    assertEquals(executions, 1);
    assertEquals(model.callCount, 4);
    assertEquals(model.toolNames(pauseStep).includes("read_marker"), true);
    assertEquals(body.includes("Marker read."), true);
  });
}

it("retains a trusted skill's delegation defaults across pause", async () => {
  const model = scriptedModel([
    { toolCalls: [{ id: "load-1", name: "load_skill", input: {} }] },
    {
      toolCalls: [{
        id: "delegate-1",
        name: "invoke_agent",
        input: { prompt: "Research", description: "Research" },
      }],
    },
    { text: "Researched." },
  ], { only: "stream" });
  let delegated: unknown;
  let saved: unknown;
  const config = {
    model: model.modelId,
    system: "Load and delegate.",
    maxSteps: 4,
    tools: {
      load_skill: markRuntimeLocalTool(markTrustedHostToolProvenance(tool({
        id: "load_skill",
        description: "Load research skill",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({
          skillId: "research",
          instructions: "Research",
          references: [],
          scripts: [],
          model: "opus",
          thinking: false,
          maxSteps: 160,
        }),
      }))),
      invoke_agent: tool({
        id: "invoke_agent",
        description: "Delegate research",
        inputSchema: defineSchema((v) =>
          v.object({
            prompt: v.string(),
            description: v.string(),
            model: v.string().optional(),
            thinking: v.number().optional(),
            max_steps: v.number().optional(),
          })
        )(),
        execute: (input) => {
          delegated = input;
          return { answer: "done" };
        },
      }),
    },
    resolveModelTransport: () => ({ model }),
  };
  const messages: Message[] = [{
    id: "request",
    role: "user",
    parts: [{ type: "text", text: "Research" }],
  }];
  const paused = new AgentRuntime("delegation", config, {
    preserveToolCatalog: true,
    manualPause: {
      load: async () => null,
      acknowledge: async (checkpoint) => {
        if (checkpoint.nextStep !== 1) return false;
        saved = structuredClone(checkpoint);
        return true;
      },
    },
  });
  await new Response(await paused.stream(messages)).text();
  const checkpointJson: unknown = JSON.parse(JSON.stringify(saved));
  assertEquals(
    checkpointJson !== null && typeof checkpointJson === "object" &&
      "activeSkillDelegationOverrides" in checkpointJson
      ? checkpointJson.activeSkillDelegationOverrides
      : undefined,
    {
      model: "opus",
      thinking: false,
      maxSteps: 160,
    },
  );
  const resumed = new AgentRuntime("delegation", config, {
    preserveToolCatalog: true,
    manualPause: {
      load: async () => checkpointJson,
      acknowledge: async () => false,
    },
  });
  await new Response(await resumed.stream(messages)).text();
  assertEquals(delegated, {
    prompt: "Research",
    description: "Research",
    model: "opus",
    thinking: 0,
    max_steps: 160,
  });
  assertEquals(model.callCount, 3);
});

it("continues an unpaused run whose transcript exceeds the checkpoint budget", async () => {
  let finishes = 0;
  let acknowledgements = 0;
  const runtime = new AgentRuntime("large-unpaused", {
    model: "test/large-unpaused",
    system: "Reply Done.",
    maxSteps: 1,
    resolveModelTransport: () => ({
      model: scriptedModel([{ text: "Done" }], { only: "stream" }),
    }),
  }, {
    manualPause: {
      load: async () => null,
      requested: async () => false,
      acknowledge: async () => {
        acknowledgements++;
        return false;
      },
    },
  });
  const stream = await runtime.stream(
    [{
      id: "large-request",
      role: "user",
      parts: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }],
    }],
    undefined,
    {
      onFinish: () => {
        finishes++;
      },
    },
  );
  await new Response(stream).text();
  assertEquals(finishes, 1);
  assertEquals(acknowledgements, 0);
});

it("keeps an early pause from committing input before provider validation", async () => {
  const model = scriptedModel([{ text: "unreachable" }]);
  const runtime = new AgentRuntime("early-pause", {
    model: "test/pause",
    system: "Validate first",
    skills: false,
    memory: { type: "conversation" },
    middleware: [(context, next) => {
      registerTurnProviderRequestValidator(context, async () => {
        throw new Error("Rejected input");
      });
      return next();
    }],
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: {
      load: async () => {
        throw agentManualPauseBoundary();
      },
      acknowledge: async () => true,
    },
  });
  const body = await new Response(await runtime.stream(userMessage("Private unvalidated input")))
    .text();
  assertEquals(body.includes("data-veryfront.manual_pause"), true);
  assertEquals(await runtime.getMemory().getMessages(), []);
  assertEquals(model.callCount, 0);
});

it("restores private signed provider metadata after manual pause", async () => {
  const providerMetadata = {
    anthropic: {
      rawAssistantContent: [{ type: "thinking", thinking: "private", signature: "test-signature" }],
    },
  };
  const model = scriptedModel([
    { toolCalls: [{ id: "lookup-1", name: "lookup", input: {} }], providerMetadata },
    { text: "Done" },
  ], { provider: "anthropic", modelId: "claude-test", only: "stream" });
  const config = {
    model: "anthropic/claude-test",
    system: "Lookup once",
    skills: false,
    maxSteps: 2,
    tools: {
      lookup: tool({
        id: "lookup",
        description: "Lookup",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ done: true }),
      }),
    },
    resolveModelTransport: () => ({ model }),
  };
  let saved: unknown;
  const paused = new AgentRuntime("provider-pause", config, {
    manualPause: {
      load: async () => null,
      acknowledge: async (checkpoint) => {
        if (checkpoint.nextStep !== 1) return false;
        saved = structuredClone(checkpoint);
        return true;
      },
    },
  });
  await new Response(await paused.stream(userMessage("Lookup"))).text();
  const resumed = new AgentRuntime("provider-pause", config, {
    manualPause: { load: async () => saved, acknowledge: async () => false },
  });
  const body = await new Response(await resumed.stream(userMessage("Lookup"))).text();
  const prompt = model.calls[1]?.prompt ?? [];
  assertEquals(
    prompt.find((message) => message.role === "assistant")?.providerMetadata,
    providerMetadata,
  );
  assertEquals(body.includes("test-signature"), false);
});

const PAUSE_REQUESTED_AT = "2026-12-20T12:00:00.000Z";

/** A control plane with a pending pause request, scripted per pause-ack body (#2804). */
function oversizedPauseControlPlane(input: {
  refusal: (attempt: number) => Promise<Response>;
  release?: () => Response;
  namesRequest?: boolean;
  stopped?: () => boolean;
}) {
  const posts: unknown[] = [];
  let withdrawn = false;
  let refusals = 0;
  const fetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if ("refused" in body) {
        return input.refusal(refusals++).then((response) => {
          if (response.status === 200) withdrawn = true;
          return response;
        });
      }
      return Promise.resolve(input.release?.() ?? Response.json({ stop: true }));
    }
    if (target.includes("pause_request=true")) {
      if (input.namesRequest === false) {
        return Promise.resolve(Response.json({ title: "Bad request" }, { status: 400 }));
      }
      return Promise.resolve(Response.json({
        stop: input.stopped?.() ?? false,
        checkpoint: null,
        pauseRequested: !withdrawn,
        pause_requested_at: withdrawn ? null : PAUSE_REQUESTED_AT,
      }));
    }
    if (target.includes("?boundary=true")) {
      return Promise.resolve(Response.json({
        stop: input.stopped?.() ?? false,
        checkpoint: null,
        pauseRequested: !withdrawn,
      }));
    }
    return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
  };
  return { fetch, posts };
}

const OVERSIZED_REFUSAL = {
  checkpoint: null,
  refused: "continuation_too_large",
  pause_requested_at: PAUSE_REQUESTED_AT,
};

it("refuses an oversized pause with a typed reason and continues the run (#2804)", async () => {
  const model = scriptedModel([{ text: "Done" }]);
  const controlPlane = oversizedPauseControlPlane({
    refusal: () => Promise.resolve(Response.json({ stop: false })),
  });
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_oversized_refusal",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: controlPlane.fetch,
  });
  const runtime = new AgentRuntime("large-pause-refused", {
    model: "test/pause",
    system: "Continue",
    skills: false,
    maxSteps: 1,
    resolveModelTransport: () => ({ model }),
  }, { manualPause: authority });
  const entries: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
  let body: string;
  try {
    body = await new Response(await runtime.stream(userMessage("x".repeat(2 * 1024 * 1024))))
      .text();
  } finally {
    unsubscribe();
  }
  assertEquals(controlPlane.posts.length, 1);
  const refusal = controlPlane.posts[0] as Record<string, unknown>;
  assertEquals({ ...refusal, continuation_bytes: undefined }, {
    ...OVERSIZED_REFUSAL,
    continuation_bytes: undefined,
  });
  assertEquals(
    typeof refusal.continuation_bytes === "number" &&
      refusal.continuation_bytes > 2 * 1024 * 1024,
    true,
  );
  assertEquals(model.callCount, 1);
  assertEquals(body.includes("message-finish"), true);
  assertEquals(
    entries.some((entry) =>
      entry.level === "warn" && entry.message.includes("pause was refused") &&
      entry.context?.continuationBytes === refusal.continuation_bytes
    ),
    true,
  );
});

it("resends the identical refusal after a lost reply and then continues (#2804)", async () => {
  const model = scriptedModel([{ text: "Done" }]);
  const controlPlane = oversizedPauseControlPlane({
    refusal: (attempt) =>
      attempt === 0
        ? Promise.reject(new TypeError("connection reset"))
        : Promise.resolve(Response.json({ stop: false })),
  });
  const runtime = new AgentRuntime("large-pause-lost-reply", {
    model: "test/pause",
    system: "Continue",
    skills: false,
    maxSteps: 1,
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_oversized_lost_reply",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: controlPlane.fetch,
    }),
  });
  const body = await new Response(
    await runtime.stream(userMessage("x".repeat(2 * 1024 * 1024))),
  ).text();
  assertEquals(controlPlane.posts.length, 2);
  assertEquals(controlPlane.posts[0], controlPlane.posts[1]);
  assertEquals(model.callCount, 1);
  assertEquals(body.includes("message-finish"), true);
});

it("stops a stale dispatch whose refusal is answered with stop (#2804)", async () => {
  const model = scriptedModel([{ text: "unreachable" }]);
  let superseded = false;
  const controlPlane = oversizedPauseControlPlane({
    refusal: () => {
      superseded = true;
      return Promise.resolve(Response.json({ stop: true }));
    },
    stopped: () => superseded,
  });
  const runtime = new AgentRuntime("large-pause-stale", {
    model: "test/pause",
    system: "Hold",
    skills: false,
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_oversized_stale",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: controlPlane.fetch,
    }),
  });
  const body = await new Response(
    await runtime.stream(userMessage("x".repeat(2 * 1024 * 1024))),
  ).text();
  assertEquals(model.callCount, 0);
  assertEquals(body.includes("message-finish"), false);
  assertEquals(body.includes('"type":"error"'), false);
  // The refusal was answered with stop, so only the retirement fallback followed it.
  assertEquals(controlPlane.posts.map((post) => "refused" in (post as object)), [true, false]);
});

it("holds an oversized pause until cancelled when the control plane rejects refusals", async () => {
  const model = scriptedModel([{ text: "unreachable" }]);
  const cancellation = new AbortController();
  let cancelled = false;
  let checkedHeldBoundary!: () => void;
  const heldBoundary = new Promise<void>((resolve) => checkedHeldBoundary = resolve);
  let releaseRequested = false;
  const controlPlane = oversizedPauseControlPlane({
    namesRequest: false,
    refusal: () => Promise.resolve(Response.json({ title: "Bad request" }, { status: 400 })),
    release: () => {
      releaseRequested = true;
      return Response.json({ stop: true });
    },
    stopped: () => {
      if (releaseRequested) checkedHeldBoundary();
      return cancelled;
    },
  });
  const runtime = new AgentRuntime("large-pause", {
    model: "test/pause",
    system: "Hold",
    skills: false,
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_oversized_pause",
      token: "pause-test-token",
      signal: cancellation.signal,
      fetch: controlPlane.fetch,
    }),
  });
  let settled = false;
  const response = new Response(
    await runtime.stream(
      userMessage("x".repeat(2 * 1024 * 1024)),
      undefined,
      undefined,
      undefined,
      undefined,
      cancellation.signal,
    ),
  )
    .text();
  void response.then(() => settled = true);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      heldBoundary,
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("Held boundary was not checked")), 2000);
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(settled, false);
    assertEquals(model.callCount, 0);
    // An older control plane cannot name the request, so no refusal is sent at all.
    assertEquals(controlPlane.posts.every((post) => !("refused" in (post as object))), true);
  } finally {
    clearTimeout(watchdog);
    cancelled = true;
    cancellation.abort();
  }
  const body = await response;
  assertEquals(body.includes("message-finish"), false);
  assertEquals(body.includes('"type":"error"'), false);
  assertEquals(model.callCount, 0);
});

it("continues oversized resumed progress after retiring the stale checkpoint", async () => {
  const model = scriptedModel([{ text: "Done" }]);
  let releases = 0;
  const runtime = new AgentRuntime("oversized-resume", {
    model: "test/pause",
    system: "Continue",
    skills: false,
    maxSteps: 1,
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: {
      load: async () => null,
      requested: async () => releases === 0,
      acknowledge: async () => {
        throw new Error("Oversized continuation must not be sent");
      },
      release: async () => {
        releases++;
        return false;
      },
    },
  });
  const body = await new Response(await runtime.stream(userMessage("x".repeat(2 * 1024 * 1024))))
    .text();
  assertEquals(releases, 1);
  assertEquals(model.callCount, 1);
  assertEquals(body.includes("message-finish"), true);
});

it("emits an acknowledged pause even when local memory finalization fails", async () => {
  const model = scriptedModel([{ text: "unreachable" }]);
  let saved: unknown = null;
  let commits = 0;
  let rollbacks = 0;
  let finishes = 0;
  const runtime = new AgentRuntime("pause-memory-failure", {
    model: "test/pause",
    system: "Pause before generation",
    skills: false,
    memory: { type: "conversation" },
    middleware: [(context, next) => {
      registerTurnProviderRequestValidator(context, async () => {});
      return next();
    }],
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: {
      load: async () => null,
      requested: async () => true,
      acknowledge: async (checkpoint) => {
        saved = structuredClone(checkpoint);
        return true;
      },
    },
  });
  const memory = runtime.getMemory();
  const begin = memory.beginTransaction!.bind(memory);
  memory.beginTransaction = async () => {
    const transaction = await begin();
    return {
      ...transaction,
      commit: () => {
        commits++;
        return Promise.reject(new Error("Local memory commit failed"));
      },
      rollback: async () => {
        rollbacks++;
        await transaction.rollback();
      },
    };
  };
  const entries: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
  let body: string;
  try {
    body = await new Response(
      await runtime.stream(userMessage("Pause me"), undefined, {
        onFinish: () => finishes++,
      }),
    ).text();
  } finally {
    unsubscribe();
  }
  assertEquals(
    entries.filter((entry) =>
      entry.level === "info" && entry.message === "Agent stopped at a pause boundary"
    ).length,
    1,
  );
  assertEquals(saved !== null, true);
  assertEquals(commits, 1);
  assertEquals(rollbacks, 1);
  assertEquals(model.callCount, 0);
  assertEquals(finishes, 0);
  assertEquals(body.split("data-veryfront.manual_pause").length - 1, 1);
  assertEquals(body.includes("message-finish"), false);
  assertEquals(body.includes('"type":"error"'), false);
  assertEquals(await memory.getMessages(), []);
});

it("validates staged input before acknowledging an initial pause", async () => {
  const model = scriptedModel([{ text: "unreachable" }]);
  let acknowledgements = 0;
  const runtime = new AgentRuntime("validate-pause", {
    model: "test/pause",
    system: "Validate",
    skills: false,
    memory: { type: "conversation" },
    middleware: [(context, next) => {
      registerTurnProviderRequestValidator(context, async () => {
        throw new Error("Rejected input");
      });
      return next();
    }],
    resolveModelTransport: () => ({ model }),
  }, {
    manualPause: {
      load: async () => null,
      requested: async () => true,
      acknowledge: async () => {
        acknowledgements++;
        return true;
      },
    },
  });
  await new Response(await runtime.stream(userMessage("Unvalidated input"))).text();
  assertEquals(acknowledgements, 0);
  assertEquals(await runtime.getMemory().getMessages(), []);
  assertEquals(model.callCount, 0);
});
