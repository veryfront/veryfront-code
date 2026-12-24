import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import {
  runWithMandatoryRunEventSink,
  runWithRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import type { AgentRunEvent } from "#veryfront/runtime/model-call-context.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { AgentConfig, Message } from "../types.ts";
import { AgentRuntime } from "./index.ts";
import { markRuntimeLocalTool } from "./local-tool.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import {
  getRuntimeRemoteToolSources,
  isInlineMcpServersBlocked,
  reportBlockedInlineMcpServers,
  type RuntimeRemoteToolConfig,
  VERYFRONT_API_MCP_SOURCE_ID,
} from "./mcp-server-tool-sources.ts";
import { runWithInlineMcpServersBlocked } from "./remote-tool-source-context.ts";

const INLINE_SERVER_URL = "https://inline-mcp.example.test/mcp";

/** The inline server's URL as a resolver: every connection resolves it first, so a call is a connection attempt. */
function recordedInlineUrl(connections: string[]): () => string {
  return () => {
    connections.push(INLINE_SERVER_URL);
    throw new Error("unexpected connection to the inline MCP server");
  };
}

function inlineAgentConfig(
  extra: Partial<AgentConfig & RuntimeRemoteToolConfig> = {},
  connections: string[] = [],
): AgentConfig & RuntimeRemoteToolConfig {
  return {
    system: "Use docs.",
    tools: { search_docs: true },
    mcpServers: [
      {
        id: "docs",
        transport: { type: "http", url: recordedInlineUrl(connections) },
        toolPolicy: { allow: ["search_docs"] },
      },
      { kind: "veryfront-api", toolPolicy: { allow: ["list_files"] } },
    ],
    // The host injects the platform server, as a Cloud run does.
    __vfRemoteToolSources: [{
      id: VERYFRONT_API_MCP_SOURCE_ID,
      listTools: () => Promise.resolve([]),
      executeTool: () => Promise.resolve({ ok: true }),
    }],
    ...extra,
  };
}

Deno.test("an allowed run connects to the agent's own HTTP MCP server", async () => {
  const connections: string[] = [];
  const sources = getRuntimeRemoteToolSources(inlineAgentConfig({}, connections));
  const docs = sources?.find((source) => source.id === "docs");

  assertEquals(docs !== undefined, true);
  await docs?.listTools().catch(() => undefined);
  assertEquals(connections, [INLINE_SERVER_URL]);
});

Deno.test("a blocked run drops the agent's own HTTP MCP servers and keeps Veryfront ones", async () => {
  const connections: string[] = [];
  const sources = getRuntimeRemoteToolSources(
    inlineAgentConfig({ __vfInlineMcpServersBlocked: true }, connections),
  );
  await Promise.all((sources ?? []).map((source) => source.listTools().catch(() => undefined)));

  const ids = sources?.map((source) => source.id) ?? [];
  assertEquals(ids.includes("docs"), false);
  assertEquals(ids.includes(VERYFRONT_API_MCP_SOURCE_ID), true);
  assertEquals(connections, []);
});

Deno.test("an agent running inside a blocked run drops its own HTTP MCP servers", () => {
  const sources = runWithInlineMcpServersBlocked(() =>
    getRuntimeRemoteToolSources(inlineAgentConfig())
  );

  assertEquals(sources?.map((source) => source.id).includes("docs"), false);
});

for (const mode of ["generate", "stream"] as const) {
  Deno.test(`a blocked ${mode} run hands the block to agents its tools invoke`, async () => {
    const observed: boolean[] = [];
    const model = scriptedModel([
      { toolCalls: [{ id: "call", name: "invoke_child", input: {} }] },
      { text: "completed" },
    ], { only: mode });
    const childTool = markRuntimeLocalTool(tool({
      id: "invoke_child",
      description: "Stands in for a delegated child agent.",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => {
        observed.push(isInlineMcpServersBlocked({ system: "child" }));
        return { ok: true };
      },
    }));
    const runtime = new AgentRuntime("inline-mcp-block", {
      model: "veryfront-cloud/openai/inline-mcp-block",
      system: "Call the child.",
      security: false,
      skills: false,
      maxSteps: 2,
      tools: { invoke_child: childTool },
      __vfInlineMcpServersBlocked: true,
    } as AgentConfig, { resolveModelRuntime: () => model });
    const input: Message[] = [{
      id: "user",
      role: "user",
      parts: [{ type: "text", text: "Go" }],
    }];

    if (mode === "generate") await runtime.generate(input);
    else await new Response(await runtime.stream(input)).text();

    assertEquals(observed, [true]);
    assertEquals(isInlineMcpServersBlocked({ system: "outside" }), false);
  });
}

for (const mode of ["generate", "stream"] as const) {
  Deno.test(`a blocked ${mode} run skips selectors of a dropped server and keeps its other tools`, async () => {
    const connections: string[] = [];
    const model = scriptedModel([{ text: "done" }], { only: mode });
    const probe = markRuntimeLocalTool(tool({
      id: "probe",
      description: "A local tool that stays available.",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ ok: true }),
    }));
    const runtime = new AgentRuntime("inline-mcp-block-selectors", {
      model: "veryfront-cloud/openai/inline-mcp-block-selectors",
      system: "Use docs.",
      security: false,
      skills: false,
      tools: { search_docs: true, probe },
      mcpServers: [{
        id: "docs",
        transport: { type: "http", url: recordedInlineUrl(connections) },
      }],
      __vfInlineMcpServersBlocked: true,
    } as AgentConfig, { resolveModelRuntime: () => model });
    const input: Message[] = [{ id: "user", role: "user", parts: [{ type: "text", text: "Go" }] }];

    const events: AgentRunEvent[] = [];
    await runWithRunEventSink((event) => {
      events.push(event);
    }, async () => {
      if (mode === "generate") await runtime.generate(input);
      else await new Response(await runtime.stream(input)).text();
    });
    assertEquals(events.filter((event) => event.type === "RUNTIME_EVENT_RECORDED"), [{
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "inline_mcp_server_skipped",
      value: { serverName: "docs", reason: "registered_servers_only" },
    }]);

    assertEquals(model.callCount, 1);
    assertEquals(model.toolNames(), ["probe"]);
    assertEquals(connections, []);
  });
}

Deno.test("MCP skip diagnostics are silent for allowed runs and redact blocked URLs", async () => {
  const events: AgentRunEvent[] = [];
  await runWithRunEventSink((event) => {
    events.push(event);
  }, async () => {
    await reportBlockedInlineMcpServers(inlineAgentConfig());
    assertEquals(events, []);
    await reportBlockedInlineMcpServers(inlineAgentConfig({
      __vfInlineMcpServersBlocked: true,
      mcpServers: [
        {
          id: "https://user:password@linear.example.test/mcp?token=secret#private",
          transport: {
            type: "http",
            url: "https://user:password@linear.example.test/mcp?token=secret#private",
          },
        },
        { id: "linear-mcp", transport: { type: "http", url: recordedInlineUrl([]) } },
        { kind: "veryfront-api" },
      ],
    }));
  });
  assertEquals(
    events,
    ["linear.example.test", "linear-mcp"].map((serverName) => ({
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "inline_mcp_server_skipped",
      value: { serverName, reason: "registered_servers_only" },
    })),
  );
});

Deno.test("a mandatory policy diagnostic is persisted before execution proceeds", async () => {
  await assertRejects(
    () =>
      runWithMandatoryRunEventSink(() => {
        throw new Error("persistence unavailable");
      }, () =>
        reportBlockedInlineMcpServers(inlineAgentConfig({ __vfInlineMcpServersBlocked: true }))),
    Error,
    "persistence unavailable",
  );
});
