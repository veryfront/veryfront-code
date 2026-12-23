import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { ExecutorOperation } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { createExecutorChannel } from "../executor/channel.ts";
import type { ExecutorRuntimeInstall } from "./executor-runtime-install-schema.ts";
import { createExecutorRuntimeFacades } from "./executor-runtime-facades.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { createExecutorPersistenceBroker } from "./executor-persistence-bridge.ts";
import type { ProviderReplayCheckpoint } from "../runtime/provider-replay.ts";
import { peekVeryfrontCloudCatalog } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import type { VeryfrontCloudCatalogScopeKey } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";

const binding = {
  allocationId: "facade-allocation",
  invocationId: "facade-invocation",
  generation: 1,
};
const modelId = "veryfront-cloud/openai/synthetic-model";
const syntheticOutputSchema = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
};
function installation(): ExecutorRuntimeInstall {
  return {
    version: 1,
    binding,
    root: "project",
    owner: { scopeKind: "global", serviceName: "veryfront-agent" },
    source: { type: "release", releaseId: "release-1" },
    grant: {
      agentId: "coder",
      defaultModelId: modelId,
      maxSteps: 3,
      models: [{ id: modelId, maxOutputTokens: 100, providerToolNames: [] }],
      allowedToolNames: ["read"],
      hostToolFacadeIds: ["host"],
      remoteToolSourceIds: ["remote"],
      execution: { kind: "ephemeral", projectId: null },
    },
    capabilities: { persistence: {} },
  };
}
function channels(
  sources = ["host", "remote"],
  persistenceOperations: ReadonlyMap<string, ExecutorOperation> = new Map(),
) {
  const toBroker = new TransformStream<Uint8Array, Uint8Array>();
  const toExecutor = new TransformStream<Uint8Array, Uint8Array>();
  let executions = 0;
  const toolCalls: JsonValue[] = [];
  let writes = 0;
  const operations = new Map<string, ExecutorOperation>([
    ["persistence.initial-checkpoints", {
      mode: "stream",
      async *handle() {
        yield { type: "complete" };
      },
    }],
    ["persistence.tool-exposure-checkpoint", {
      mode: "unary",
      handle(input) {
        writes++;
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error("Invalid fixture request");
        }
        return { acknowledged: true, sequence: input.sequence! };
      },
    }],
    ["model.metadata", {
      mode: "unary",
      handle: () => [{
        id: modelId,
        modelId: "synthetic-model",
        provider: "openai",
        specificationVersion: "v3",
      }],
    }],
    ["tool.sources", {
      mode: "stream",
      async *handle(): AsyncGenerator<JsonValue> {
        for (const sourceId of sources) yield { type: "source", sourceId };
        yield { type: "complete" };
      },
    }],
    ["tool.list", {
      mode: "stream",
      async *handle(): AsyncGenerator<JsonValue> {
        yield {
          type: "tool",
          definition: {
            name: "read",
            title: "Read value",
            description: "Read a synthetic value",
            annotations: { readOnlyHint: true },
            discovery: { version: 1, type: "platform", domain: "files", resource: "Files" },
            parameters: { type: "object", properties: {} },
            outputSchema: syntheticOutputSchema,
          },
        };
        yield { type: "complete" };
      },
    }],
    ["tool.execute", {
      mode: "stream",
      async *handle(input) {
        toolCalls.push(input);
        executions++;
        yield { type: "result", result: "synthetic-result" };
      },
    }],
  ]);
  for (const [name, operation] of persistenceOperations) operations.set(name, operation);
  const broker = createExecutorChannel({
    binding,
    operations,
    transport: { readable: toBroker.readable, writable: toExecutor.writable },
  });
  const executor = createExecutorChannel({
    binding,
    transport: { readable: toExecutor.readable, writable: toBroker.writable },
  });
  return {
    broker,
    executor,
    toolCalls,
    get executions() {
      return executions;
    },
    get writes() {
      return writes;
    },
    async close() {
      broker.close();
      executor.close();
      await Promise.all([broker.settled, executor.settled]);
    },
  };
}

it("constructs model and host/remote tool facades only for the installed IDs", async () => {
  const pair = channels();
  try {
    const facades = await createExecutorRuntimeFacades({
      input: installation(),
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    assertEquals(hasTrustedHostToolProvenance(facades.hostTools.get("host")!.read), false);
    assertEquals(hasTrustedPlatformSource(facades.remoteToolSources.get("remote")!), false);
    assertEquals([...facades.hostTools.keys()], ["host"]);
    assertEquals([...facades.remoteToolSources.keys()], ["remote"]);
    const read = facades.hostTools.get("host")!.read!;
    assertEquals(read.inputSchemaJson, { type: "object", properties: {} });
    assertEquals<unknown>(read.outputSchemaJson, syntheticOutputSchema);
    const materialized = createToolsFromHostDefinitions(facades.hostTools.get("host")!).read!;
    // A destructive approval rule reads these hints, and an approval shows this title, here as when the tool runs
    // locally.
    assertEquals(read.mcp, { title: "Read value", annotations: { readOnlyHint: true } });
    assertEquals(materialized.mcp?.annotations, { readOnlyHint: true });
    assertEquals(materialized.mcp?.title, "Read value");
    assertEquals<unknown>(
      toolToProviderDefinition(materialized).outputSchema,
      syntheticOutputSchema,
    );
    assertEquals(await read.execute!({}, { toolCallId: "call-1" }), "synthetic-result");
    assertEquals(pair.executions, 1);
    const remote = facades.remoteToolSources.get("remote")!;
    assertEquals((await remote.listTools()).length, 1);
    assertEquals(facades.hostTools.get("host")?.read?.discovery, {
      version: 1,
      type: "platform",
      domain: "files",
      resource: "Files",
    });
    assertEquals(await remote.executeTool("read", {}), "synthetic-result");
    await facades.cleanup();
    await assertRejects(async () => {
      await read.execute!({}, { toolCallId: "late" });
    });
    await assertRejects(() => remote.listTools());
    await assertRejects(() => remote.executeTool("read", {}));
    assertEquals(pair.executions, 2);
  } finally {
    await pair.close();
  }
});

it("snapshots project context source grants and forwards only each current call's skill fields", async () => {
  const pair = channels();
  const projectContextSources = new Set(["remote"]);
  try {
    const pending = createExecutorRuntimeFacades({
      input: installation(),
      channel: pair.executor,
      signal: pair.executor.signal,
      projectContextSources,
    });
    projectContextSources.clear();
    projectContextSources.add("host");
    const facades = await pending;
    try {
      const currentContexts: ToolExecutionContext[] = [
        {
          activeSkillId: "skill",
          activeSkillToolAvailability: { hasActiveSkill: true, scripts: ["scripts/check.ts"] },
        },
        { activeSkillToolAvailability: { hasActiveSkill: false, references: [], scripts: [] } },
        {},
      ];
      for (const current of currentContexts) {
        await facades.remoteToolSources.get("remote")!.executeTool("read", {}, {
          ...current,
          authToken: "<TOKEN>",
          userId: "caller-user",
        });
        const call = pair.toolCalls.at(-1);
        assert(call && typeof call === "object" && !Array.isArray(call));
        assertEquals<unknown>(
          call.projectContext,
          Object.keys(current).length ? current : undefined,
        );
        assertEquals(Object.hasOwn(call, "authToken"), false);
        assertEquals(Object.hasOwn(call, "userId"), false);
        await facades.hostTools.get("host")!.read!.execute!({}, current);
        const hostCall = pair.toolCalls.at(-1);
        assert(hostCall && typeof hostCall === "object" && !Array.isArray(hostCall));
        assertEquals(Object.hasOwn(hostCall, "projectContext"), false);
      }
    } finally {
      await facades.cleanup();
    }
  } finally {
    await pair.close();
  }
});

it("rejects an incomplete or expanded tool source grant", async () => {
  for (const sources of [["host"], ["host", "remote", "ungranted"]]) {
    const pair = channels(sources);
    try {
      await assertRejects(() =>
        createExecutorRuntimeFacades({
          input: installation(),
          channel: pair.executor,
          signal: pair.executor.signal,
        })
      );
      assertEquals(pair.executions, 0);
    } finally {
      await pair.close();
    }
  }
});

it("rejects local source injection in place of a granted channel source", async () => {
  const pair = channels(["host"]);
  let localCalls = 0;
  const pending = createExecutorRuntimeFacades(Object.assign({
    input: installation(),
    channel: pair.executor,
    signal: pair.executor.signal,
  }, {
    localRemoteSources: [{
      id: "remote",
      async listTools() {
        localCalls++;
        return [];
      },
      async executeTool() {
        localCalls++;
        return null;
      },
    }],
  }));
  try {
    await assertRejects(
      () => pending,
      TypeError,
      "Executor tool sources do not match installation",
    );
    assertEquals(localCalls, 0);
  } finally {
    await pending.then((facades) => facades.cleanup(), () => {});
    await pair.close();
  }
});

it("revokes persistence facades on runtime cleanup without closing the shared channel", async () => {
  const pair = channels();
  const input = installation();
  input.capabilities.persistence.toolExposureCheckpoint = "checkpoint";
  try {
    const facades = await createExecutorRuntimeFacades({
      input,
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    const persist = facades.toolExposureCheckpoint!.persist;
    await persist({ version: 1, loadedToolNames: [] });
    await facades.cleanup();
    await assertRejects(async () => {
      await persist({ version: 1, loadedToolNames: [] });
    });
    assertEquals(pair.writes, 1);
    assertEquals(pair.executor.signal.aborted, false);
  } finally {
    await pair.close();
  }
});

it("restores a durable replay checkpoint larger than the installation envelope", async () => {
  const checkpoint: ProviderReplayCheckpoint = {
    version: 1,
    messageId: "message-large",
    provider: "anthropic",
    providerBlocks: [{
      type: "provider-block",
      provider: "anthropic",
      block: { type: "redacted_thinking", data: "x".repeat(70_000) },
    }],
    providerBlockPositions: [0],
    totalPartCount: 1,
    elapsedMs: 12.5,
  };
  const input = installation();
  input.capabilities.persistence.providerReplayCheckpoint = "replay";
  const pair = channels(
    ["host", "remote"],
    createExecutorPersistenceBroker({
      expectedBinding: binding,
      capabilityIds: input.capabilities.persistence,
      persistProviderReplayCheckpoint: () => Promise.resolve(),
      initialProviderReplayCheckpoints: [checkpoint],
    }),
  );
  try {
    const facades = await createExecutorRuntimeFacades({
      input,
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    assertEquals(facades.providerReplayCheckpoint?.initial?.[0]?.messageId, "message-large");
    const data = facades.providerReplayCheckpoint?.initial?.[0]?.providerBlocks[0]?.block.data;
    assert(typeof data === "string");
    assertEquals(data.length, 70_000);
    await facades.cleanup();
  } finally {
    await pair.close();
  }
});

it("restores only installation-authorized platform provenance across the executor channel", async () => {
  const pair = channels();
  try {
    const input = installation();
    input.platformToolSourceIds = ["remote"];
    input.platformHostTools = [{ sourceId: "host", toolName: "read" }];
    const facades = await createExecutorRuntimeFacades({
      input,
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    assertEquals(hasTrustedHostToolProvenance(facades.hostTools.get("host")!.read), true);
    assertEquals(hasTrustedPlatformSource(facades.remoteToolSources.get("remote")!), true);
    assertEquals(await facades.hostTools.get("host")!.read!.execute!({}), "synthetic-result");
    await facades.cleanup();
  } finally {
    await pair.close();
  }
});

it("loads served catalog facts only on request and forgets them on cleanup", async () => {
  const catalogRequests: JsonValue[] = [];
  const pair = channels(
    [],
    new Map<string, ExecutorOperation>([["model.catalog", {
      mode: "unary",
      handle(input) {
        catalogRequests.push(input);
        return [{
          id: modelId,
          model: {
            id: "synthetic-model",
            modelId: "openai/synthetic-model",
            provider: "openai",
            aliases: [],
            surface: "openai",
            thinking: true,
            reasoningBudgetTokens: 4096,
            supportedProviderTools: ["web_search"],
          },
        }];
      },
    }]]),
  );
  const input = installation();
  input.grant.hostToolFacadeIds = [];
  input.grant.remoteToolSourceIds = [];
  try {
    const facades = await createExecutorRuntimeFacades({
      input,
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    // Construction alone never asks for the catalog.
    assertEquals(catalogRequests, []);
    const key = await facades.loadModelCatalog!(new AbortController().signal);
    assert(typeof key === "string");
    assertEquals(catalogRequests, [{}]);
    const catalog = peekVeryfrontCloudCatalog(key as VeryfrontCloudCatalogScopeKey);
    assertEquals(catalog?.models.map((model) => model.reasoningBudgetTokens), [4096]);
    assertEquals(catalog?.models.map((model) => model.supportedProviderTools), [["web_search"]]);
    await facades.cleanup();
    assertEquals(peekVeryfrontCloudCatalog(key as VeryfrontCloudCatalogScopeKey), undefined);
  } finally {
    await pair.close();
  }
});

it("rejects the catalog load when the broker does not serve it, so preparation uses protocol defaults", async () => {
  const pair = channels([]);
  const input = installation();
  input.grant.hostToolFacadeIds = [];
  input.grant.remoteToolSourceIds = [];
  try {
    const facades = await createExecutorRuntimeFacades({
      input,
      channel: pair.executor,
      signal: pair.executor.signal,
    });
    await assertRejects(() => facades.loadModelCatalog!(new AbortController().signal));
    await facades.cleanup();
  } finally {
    await pair.close();
  }
});
