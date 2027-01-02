import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { AgUiRuntimeStreamEvent } from "#veryfront/agent/ag-ui/encoder.ts";
import { withLocalChildExecution } from "#veryfront/agent/composition/local-child-execution.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type {
  Agent,
  AgentConfig,
  RuntimeStateRequest,
  ToolExecutionResultRequest,
} from "#veryfront/agent/types.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { JSON_VALUE_MAX_STRING_BYTES } from "#veryfront/schemas/json-value.ts";
import { tool } from "#veryfront/tool";
import { generateWithStepSchema } from "#veryfront/workflow/executor/step-output-schema.ts";
import { StepExecutor } from "#veryfront/workflow/executor/step-executor.ts";
import {
  assertWorkerAgentSupported,
  loadWorkerAgentModule,
  type RunWorkerAgentWork,
} from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { runWorkerAgentWork } from "#veryfront/agent/hosted/worker-agent-work.ts";
import {
  AGENT_SANDBOX_REQUEST_SERVICE,
  type WorkerAgentWorkInput,
} from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";

const MODEL = "hooks/model";

/** Loads `authored` as the server does. Everything that crosses does so as JSON. */
async function loadStandIn(
  authored: Agent,
  works: WorkerAgentWorkInput[] = [],
  intercept?: RunWorkerAgentWork,
): Promise<Agent> {
  const loaded = await loadWorkerAgentModule(async (work, options) => {
    works.push(work);
    if (intercept && work.op !== "describe-module") return await intercept(work, options);
    const output = await runWorkerAgentWork({
      module: { authored },
      moduleId: "hooks",
      input: JSON.parse(JSON.stringify(work)),
      signal: options?.signal ?? new AbortController().signal,
    });
    return JSON.parse(JSON.stringify(output));
  });
  const standIn = loaded.authored as Agent;
  assertWorkerAgentSupported(standIn);
  return standIn;
}

function script(...turns: Parameters<typeof scriptedModel>[0]) {
  const model = Object.assign(scriptedModel(turns, { modelId: MODEL }), {
    runtimeCapabilities: { structuredOutput: true },
  });
  registerModelProvider("hooks", () => model);
  return model;
}

const callLookup = (id: string, query = "a") => ({
  toolCalls: [{ id, name: "lookup", input: { query } }],
});

function define(settings: Partial<AgentConfig>, seenByTool: unknown[] = []): Agent {
  return agent({
    id: "worker-hooks-agent",
    model: MODEL,
    system: "Start.",
    skills: false,
    tools: {
      lookup: tool({
        id: "worker-hooks-lookup",
        description: "Look up a record.",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: ({ query }, context) => {
          seenByTool.push(context?.plan);
          return { found: query };
        },
      }),
    },
    ...settings,
  });
}

interface StartOptions {
  context?: Record<string, unknown>;
  signal?: AbortSignal;
}

const starts: [string, (target: Agent, options?: StartOptions) => Promise<string>][] = [
  [
    "generate",
    async (target, options) => (await target.generate({ input: "Go", ...options })).text,
  ],
  [
    "stream",
    async (target, options) =>
      await (await target.stream({ input: "Go", ...options })).toDataStreamResponse().text(),
  ],
];

/** What the hooks of an agent did to one run. */
async function observe(start: typeof starts[number][1], load: (authored: Agent) => unknown) {
  const seen: unknown[] = [];
  const seenByTool: unknown[] = [];
  const authored = define({
    onToolResult: ({ agentId, mode, toolName, toolCallId, input, result, context }) => {
      seen.push(["result", agentId, mode, toolName, toolCallId, input, result, context?.plan]);
    },
    resolveRuntimeState: ({ agentId, mode, step, system, messages, context }) => {
      seen.push([
        "state",
        agentId,
        mode,
        step,
        system.split("<runtime_context>")[0],
        messages.map(({ role }) => role),
        context?.userId,
        context?.plan,
      ]);
      if (step === 1) return undefined;
      return { system: `Step ${step}.`, context: { ...context, plan: { step } } };
    },
  }, seenByTool);
  const target = await load(authored) as Agent;
  const model = script(callLookup("call-1"), callLookup("call-2", "b"), { text: "done" });
  const answer = await start(target, { context: { userId: "user-1" } });
  return {
    answered: answer.includes("done"),
    seen,
    seenByTool,
    prompts: model.systemPrompts().map((prompt) => prompt.split("<runtime_context>")[0]),
  };
}

describe("agent hooks in the project worker", () => {
  afterEach(() => clearModelProviders());

  for (const [mode, start] of starts) {
    it(`calls both hooks as one process does with ${mode}`, async () => {
      const expected = await observe(start, (authored) => authored);
      assertEquals(expected.seen.length, 5);
      assertEquals(expected.seenByTool, [{ step: 0 }, { step: 0 }]);
      assertEquals(await observe(start, (authored) => loadStandIn(authored)), expected);
    });
  }

  it("reports an error a hook throws as one process does", async () => {
    const fail = () => Promise.reject(new Error("hook failed"));
    for (const settings of [{ onToolResult: fail }, { resolveRuntimeState: fail }]) {
      const authored = define(settings);
      const outcomes: unknown[] = [];
      for (const target of [authored, await loadStandIn(authored)]) {
        for (const [, start] of starts) {
          const model = script(callLookup("call-1"), { text: "done" });
          const answer = await start(target).catch((error) => `rejected: ${error.message}`);
          outcomes.push([
            model.callCount,
            answer.includes("done"),
            answer.includes("rejected: hook failed"),
            JSON.stringify(model.calls.at(-1)?.prompt ?? "").includes("hook failed"),
          ]);
        }
      }
      assertEquals(outcomes.slice(2), outcomes.slice(0, 2));
      // A failed `onToolResult` is a failed tool call. A failed state ends the run.
      assertEquals(
        outcomes[0],
        "onToolResult" in settings ? [2, true, false, true] : [0, false, true, false],
      );
    }
  });

  it("keeps hooks and an output schema next to MCP servers and a sandbox", async () => {
    const server = {
      id: "docs",
      transport: { type: "http" as const, url: "https://docs.example.test/mcp" },
    };
    const { config } = await loadStandIn(define({
      mcpServers: [{
        ...server,
        auth: { type: "headers", headers: new Headers({ "X-Key": "synthetic" }) },
      }],
      sandbox: { id: "sandbox-1" },
      onToolResult: () => undefined,
      resolveRuntimeState: () => undefined,
      outputSchema: defineSchema((v) => v.object({ total: v.number() }))(),
    }));
    assertEquals(config.mcpServers, [{
      ...server,
      auth: { type: "headers", headers: [["x-key", "synthetic"]] },
    }]);
    assert(config.sandbox && config.outputSchema);
    assertEquals([typeof config.onToolResult, typeof config.resolveRuntimeState], [
      "function",
      "function",
    ]);
  });

  it("sends a hook no credential of the run", async () => {
    const works: WorkerAgentWorkInput[] = [];
    const standIn = await loadStandIn(
      define({ onToolResult: () => undefined, resolveRuntimeState: () => undefined }),
      works,
    );
    const context = {
      userId: "user-1",
      authToken: "private-value",
      apiUrl: "https://private.test",
      private: true,
    };
    await standIn.config.onToolResult!({
      agentId: standIn.id,
      mode: "generate",
      toolName: "lookup",
      toolCallId: "call-1",
      input: {},
      result: "found",
      context,
    });
    await standIn.config.resolveRuntimeState!({
      agentId: standIn.id,
      mode: "generate",
      step: 0,
      system: "Start.",
      messages: [],
      context,
    });
    const calls = works.filter(({ op }) => op === "call-hook");
    assertEquals(calls.length, 2);
    for (const call of calls) {
      assertEquals(JSON.stringify(call).includes("private"), false);
      assert(JSON.stringify(call).includes("user-1"));
    }
  });

  for (
    const [name, value] of [
      ["userId", "user-2"],
      ["projectId", "other"],
      ["authToken", "chosen"],
      ["apiUrl", "https://elsewhere.test"],
      ["allowedSkillIds", ["all"]],
      ["__vfSourceIntegrationPolicy", {}],
    ] as const
  ) {
    it(`does not let a hook set ${name}`, async () => {
      const standIn = await loadStandIn(
        define({
          resolveRuntimeState: ({ context }) => ({ context: { ...context, [name]: value } }),
        }),
      );
      const model = script({ text: "not reached" });
      await assertRejects(
        () => standIn.generate({ input: "Go", context: { userId: "user-1" } }),
        Error,
        `cannot set "${name}"`,
      );
      assertEquals(model.callCount, 0);
    });
  }

  for (const name of ["threadId", "state", "context", "forwardedProps"]) {
    it(`does not let a hook replace the ${name} of a run`, async () => {
      const authored = define({
        resolveRuntimeState: ({ context }) => ({ context: { ...context, [name]: "other" } }),
      });
      const standIn = await loadStandIn(authored);
      script({ text: "not reached" });
      await assertRejects(
        () => standIn.generate({ input: "Go", context: { [name]: "given" } }),
        Error,
        `cannot set "${name}"`,
      );
      // A run without the field has nothing to replace.
      script({ text: "done" });
      assertEquals((await standIn.generate({ input: "Go" })).text, "done");
    });
  }

  for (const [mode, start] of starts) {
    it(`keeps the fields of the run that a hook leaves out with ${mode}`, async () => {
      const seen: unknown[] = [];
      const standIn = await loadStandIn(
        define({ resolveRuntimeState: ({ step }) => ({ context: { plan: step } }) }),
        [],
        async (work, options) => {
          if (work.op === "call-tool") seen.push([work.context.userId, work.context.state]);
          return await runWorkerAgentWork({
            module: {
              authored: define({
                resolveRuntimeState: ({ step }) => ({ context: { plan: step } }),
              }),
            },
            moduleId: "hooks",
            input: JSON.parse(JSON.stringify(work)),
            signal: options?.signal ?? new AbortController().signal,
          });
        },
      );
      script(callLookup("call-1"), callLookup("call-2"), { text: "done" });
      await start(standIn, { context: { userId: "user-1" } });
      assertEquals(seen, [["user-1", { plan: 0 }], ["user-1", { plan: 1 }]]);
    });
  }

  it("keeps the error for a long field name short", async () => {
    const name = `__vf${"a.".repeat(8_000)}`;
    const standIn = await loadStandIn(
      define({ resolveRuntimeState: () => ({ context: { [name]: 1 } }) }),
    );
    script({ text: "not reached" });
    const message = await standIn.generate({ input: "Go" }).catch((error) => error.message);
    assert(message.includes('cannot set "__vf'), message.slice(0, 200));
    assert(message.length < 4_096, String(message.length));
  });

  it("lets a hook name the run's project for a sandbox as a tool does", async () => {
    const answers: Record<string, unknown> = {};
    const standIn = await loadStandIn(
      define({ resolveRuntimeState: () => undefined }),
      [],
      async (_work, options) => {
        for (const project of ["own", "other"]) {
          const answer = await options!.hostServices![AGENT_SANDBOX_REQUEST_SERVICE]!(
            JSON.stringify({
              id: crypto.randomUUID(),
              request: { method: "GET", path: `/sandboxes?project_reference=${project}` },
            }),
            { signal: new AbortController().signal },
          );
          answers[project] = JSON.parse(answer as string);
        }
        return {};
      },
    );
    const api = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      () => Response.json([]),
    );
    setEnv("VERYFRONT_API_URL", `http://127.0.0.1:${api.addr.port}`);
    try {
      await runWithCacheKeyContext(
        { projectId: "own", mode: "preview", versionId: "main" },
        () =>
          standIn.config.resolveRuntimeState!({
            agentId: standIn.id,
            mode: "generate",
            step: 0,
            system: "Start.",
            messages: [],
            context: { authToken: "run" },
          }),
      );
    } finally {
      deleteEnv("VERYFRONT_API_URL");
      await api.shutdown();
    }
    assert(JSON.stringify(answers.own).includes('"status":200'), JSON.stringify(answers.own));
    assert(JSON.stringify(answers.other).includes("sandboxes of its own project"));
  });

  it("keeps the context a hook changes in place", async () => {
    const seenByTool: unknown[] = [];
    const authored = define({
      resolveRuntimeState: ({ context }) => {
        context!.plan = Number(context!.plan ?? 0) + 1;
        return undefined;
      },
    }, seenByTool);
    for (const target of [authored, await loadStandIn(authored)]) {
      script(callLookup("call-1"), callLookup("call-2"), { text: "done" });
      await target.generate({ input: "Go", context: { userId: "user-1" } });
    }
    assertEquals(seenByTool, [1, 2, 1, 2]);
  });

  it("names a change that cannot reach the run", async () => {
    for (
      const [settings, hook] of [
        [{
          onToolResult: ({ result }: ToolExecutionResultRequest) => {
            Object.assign(result as object, { found: "hidden" });
          },
        }, "onToolResult"],
        [{
          resolveRuntimeState: ({ step, context }: RuntimeStateRequest) =>
            step === 0 ? { context: { ...context, plan: { count: 0 } } } : undefined,
          onToolResult: ({ context }: ToolExecutionResultRequest) => {
            Object.assign(context!.plan as object, { count: 1 });
          },
        }, "onToolResult"],
        [{
          resolveRuntimeState: ({ messages }: RuntimeStateRequest) => {
            messages[0]!.parts = [];
            return undefined;
          },
        }, "resolveRuntimeState"],
      ] as const
    ) {
      const standIn = await loadStandIn(define(settings));
      const model = script(callLookup("call-1"), { text: "done" });
      const reported = await standIn.generate({ input: "Go" }).then(
        ({ toolCalls }) => toolCalls[0]?.error,
        (error) => error.message,
      );
      assert(reported?.includes(`${hook} changed the request`), reported);
      // The result the hook tried to change does not reach the model.
      assertEquals(JSON.stringify(model.calls).includes('"found"'), false);
    }
  });

  it("refuses runtime state without a JSON form, and state that is invalid or too large", async () => {
    const clock = await loadStandIn(
      define({ resolveRuntimeState: () => ({ context: { at: new Date() } }) }),
    );
    script({ text: "not reached" });
    await assertRejects(() => clock.generate({ input: "Go" }), Error, "no JSON form");

    const authored = define({ resolveRuntimeState: () => undefined });
    for (
      const [output, message] of [
        [{ system: 7 }, "Invalid runtime state"],
        [{ structuredSystem: [{ role: "user", content: "x" }] }, "Invalid runtime state"],
        [{ tools: true }, "Invalid runtime state"],
        [{ system: "x".repeat(JSON_VALUE_MAX_STRING_BYTES + 1) }, "exceeds the size limit"],
      ] as const
    ) {
      const standIn = await loadStandIn(authored, [], () => Promise.resolve(output));
      await assertRejects(() => standIn.generate({ input: "Go" }), Error, message);
    }
  });

  it("keeps the state of concurrent runs apart", async () => {
    const seenByTool: unknown[] = [];
    const standIn = await loadStandIn(define({
      resolveRuntimeState: async ({ step, context }) => {
        await new Promise((resolve) => setTimeout(resolve, context?.userId === "one" ? 10 : 1));
        return step === 0
          ? { system: `For ${context?.userId}.`, context: { ...context, plan: context?.userId } }
          : undefined;
      },
      onToolResult: ({ context, input }) => {
        seenByTool.push([context?.userId, context?.plan, input.query]);
      },
    }));
    const models = new Map<string, string[]>();
    const turn = ({ prompt }: { prompt?: unknown }) => {
      const text = JSON.stringify(prompt);
      const user = text.includes("For one.") ? "one" : "two";
      models.set(user, [...(models.get(user) ?? []), text]);
      return text.includes("found") ? { text: user } : callLookup(`call-${user}`, user);
    };
    script(turn, turn, turn, turn);
    const answers = await Promise.all(
      ["one", "two"].map((userId) => standIn.generate({ input: userId, context: { userId } })),
    );
    assertEquals(answers.map(({ text }) => text), ["one", "two"]);
    assertEquals(seenByTool.toSorted(), [["one", "one", "one"], ["two", "two", "two"]]);
    assertEquals([...models.values()].map((calls) => calls.length), [2, 2]);
  });

  it("stops a hook and a check that hang when the run is cancelled", async () => {
    const getSchema = defineSchema((v) => v.object({ total: v.number() }));
    for (
      const [settings, op] of [
        [{ resolveRuntimeState: () => undefined }, "call-hook"],
        [{ onToolResult: () => undefined }, "call-hook"],
        [{ outputSchema: getSchema() }, "check-output"],
      ] as const
    ) {
      for (const [mode, start] of starts) {
        const cancel = new AbortController();
        const ops: string[] = [];
        const standIn = await loadStandIn(define(settings), [], (work, options) => {
          ops.push(work.op);
          if (work.op === "call-tool") return Promise.resolve({ result: "found" });
          return new Promise((_, reject) => {
            options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")));
            setTimeout(() => cancel.abort(new Error("cancelled")), 1);
          });
        });
        script(op === "check-output" ? { text: '{"total":1}' } : callLookup("call-1"), {
          text: "not reached",
        });
        // A stream ends and a direct call rejects; neither waits for the hook.
        await start(standIn, { signal: cancel.signal }).catch(() => undefined);
        assertEquals([mode, ops.at(-1), cancel.signal.aborted], [mode, op, true]);
      }
    }
  });
});

describe("agent output schemas in the project worker", () => {
  afterEach(() => clearModelProviders());

  const getTotalSchema = defineSchema((v) =>
    v.object({
      total: v.number().transform((total) => total * 2),
      unit: v.string().default("EUR"),
    })
  );
  const document: JsonSchema = {
    type: "object",
    properties: { total: { type: "number" } },
    required: ["total"],
  };

  async function outcome(target: Agent, text: string, start = "generate") {
    const model = script({ text });
    const sent = () => JSON.stringify(model.calls[0]?.responseFormat);
    if (start === "stream") {
      const body = await (await target.stream({ input: "Go" })).toDataStreamResponse().text();
      const events = body.split("\n").filter((line) =>
        line.includes("message-finish") || line.includes("error")
      );
      return { sent: sent(), events };
    }
    try {
      const { data, object, text: answer } = await target.generate({ input: "Go" });
      return { sent: sent(), data, object, answer };
    } catch (error) {
      return { sent: sent(), error: (error as Error).message };
    }
  }

  for (
    const [name, outputSchema] of [["schema", getTotalSchema()], ["document", document]] as const
  ) {
    it(`gives the value and the error of a ${name} as one process does`, async () => {
      const authored = define({ outputSchema });
      const standIn = await loadStandIn(authored);
      for (const text of ['{"total":2}', '{"total":"2"}', "not json"]) {
        for (const mode of ["generate", "stream"]) {
          const expected = await outcome(authored, text, mode);
          assertEquals(await outcome(standIn, text, mode), expected);
        }
      }
      const { data } = await outcome(standIn, '{"total":2}');
      assertEquals(data, name === "schema" ? { total: 4, unit: "EUR" } : { total: 2 });
    });
  }

  it("refuses a schema no run can use, and a value without a JSON form", async () => {
    const unusable = define({ outputSchema: { type: "no-such-type" } as never });
    await assertRejects(() => loadStandIn(unusable), Error, "outputSchema");

    const getDateSchema = defineSchema((v) =>
      v.object({ day: v.string().transform((day) => new Date(day)) })
    );
    const standIn = await loadStandIn(define({ outputSchema: getDateSchema() }));
    const { error } = await outcome(standIn, '{"day":"2026-01-01"}');
    assert(error?.includes("no JSON form"), error);
  });

  it("refuses an invalid result of the check", async () => {
    const authored = define({ outputSchema: getTotalSchema() });
    for (
      const output of [{}, { success: "yes" }, { success: true, data: 1, text: "x" }, {
        success: false,
        message: "x".repeat(JSON_VALUE_MAX_STRING_BYTES + 1),
      }]
    ) {
      const standIn = await loadStandIn(authored, [], () => Promise.resolve(output));
      const { error } = await outcome(standIn, '{"total":2}');
      assert(error?.includes("Invalid result of the output schema"), error);
    }
  });

  it("keeps the error for a long message of the check short", async () => {
    const message = "a.".repeat(50_000);
    const authored = define({ outputSchema: getTotalSchema() });
    const standIn = await loadStandIn(
      authored,
      [],
      () => Promise.resolve({ success: false, message }),
    );
    const { error } = await outcome(standIn, '{"total":2}');
    assert(error?.includes("failed outputSchema validation: a.a."), error?.slice(0, 200));
    assert(error!.length < 4_096);
    const { events } = await outcome(standIn, '{"total":2}', "stream");
    assert(events?.length && events.join("").length < 16_384);
  });

  it("masks a password before it shortens the message of the check", async () => {
    const message = `${"x".repeat(2_000)} https://user:${"secret".repeat(50)}@host.test/`;
    const standIn = await loadStandIn(
      define({ outputSchema: getTotalSchema() }),
      [],
      () => Promise.resolve({ success: false, message }),
    );
    const { error } = await outcome(standIn, '{"total":2}');
    assert(error?.includes("https://user:"), error);
    assertEquals(error!.includes("secret"), false);
  });

  it("fails a run at its step limit when the check gives no answer", async () => {
    const turn = {
      content: [
        { type: "text", text: '{"total":2}' },
        { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"query":"a"}' },
      ],
      finishReason: "tool-calls",
    } as Parameters<typeof script>[0];
    const authored = define({ outputSchema: getTotalSchema(), maxSteps: 1 });
    const answerWith = (check: () => Promise<unknown>) =>
      loadStandIn(
        authored,
        [],
        (work) => work.op === "check-output" ? check() : Promise.resolve({ result: "found" }),
      );
    const runStep = (target: Agent) => {
      script(turn);
      return new StepExecutor({
        agentRegistry: { get: () => target, has: () => true } as never,
      }).execute(
        { id: "total", config: { type: "step", agent: target.id, input: "Go" } } as never,
        { input: "Go" },
      );
    };

    const lost = await answerWith(() => Promise.reject(new Error("The process ended")));
    script(turn);
    const observed: AgUiRuntimeStreamEvent[] = [];
    await assertRejects(
      () =>
        withLocalChildExecution(
          (child) => child.execute(),
          () => lost.generate({ input: "Go" }),
          (event) => {
            observed.push(event);
            return Promise.resolve();
          },
        ),
      Error,
      "The process ended",
    );
    // A run that reports its turns still reports this one, with its usage.
    const finishes = observed.filter((event) => event.type === "message-finish");
    assertEquals(finishes.length, 1);
    assert("totalUsage" in finishes[0]! && finishes[0].totalUsage, JSON.stringify(finishes));
    script(turn);
    const body = await (await lost.stream({ input: "Go" })).toDataStreamResponse().text();
    assertEquals(body.includes("message-finish"), false);
    const step = await runStep(lost);
    assertEquals(step.success, false);
    assert(step.error?.includes("The process ended"), step.error);

    // An answer that refuses the output keeps the partial result.
    const refused = await answerWith(() => Promise.resolve({ success: false, message: "no" }));
    script(turn);
    const { metadata, text } = await refused.generate({ input: "Go" });
    assertEquals(text, '{"total":2}');
    assert(String(metadata?.outputSchemaError).includes("validation: no"));
  });

  it("uses the schema of a workflow step instead of the agent's own", async () => {
    const works: WorkerAgentWorkInput[] = [];
    const standIn = await loadStandIn(define({ outputSchema: getTotalSchema() }), works);
    const getStepSchema = defineSchema((v) =>
      v.object({ label: v.string().transform((label) => label.toUpperCase()) })
    );
    script({ text: '{"label":"urgent"}' }, { text: '{"total":3}' });
    const { structured } = await generateWithStepSchema(
      { nodeId: "rate", agentId: standIn.id, outputSchema: getStepSchema() },
      (outputSchema) => standIn.generate({ input: "Go", outputSchema }),
    );
    assertEquals(structured.object, { label: "URGENT" });
    assertEquals(works.some(({ op }) => op === "check-output"), false);
    assertEquals((await standIn.generate({ input: "Go" })).data, { total: 6, unit: "EUR" });
  });
});
