import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { prepareHostedChatRuntimeToolAssembly } from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";

function assemble(listTools: () => Promise<[]>, preloadLatestConversationUserText = true) {
  return prepareHostedChatRuntimeToolAssembly({
    taskContext: { authToken: "token", projectId: "project-one", model: "openai/gpt-5-nano" },
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    instructions: "Synthetic instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    conversationId: "conversation-one",
    preloadLatestConversationUserText,
    createRemoteToolSource: () => ({
      id: "platform",
      listTools,
      executeTool: async () => undefined,
    }),
  });
}

Deno.test("hosted assembly reads conversation history during discovery and applies the research reminder", async () => {
  const listingStarted = Promise.withResolvers<void>();
  const events: string[] = [];
  await withMockFetch(async (url) => {
    events.push(String(url));
    await listingStarted.promise;
    events.push("messages ready");
    return Response.json({
      data: [{
        role: "user",
        parts: [{
          type: "text",
          text: "/research Research synthetic widgets and save the report to the project.",
        }],
      }],
    });
  }, async () => {
    const assembly = await assemble(async () => {
      events.push("listing");
      listingStarted.resolve();
      return [];
    });
    try {
      assertEquals(events, [
        "https://api.example.com/conversations/conversation-one/messages?limit=20",
        "listing",
        "messages ready",
      ]);
      assertStringIncludes(assembly.systemInstructions, "research/synthetic-widgets/report.md");
    } finally {
      await assembly.closeRemoteToolSources?.();
    }
  });
});

Deno.test("hosted assembly cancels the history read when discovery fails", async () => {
  const failure = new Error("discovery failed");
  let cancelled = false;
  await withMockFetch(async (_url, init) => {
    const signal = init?.signal;
    if (!signal) throw new Error("missing preload signal");
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true })
    );
    cancelled = true;
    return Response.json({ data: [] });
  }, async () => {
    assertStrictEquals(
      await assertRejects(() =>
        assemble(async () => {
          throw failure;
        })
      ),
      failure,
    );
    assertEquals(cancelled, true);
  });
});

Deno.test("hosted assembly skips disabled history reads", async () => {
  let reads = 0;
  await withMockFetch(async () => {
    reads++;
    return Response.json({ data: [] });
  }, async () => {
    const assembly = await assemble(async () => [], false);
    await assembly.closeRemoteToolSources?.();
    assertEquals(reads, 0);
  });
});
