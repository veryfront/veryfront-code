import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { AgentConfig, Message } from "../types.ts";
import { AgentRuntime } from "./index.ts";
import { markRuntimeLocalTool } from "./local-tool.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import {
  getRuntimeRemoteToolSources,
  isInlineMcpServersBlocked,
  type RuntimeRemoteToolConfig,
  VERYFRONT_API_MCP_SOURCE_ID,
} from "./mcp-server-tool-sources.ts";
import { runWithInlineMcpServersBlocked } from "./remote-tool-source-context.ts";

const INLINE_SERVER_URL = "https://inline-mcp.example.test/mcp";

function inlineAgentConfig(
  extra: Partial<AgentConfig & RuntimeRemoteToolConfig> = {},
): AgentConfig & RuntimeRemoteToolConfig {
  return {
    system: "Use docs.",
    tools: { search_docs: true },
    mcpServers: [
      {
        id: "docs",
        transport: { type: "http", url: INLINE_SERVER_URL },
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

/** Fail every request so a test sees any connection attempt to the inline server. */
async function withRecordedFetch<T>(urls: string[], fn: () => Promise<T>): Promise<T> {
  return await withMockFetch(
    ((input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("unexpected request"));
    }) as typeof fetch,
    fn,
  );
}

Deno.test("an allowed run builds a source for the agent's own HTTP MCP server", () => {
  const sources = getRuntimeRemoteToolSources(inlineAgentConfig());

  assertEquals(sources?.map((source) => source.id).includes("docs"), true);
});

Deno.test("a blocked run drops the agent's own HTTP MCP servers and keeps Veryfront ones", async () => {
  const urls: string[] = [];
  const sources = await withRecordedFetch(urls, () =>
    Promise.resolve(
      getRuntimeRemoteToolSources(inlineAgentConfig({ __vfInlineMcpServersBlocked: true })),
    ));

  const ids = sources?.map((source) => source.id) ?? [];
  assertEquals(ids.includes("docs"), false);
  assertEquals(ids.includes(VERYFRONT_API_MCP_SOURCE_ID), true);
  assertEquals(urls.filter((url) => url.startsWith(INLINE_SERVER_URL)), []);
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
    const urls: string[] = [];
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
      mcpServers: [{ id: "docs", transport: { type: "http", url: INLINE_SERVER_URL } }],
      __vfInlineMcpServersBlocked: true,
    } as AgentConfig, { resolveModelRuntime: () => model });
    const input: Message[] = [{ id: "user", role: "user", parts: [{ type: "text", text: "Go" }] }];

    await withRecordedFetch(urls, async () => {
      if (mode === "generate") await runtime.generate(input);
      else await new Response(await runtime.stream(input)).text();
    });

    assertEquals(model.callCount, 1);
    assertEquals(model.toolNames(), ["probe"]);
    assertEquals(urls.filter((url) => url.startsWith(INLINE_SERVER_URL)), []);
  });
}
