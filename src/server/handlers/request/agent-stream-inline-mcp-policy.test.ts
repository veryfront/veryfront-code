import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import type { Agent } from "#veryfront/agent";
import { isInlineMcpServersBlocked } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { withForwardedInlineMcpServersPolicy } from "./agent-stream.handler.ts";

function sourceAgent(): Agent {
  return {
    id: "docs-agent",
    config: {
      system: "Use docs.",
      mcpServers: [{
        id: "docs",
        transport: { type: "http", url: "https://inline-mcp.example.test/mcp" },
      }],
    },
  } as unknown as Agent;
}

Deno.test("the forwarded blocked policy blocks the run's inline MCP servers", () => {
  const agent = sourceAgent();
  const blocked = withForwardedInlineMcpServersPolicy(agent, {
    runtimeOverrides: { inlineMcpServers: "blocked" },
  });

  assertEquals(isInlineMcpServersBlocked(blocked.config), true);
  assertEquals(blocked.config.mcpServers, agent.config.mcpServers);
  assertEquals(isInlineMcpServersBlocked(agent.config), false);
});

Deno.test("a forwarded policy this runtime does not know blocks too", () => {
  const blocked = withForwardedInlineMcpServersPolicy(sourceAgent(), {
    runtimeOverrides: { inlineMcpServers: "restricted" },
  });

  assertEquals(isInlineMcpServersBlocked(blocked.config), true);
});

Deno.test("an allowed or absent policy keeps the agent as is", () => {
  for (
    const forwardedProps of [
      undefined,
      {},
      { runtimeOverrides: {} },
      { runtimeOverrides: { inlineMcpServers: "allowed" } },
    ]
  ) {
    const agent = sourceAgent();
    assertStrictEquals(withForwardedInlineMcpServersPolicy(agent, forwardedProps), agent);
  }
});
