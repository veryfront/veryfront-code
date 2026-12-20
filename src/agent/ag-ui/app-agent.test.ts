/**
 * The agent an app chats with when its route names none.
 *
 * The `ai-agent` starter used to repeat `"assistant"` in the chat page, the
 * AG-UI route and the tab title, so a project whose agent carries another id
 * published a chat that answered 404 and rendered blank. A route that names no
 * agent resolves it from the project instead.
 *
 * @module agent/ag-ui/app-agent.test
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agentRegistry, registerAgent } from "../composition/index.ts";
import type { Agent, Message } from "../types.ts";
import { createAgUiHandler } from "./handler.ts";
import { getAppAgentIds, isAppAgent, resolveAppAgent } from "./app-agent.ts";

const encoder = new TextEncoder();

function encodeDataStreamEvent(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

/** A minimal registered agent that answers with its own name. */
function createRegisteredAgent(
  id: string,
  config: Partial<Agent["config"]> = {},
): { agent: Agent; messages: () => Message[] } {
  let captured: Message[] = [];

  const agent: Agent = {
    id,
    config: {
      id,
      name: id,
      system: "You are helpful.",
      model: "anthropic/claude-sonnet-4-6",
      ...config,
    } as Agent["config"],
    generate: async () => {
      throw new Error("not used");
    },
    stream: async (input) => {
      captured = input.messages ?? [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: `${id}-msg-1` }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: `answered by ${id}` }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
          controller.close();
        },
      });
      return {
        toDataStreamResponse: () =>
          new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
      };
    },
    respond: async () => new Response("not used"),
    getMemory: () => {
      throw new Error("not used");
    },
    getMemoryStats: async () => ({
      totalMessages: 0,
      estimatedTokens: 0,
      type: "conversation",
    }),
    clearMemory: async () => {},
  } as Agent;

  return { agent, messages: () => captured };
}

/** Register agents for one test and remove them afterwards. */
async function withRegisteredAgents(
  agents: Agent[],
  run: () => Promise<void>,
): Promise<void> {
  for (const agent of agents) registerAgent(agent.id, agent);
  try {
    await run();
  } finally {
    for (const agent of agents) agentRegistry.delete(agent.id);
  }
}

/** The `error` field of a refusal. */
async function readError(response: Response): Promise<string> {
  const body = await response.json() as { error?: unknown };
  return typeof body.error === "string" ? body.error : "";
}

function chatRequest(body: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/api/ag-ui", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "msg-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
      ...body,
    }),
  });
}

describe("agent/ag-ui/app-agent", () => {
  it("counts a listed agent as the app's and leaves a sub-agent out", () => {
    const { agent: listedAgent } = createRegisteredAgent("book-club");
    const { agent: subAgent } = createRegisteredAgent("retriever", { listed: false });

    assertEquals(isAppAgent(listedAgent), true);
    assertEquals(isAppAgent(subAgent), false);
    assertEquals(isAppAgent(undefined), false);
  });

  it("resolves the project's only agent whatever its id", async () => {
    const { agent } = createRegisteredAgent("house_sitter_helper");

    await withRegisteredAgents([agent], async () => {
      assertEquals(getAppAgentIds().includes("house_sitter_helper"), true);
      const resolution = resolveAppAgent(undefined);
      assertEquals(resolution.kind, "agent");
      assertEquals(resolution.kind === "agent" ? resolution.agent.id : null, "house_sitter_helper");
      await Promise.resolve();
    });
  });

  it("leaves the choice to the request when the app offers several agents", async () => {
    const { agent: first } = createRegisteredAgent("book-club");
    const { agent: second } = createRegisteredAgent("house-sitter");

    await withRegisteredAgents([first, second], async () => {
      const resolution = resolveAppAgent(undefined);
      assertEquals(resolution.kind, "ambiguous");
      assertEquals(resolveAppAgent("book-club").kind, "agent");
      await Promise.resolve();
    });
  });

  it("refuses an id the app does not offer and reports an unknown one as unresolved", async () => {
    const { agent: subAgent } = createRegisteredAgent("retriever", { listed: false });

    await withRegisteredAgents([subAgent], async () => {
      assertEquals(resolveAppAgent("retriever").kind, "refused");
      assertEquals(resolveAppAgent("nobody").kind, "unresolved");
      // A project with only sub-agents offers nothing to resolve.
      assertEquals(resolveAppAgent(undefined).kind, "unresolved");
      await Promise.resolve();
    });
  });
});

describe("agent/ag-ui/handler without an agent id", () => {
  it("streams the project's only agent for a route that names none", async () => {
    const { agent, messages } = createRegisteredAgent("house_sitter_helper");
    const handler = createAgUiHandler();

    await withRegisteredAgents([agent], async () => {
      const response = await handler(chatRequest());

      assertEquals(response.status, 200);
      assertEquals(response.headers.get("content-type"), "text/event-stream");
      const body = await response.text();
      assertStringIncludes(body, "event: RunFinished");
      assertStringIncludes(body, '"delta":"answered by house_sitter_helper"');
      assertEquals(messages().length, 1);
    });
  });

  it("streams the agent the request names when the app offers several", async () => {
    const { agent: first } = createRegisteredAgent("book-club");
    const { agent: second, messages } = createRegisteredAgent("house-sitter");
    const handler = createAgUiHandler();

    await withRegisteredAgents([first, second], async () => {
      const response = await handler(chatRequest({ agentId: "house-sitter" }));

      assertEquals(response.status, 200);
      assertStringIncludes(await response.text(), '"delta":"answered by house-sitter"');
      assertEquals(messages().length, 1);
    });
  });

  it("asks for an agent id when the app offers several and the request names none", async () => {
    const { agent: first } = createRegisteredAgent("book-club");
    const { agent: second } = createRegisteredAgent("house-sitter");
    const handler = createAgUiHandler();

    await withRegisteredAgents([first, second], async () => {
      const response = await handler(chatRequest());

      assertEquals(response.status, 400);
      assertStringIncludes(await readError(response), "agentId");
    });
  });

  it("refuses an agent the app does not offer", async () => {
    const { agent: appAgent } = createRegisteredAgent("book-club");
    const { agent: subAgent, messages } = createRegisteredAgent("retriever", { listed: false });
    const handler = createAgUiHandler();

    await withRegisteredAgents([appAgent, subAgent], async () => {
      const response = await handler(chatRequest({ agentId: "retriever" }));

      assertEquals(response.status, 404);
      assertEquals(await readError(response), "Agent not found");
      assertEquals(messages().length, 0);
    });
  });

  it("answers 404 when the project registers no agent", async () => {
    const handler = createAgUiHandler();

    const response = await handler(chatRequest({ agentId: "nobody" }));

    assertEquals(response.status, 404);
    assertEquals(await readError(response), "Agent not found");
  });

  it("keeps handler options when the route names no agent", async () => {
    const { agent } = createRegisteredAgent("house_sitter_helper");
    let capturedContext: Record<string, unknown> | undefined;
    const originalStream = agent.stream;
    agent.stream = async (input) => {
      capturedContext = input.context;
      return await originalStream(input);
    };
    const handler = createAgUiHandler({ context: { tenant: "acme" } });

    await withRegisteredAgents([agent], async () => {
      const response = await handler(chatRequest());

      assertEquals(response.status, 200);
      assertStringIncludes(await response.text(), "event: RunFinished");
      assertEquals(capturedContext?.tenant, "acme");
    });
  });
});
