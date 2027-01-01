import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { agent } from "#veryfront/agent/factory.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import type { Resource } from "#veryfront/resource";
import type { Prompt } from "#veryfront/prompt";
import { JSON_VALUE_MAX_STRING_BYTES } from "#veryfront/schemas/json-value.ts";
import { createRuntimeAgentDefinitionFromAgent } from "#veryfront/agent/project/agent-runtime.ts";
import { runWorkerAgentWork } from "./worker-agent-work.ts";
import {
  assertWorkerAgentSupported,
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
