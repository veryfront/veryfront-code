import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { agent, generateAgentRequest, streamAgentRequest } from "#veryfront/agent/factory.ts";
import { generateAgentInvocation } from "#veryfront/agent/request-calls.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type { Agent, AgentConfig, AgentMcpServerConfig } from "#veryfront/agent/types.ts";
import type { Resource } from "#veryfront/resource";
import type { Prompt } from "#veryfront/prompt";
import {
  JSON_VALUE_MAX_NODES,
  JSON_VALUE_MAX_STRING_BYTES,
} from "#veryfront/schemas/json-value.ts";
import { createRuntimeAgentDefinitionFromAgent } from "#veryfront/agent/project/agent-runtime.ts";
import { MAX_WORKER_MCP_SERVERS } from "./worker-agent-mcp-servers.ts";
import { runWorkerAgentWork } from "./worker-agent-work.ts";
import {
  assertWorkerAgentSupported,
  checkAgentWhenStarted,
  describeWorkerToolRefusal,
  getWorkerToolInputCheck,
  loadWorkerAgentModule,
  toolTestContext,
} from "./worker-agent-stand-ins.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { Tool, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import {
  AGENT_KNOWLEDGE_SEARCH_SERVICE,
  AGENT_SANDBOX_REQUEST_SERVICE,
  AGENT_TOOL_DATA_EVENT_SERVICE,
  AGENT_TOOL_PLATFORM_CALL_SERVICE,
} from "./worker-agent-work-protocol.ts";

async function publishFromWorker(
  event: ToolExecutionDataEvent,
  received: ToolExecutionDataEvent[],
) {
  const module = await loadWorkerAgentModule(async (work, options) => {
    if (work.op === "describe-module") {
      return {
        items: [{
          kind: "tool",
          exportNames: ["lookup"],
          tool: {
            id: "lookup",
            description: "Look up a project",
            parameters: { type: "object", properties: {} },
            parsesInput: true,
            unsupported: [],
          },
        }],
      };
    }
    const publish = options?.hostServices?.[AGENT_TOOL_DATA_EVENT_SERVICE];
    if (!publish) throw new Error("Missing tool event publisher");
    await publish(JSON.stringify(event), { signal: new AbortController().signal });
    return { result: "done" };
  });
  await (module.lookup as Tool).execute({}, {
    publishDataEvent: (published) => {
      received.push(published);
    },
  });
}

describe("project worker tool data events", () => {
  it("passes ordinary progress and named project data through unchanged", async () => {
    const received: ToolExecutionDataEvent[] = [];
    const events = [
      { type: "started" },
      { type: "progress", name: "lookup.progress", value: { count: 2 } },
    ];
    for (const event of events) await publishFromWorker(event, received);
    assertEquals(received, events);
  });

  for (
    const event of [
      {
        type: "progress",
        name: "veryfront.input_request.lifecycle",
        value: { action: "created", inputRequest: { id: "form" } },
      },
      { type: "veryfront.tool-approval.request.v1", name: "lookup.progress" },
      { type: "progress", name: "tool-call-status" },
      { type: "progress", name: "veryfront.manual_pause" },
      { type: "RunFinished" },
      { type: "progress", name: "RUN_ERROR" },
      { type: "progress", model: "fixture/model" },
    ]
  ) {
    it(`refuses reserved data for ${event.type} / ${event.name ?? "unnamed"}`, async () => {
      const received: ToolExecutionDataEvent[] = [];
      await assertRejects(
        () => publishFromWorker(event, received),
        Error,
        "Invalid tool data event",
      );
      assertEquals(received, []);
    });
  }
});

function loadFromWorker(module: Record<string, unknown>) {
  return loadWorkerAgentModule(async (work) => {
    const output = await runWorkerAgentWork({
      module,
      moduleId: "declarations",
      input: work,
      signal: new AbortController().signal,
    });
    return JSON.parse(JSON.stringify(output));
  });
}

describe("project worker MCP results", () => {
  it("rejects malformed or oversized resource and prompt results", async () => {
    let output: unknown;
    const loaded = await loadWorkerAgentModule((work) =>
      Promise.resolve(
        work.op === "describe-module"
          ? {
            items: [
              { kind: "resource", exportNames: ["info"], resource: { description: "Info" } },
              { kind: "prompt", exportNames: ["greet"], prompt: { description: "Greet" } },
            ],
          }
          : output,
      )
    );
    const info = loaded.info as Resource;
    const greet = loaded.greet as Prompt;
    for (const invalid of [{}, { result: "x".repeat(JSON_VALUE_MAX_STRING_BYTES + 1) }]) {
      output = invalid;
      await assertRejects(() => info.load({}), Error, "Invalid resource result");
    }
    for (
      const invalid of [
        { content: 3 },
        { content: "x".repeat(JSON_VALUE_MAX_STRING_BYTES + 1) },
        { content: "é".repeat(JSON_VALUE_MAX_STRING_BYTES / 2 + 1) },
      ]
    ) {
      output = invalid;
      await assertRejects(() => greet.getContent(), Error, "Invalid prompt result");
    }
  });
});

describe("project worker system prompts", () => {
  it("accepts valid system prompts up to the size limit", async () => {
    let system: unknown = "x".repeat(JSON_VALUE_MAX_STRING_BYTES);
    const loaded = await loadWorkerAgentModule((work) =>
      Promise.resolve(
        work.op === "describe-module"
          ? {
            items: [{
              kind: "agent",
              exportNames: ["helper"],
              config: { id: "long-prompt-agent", model: "test/model" },
              systemFunction: true,
              inlineTools: {},
              unsupported: [],
            }],
          }
          : { system },
      )
    );
    const resolve = (loaded.helper as Agent).config.system as () => Promise<unknown>;

    assertEquals(await resolve(), system);
    system = "x".repeat(JSON_VALUE_MAX_STRING_BYTES + 1);
    await assertRejects(resolve, Error, "The system prompt exceeds the size limit");

    for (const invalid of [3, true, { content: "text" }, [{ role: "system" }]]) {
      system = invalid;
      await assertRejects(resolve, Error, "Invalid system prompt");
    }

    const messages = [{
      role: "system",
      content: "text",
      providerOptions: { test: { cache: true } },
      name: "kept",
    }];
    const loose = [{ content: "text" }, { content: "text", providerOptions: null }];
    for (const valid of ["", null, false, 0, [], messages, loose]) {
      system = valid;
      assertEquals(await resolve(), valid);
    }
    system = undefined;
    assertEquals(await resolve(), null);

    // The size is checked before the shape.
    system = Array.from({ length: JSON_VALUE_MAX_NODES + 1 }, () => 0);
    await assertRejects(resolve, Error, "The system prompt exceeds the size limit");
  });

  it("treats a function that returns no text as the agent itself does", async () => {
    const values: unknown[] = ["", false, 0, null, undefined];
    const outcomes: unknown[][] = [[], []];
    for (const value of values) {
      const authored = agent({
        id: "worker-empty-prompt-agent",
        model: "test/model",
        system: () => value as string,
        skills: false,
      });
      const standIn = (await loadFromWorker({ authored })).authored as Agent;
      for (const [index, target] of [authored, standIn].entries()) {
        const model = scriptedModel([{ text: "Hello." }], { modelId: "test/model" });
        registerModelProvider("test", () => model);
        try {
          await target.generate({ input: "Hello" });
        } finally {
          clearModelProviders();
        }
        const definition = await createRuntimeAgentDefinitionFromAgent(target).then(
          ({ instructions }) => instructions,
          () => "not defined",
        );
        outcomes[index]!.push([
          model.systemPrompts()[0]?.split("<runtime_context>")[0],
          definition,
        ]);
      }
    }
    assertEquals(outcomes[1], outcomes[0]);
    assertEquals(outcomes[0]!.slice(0, 3), [["", ""], ["", "not defined"], ["", "not defined"]]);
  });
});

describe("project worker agent answers", () => {
  it("keeps the answers an agent declares for the workflow steps that run it", async () => {
    const triage = agent({
      id: "worker-answers-agent",
      model: "test/model",
      system: "Rate the ticket.",
      answers: ["Urgent", "Normal", "Low"],
    });
    const loaded = await loadFromWorker({ triage });
    const standIn = loaded.triage as Agent;
    assertWorkerAgentSupported(standIn);
    assertEquals(standIn.config.answers, ["Urgent", "Normal", "Low"]);
  });
});

describe("project worker plain agent settings", () => {
  const define = (settings: Partial<AgentConfig>) =>
    agent({
      id: "worker-plain-agent",
      model: "plain/model",
      system: "Help.",
      skills: false,
      ...settings,
    });

  async function loadStandIn(authored: Agent): Promise<Agent> {
    const standIn = (await loadFromWorker({ authored })).authored as Agent;
    checkAgentWhenStarted(standIn);
    return standIn;
  }

  /** Runs `start` against a model that answers every call, and returns what the model was sent. */
  async function recordCalls(start: () => Promise<unknown>) {
    const model = scriptedModel(
      Array.from({ length: 8 }, () => ({ text: "Noted." })),
      { modelId: "plain/model" },
    );
    registerModelProvider("plain", () => model);
    try {
      await start();
      return {
        conversations: model.calls.map(({ prompt }) =>
          ["first", "second", "third"].filter((text) => JSON.stringify(prompt).includes(text))
        ),
        // The clock at the end differs between calls.
        systemPrompts: model.systemPrompts().map((prompt) => prompt.split("<runtime_context>")[0]),
        outputTokens: model.calls.map(({ maxOutputTokens }) => maxOutputTokens),
      };
    } finally {
      clearModelProviders();
    }
  }

  const inTurn = async (start: (input: string) => Promise<unknown>) => {
    for (const input of ["first", "second", "third"]) await start(input);
  };

  for (
    const [memory, direct] of [
      [{ type: "conversation", maxMessages: 50 }, [["first"], ["first", "second"], [
        "first",
        "second",
        "third",
      ]]],
      [{ type: "buffer", maxMessages: 2 }, [["first"], ["second"], ["third"]]],
      [{ type: "conversation", enabled: false }, [["first"], ["second"], ["third"]]],
    ] satisfies [AgentConfig["memory"], string[][]][]
  ) {
    it(`shares a conversation only where the agent itself does with ${JSON.stringify(memory)}`, async () => {
      const authored = define({ memory });
      for (const target of [authored, await loadStandIn(authored)]) {
        await target.clearMemory();
        const calls = await recordCalls(() => inTurn((input) => target.generate({ input })));
        assertEquals(calls.conversations, direct);

        // A request never sees direct calls, another request or one it overlaps.
        const alone = [["first"], ["second"], ["third"]];
        const requests = await recordCalls(() =>
          inTurn((input) => generateAgentRequest(target, { input }))
        );
        assertEquals(requests.conversations, alone);
        const overlapping = await recordCalls(() =>
          Promise.all(
            ["first", "second", "third"].map(async (input) => {
              const stream = await streamAgentRequest(target, { input });
              await stream.toDataStreamResponse().text();
            }),
          )
        );
        assertEquals(overlapping.conversations.toSorted(), alone);
      }
    });
  }

  it("keeps the memory of each loaded module apart", async () => {
    const authored = define({ memory: { type: "conversation" } });
    const [one, other] = [await loadStandIn(authored), await loadStandIn(authored)];
    const calls = await recordCalls(async () => {
      await one.generate({ input: "first" });
      await other.generate({ input: "second" });
    });
    assertEquals(calls.conversations, [["first"], ["second"]]);
  });

  it("applies context, edge and memory limits as the agent itself does", async () => {
    const edge = { enabled: true, maxSteps: 1 };
    const authored = define({
      edge,
      memory: { type: "conversation", maxTokens: 321 },
      projectContext: { projectId: "docs-project", branchId: "draft" },
      environmentContext: "Region: north",
    });
    const standIn = await loadStandIn(authored);
    assertEquals(standIn.config.edge, edge);
    const expected = await recordCalls(() => authored.generate({ input: "first" }));
    assertEquals(
      await recordCalls(() => standIn.generate({ input: "first" })),
      expected,
    );
    assertEquals(expected.outputTokens, [321]);
    assertEquals(expected.systemPrompts[0]?.includes('project_reference: "docs-project"'), true);
    assertEquals(expected.systemPrompts[0]?.includes("Region: north"), true);
  });

  it("stops at the step limit of edge", async () => {
    const lookup = tool({
      id: "worker-plain-lookup",
      description: "Look up a record.",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => "found",
    });
    const authored = define({
      edge: { enabled: true, maxSteps: 2 },
      maxSteps: 5,
      tools: { lookup },
    });
    for (const target of [authored, await loadStandIn(authored)]) {
      const model = scriptedModel(
        Array.from({ length: 5 }, (_, index) => ({
          toolCalls: [{ id: `call-${index}`, name: "lookup", input: {} }],
        })),
        { modelId: "plain/model" },
      );
      registerModelProvider("plain", () => model);
      try {
        await target.generate({ input: "first" }).catch(() => undefined);
      } finally {
        clearModelProviders();
      }
      assertEquals(model.callCount, 2);
    }
  });

  for (
    const [name, value] of [
      ["memory", { type: "redis" }],
      ["memory", { type: "conversation", maxMessages: -1 }],
      ["memory", "conversation"],
      ["edge", { enabled: true, maxSteps: 0 }],
      ["edge", { enabled: "yes" }],
      ["projectContext", { projectId: 7 }],
      ["projectContext", ["docs-project"]],
      ["environmentContext", { region: "north" }],
      ["environmentContext", []],
      ["mcpServers", [{ kind: "veryfront-api", id: "other" }]],
      ["mcpServers", [{ id: "docs", transport: { type: "http" } }]],
      ["mcpServers", [{
        id: "docs",
        transport: { type: "stdio", url: "https://docs.example.test" },
      }]],
      ["mcpServers", [{
        kind: "veryfront-api",
        transport: { type: "http", url: "https://docs.example.test" },
      }]],
      ["sandbox", { id: "sandbox-1", endpoint: "https://sandbox.example.test" }],
    ] as const
  ) {
    it(`refuses ${name} set to ${JSON.stringify(value)}`, async () => {
      const loaded = await loadWorkerAgentModule(() =>
        Promise.resolve({
          items: [{
            kind: "agent",
            exportNames: ["default"],
            config: { id: "worker-invalid-agent", system: "Help.", skills: false, [name]: value },
            systemFunction: false,
            inlineTools: {},
            unsupported: [],
          }],
        })
      );
      const standIn = loaded.default as Agent;
      assertEquals(Object.hasOwn(standIn.config, name), false);
      await assertRejects(
        () => Promise.resolve().then(() => assertWorkerAgentSupported(standIn)),
        Error,
        `cannot run in a project worker: ${name}`,
      );
    });
  }

  it("keeps MCP servers with fixed values", async () => {
    const http = (
      id: string,
      auth?: NonNullable<Extract<AgentMcpServerConfig, { transport: unknown }>["auth"]>,
    ) => ({
      id,
      transport: { type: "http" as const, url: `https://${id}.example.test/mcp` },
      ...(auth ? { auth } : {}),
    });
    const servers: AgentMcpServerConfig[] = [
      http("open"),
      http("token", { type: "bearer", token: "synthetic" }),
      http("record", { type: "headers", headers: { "X-Key": "synthetic" } }),
      http("pairs", { type: "headers", headers: [["X-Key", "synthetic"]] }),
      {
        ...http("limited"),
        kind: "http",
        toolPolicy: {
          allow: ["search"],
          deny: ["remove"],
          approval: { tools: ["search"] },
          approvalPolicy: { approvers: [{ kind: "role", role: "admin" }] },
        },
      },
      { kind: "veryfront-api", toolPolicy: { allow: ["get_file"] } },
      { kind: "veryfront-studio", required: false },
    ];
    const standIn = await loadStandIn(define({ mcpServers: servers }));
    assertWorkerAgentSupported(standIn);
    assertEquals(standIn.config.mcpServers, servers);

    const objects = await loadStandIn(define({
      mcpServers: [
        http("object", { type: "headers", headers: new Headers({ "X-Key": "synthetic" }) }),
      ],
    }));
    assertWorkerAgentSupported(objects);
    assertEquals(objects.config.mcpServers, [
      http("object", { type: "headers", headers: [["x-key", "synthetic"]] }),
    ]);
  });

  it("refuses MCP servers with a credential that is not set", async () => {
    const transport = { type: "http", url: "https://docs.example.test/mcp" };
    const unset = undefined;
    for (
      const auth of [
        unset,
        {},
        { type: "bearer", token: unset },
        { type: "bearer", token: "" },
        { type: "bearer", token: " " },
        { type: "headers", headers: unset },
        { type: "headers", headers: {} },
        { type: "headers", headers: [] },
        { type: "headers", headers: new Headers() },
        { type: "headers", headers: { "X-Key": unset } },
        { type: "headers", headers: { "X-Other": "synthetic", "X-Key": unset } },
        { type: "headers", headers: [["X-Key", unset]] },
        // A module in JavaScript can pass any value.
        { type: "headers", headers: new Headers({ "X-Key": unset! }) },
      ]
    ) {
      const mcpServers = [{ id: "docs", transport, auth }] as unknown as AgentMcpServerConfig[];
      const standIn = await loadStandIn(define({ mcpServers }));
      assertEquals(Object.hasOwn(standIn.config, "mcpServers"), false, JSON.stringify(auth));
      await assertRejects(
        () => standIn.generate({ input: "first" }),
        Error,
        "cannot run in a project worker: mcpServers",
      );
    }
  });

  it("refuses MCP servers with functions or more servers than the limit", async () => {
    const url = "https://docs.example.test/mcp";
    const transport = { type: "http" as const, url };
    for (
      const mcpServers of [
        [{ id: "docs", transport: { type: "http", url: () => url } }],
        [{ id: "docs", transport, auth: { type: "bearer", token: () => "synthetic" } }],
        [{ id: "docs", transport, auth: { type: "headers", headers: () => ({}) } }],
        Array.from({ length: MAX_WORKER_MCP_SERVERS + 1 }, (_, i) => ({ id: `d${i}`, transport })),
      ] satisfies AgentMcpServerConfig[][]
    ) {
      const standIn = await loadStandIn(define({ mcpServers }));
      assertEquals(Object.hasOwn(standIn.config, "mcpServers"), false);
      await assertRejects(
        () => standIn.generate({ input: "first" }),
        Error,
        "cannot run in a project worker: mcpServers",
      );
    }
  });

  it("refuses every start of an agent with memory whose tool cannot run", async () => {
    const decides = tool({
      id: "worker-plain-decides",
      description: "Decide.",
      inputSchema: defineSchema((v) => v.object({}))(),
      approval: () => "not-required",
      execute: () => "decided",
    });
    const standIn = await loadStandIn(
      define({ memory: { type: "conversation" }, tools: { decides } }),
    );
    for (const start of [generateAgentInvocation, generateAgentRequest, streamAgentRequest]) {
      const { conversations } = await recordCalls(() =>
        assertRejects(() => start(standIn, { input: "first" }), Error, "approval function")
      );
      assertEquals(conversations, []);
    }
  });
});

describe("project worker delegated declarations", () => {
  it("keeps test input checks and calls offline without restricting the next agent call", async () => {
    const loaded = await loadWorkerAgentModule(async (work, options) => {
      if (work.op === "describe-module") {
        return {
          items: [{
            kind: "tool",
            exportNames: ["lookup"],
            tool: { description: "Lookup", parameters: {}, parsesInput: false, unsupported: [] },
          }],
        };
      }
      if (work.op === "check-tool-input") return { valid: options?.offline === true };
      const services = options!.hostServices!;
      const invoke = services[AGENT_TOOL_PLATFORM_CALL_SERVICE]!;
      const reply = await invoke(JSON.stringify({ name: "lookup", input: {} }), {
        signal: new AbortController().signal,
      });
      return {
        result: {
          offline: options?.offline,
          knowledge: AGENT_KNOWLEDGE_SEARCH_SERVICE in services,
          sandbox: AGENT_SANDBOX_REQUEST_SERVICE in services,
          admitted: JSON.parse(String(reply)).result === "ok",
        },
      };
    });
    const lookup = loaded.lookup as Tool;
    const context = { executePlatformTool: () => Promise.resolve("ok") };
    assertEquals(await getWorkerToolInputCheck(lookup)!({}), true);
    assertEquals(await lookup.execute({}, { ...context, ...toolTestContext }), {
      offline: true,
      knowledge: false,
      sandbox: false,
      admitted: false,
    });
    assertEquals(await lookup.execute({}, context), {
      offline: false,
      knowledge: true,
      sandbox: true,
      admitted: true,
    });
  });

  it("isolates invalid integration declarations from other tools in the module", async () => {
    const makeTool = (id: string, delegatedIntegrationTools?: string[]) =>
      tool({
        id,
        description: "Look up a record.",
        inputSchema: defineSchema((v) => v.object({}))(),
        delegatedIntegrationTools,
        execute: () => "done",
      });
    const limit = Array.from({ length: 1024 }, (_, i) => `app__op${i}`);
    limit[0] = "x".repeat(1024);
    const loaded = await loadFromWorker({
      valid: makeTool("ordinary"),
      maximum: makeTool("maximum", limit),
      oversized: makeTool("oversized", [...limit, "github__search"]),
      emptyName: makeTool("empty-name", [""]),
      longName: makeTool("long-name", ["x".repeat(1025)]),
    });
    assertEquals(await (loaded.valid as Tool).execute({}, {}), "done");
    assertEquals((loaded.maximum as Tool).delegatedIntegrationTools, limit);
    for (const bad of [loaded.oversized, loaded.emptyName, loaded.longName] as Tool[]) {
      assertEquals(bad.delegatedIntegrationTools, undefined);
      await assertRejects(() => bad.execute({}, {}), Error, "delegatedIntegrationTools");
    }
  });

  it("refuses integration dependencies even when the worker omits the refusal", async () => {
    const loaded = await loadWorkerAgentModule(async (work) => {
      if (work.op !== "describe-module") throw new Error("Project code must not execute");
      return {
        items: [{
          kind: "tool",
          exportNames: ["connected"],
          tool: {
            description: "Look up a connected record.",
            parameters: {},
            parsesInput: true,
            delegatedIntegrationTools: ["github__search"],
            unsupported: [],
          },
        }],
      };
    });
    const connected = loaded.connected as Tool;
    await assertRejects(() => connected.execute({}, {}), Error, "delegatedIntegrationTools");
  });

  it("preserves standalone and inline integration dependencies while refusing execution", async () => {
    const dependencies = ["github__list_issues", "slack__search_messages"];
    const connected = tool({
      id: "worker-connected-lookup",
      description: "Look up connected records.",
      inputSchema: defineSchema((v) => v.object({}))(),
      delegatedIntegrationTools: dependencies,
      execute: () => {
        throw new Error("Project code must not execute");
      },
    });
    const helper = agent({
      id: "worker-connected-agent",
      model: "test/model",
      system: "Help.",
      tools: { connected },
    });
    const loaded = await loadFromWorker({ helper, connected });
    const inline = (loaded.helper as Agent).config.tools as Record<string, Tool>;
    for (const standIn of [loaded.connected as Tool, inline.connected!]) {
      assertEquals(standIn.delegatedIntegrationTools, dependencies);
      assertEquals(Object.isFrozen(standIn.delegatedIntegrationTools), true);
      assertEquals(Reflect.set(standIn, "delegatedIntegrationTools", []), false);
      assertEquals(describeWorkerToolRefusal(standIn)?.includes("delegatedIntegrationTools"), true);
      await assertRejects(() => standIn.execute({}, {}), Error, "delegatedIntegrationTools");
    }
  });

  it("preserves a maximum-length audience scope across module discovery", async () => {
    const prefix = "https://example.com/";
    const audience = `${prefix}${"a".repeat(2048 - prefix.length)}` as const;
    const scope = "r".repeat(128);
    const reference = `${audience}#${scope}` as const;
    const lookup = tool({
      id: "worker-audience-lookup",
      description: "Look up a record.",
      inputSchema: defineSchema((v) => v.object({}))(),
      actsForPerson: [reference],
      execute: () => "done",
    });
    const actsForPeople = { audiences: { [audience]: { read: [scope] } } };
    const helper = agent({
      id: "worker-audience-agent",
      model: "test/model",
      system: "Help.",
      actsForPeople,
      tools: { lookup },
    });
    const loaded = await loadFromWorker({ helper, lookup });
    const definition = await createRuntimeAgentDefinitionFromAgent(loaded.helper as Agent);
    assertEquals(definition.actsForPeople, actsForPeople);
    assertEquals((loaded.lookup as Tool).actsForPerson, [reference]);
  });

  it("keeps agent metadata and starts its ordinary prompt without granting person access", async () => {
    const search = tool({
      id: "worker-declared-search",
      description: "Search if person access is available.",
      inputSchema: defineSchema((v) => v.object({}))(),
      actsForPerson: ["projects.search"],
      execute: (_input, context) => ({ personAccess: context?.asPerson !== undefined }),
    });
    const helper = agent({
      id: "worker-declared-agent",
      model: "test/model",
      system: "Help.",
      skills: true,
      actsForPeople: { read: ["projects.search"] },
      tools: { search },
    });
    const loaded = await loadFromWorker({ helper, search });
    const standIn = loaded.helper as Agent;
    assertWorkerAgentSupported(standIn);
    const definition = await createRuntimeAgentDefinitionFromAgent(standIn);
    assertEquals(definition.model, "test/model");
    assertEquals(definition.skills, true);
    assertEquals(definition.instructions, "Help.");
    assertEquals(definition.actsForPeople, { read: ["projects.search"] });
    registerModelProvider("test", () => ({
      provider: "test",
      modelId: "test/model",
      doGenerate: () =>
        Promise.resolve({
          content: [{ type: "text", text: "Hello." }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }),
      doStream: () => Promise.reject(new Error("unused")),
    }));
    try {
      const response = await standIn.generate({ input: "Hello" });
      assertEquals(response.text, "Hello.");
    } finally {
      clearModelProviders();
    }
    const standInTool = loaded.search as Tool;
    assertEquals(standInTool.actsForPerson, ["projects.search"]);
    assertEquals(describeWorkerToolRefusal(standInTool), undefined);
    assertEquals(await standInTool.execute({}, {}), { personAccess: false });
  });
});
