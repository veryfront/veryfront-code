import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { createRuntimeAgentDefinitionFromAgent } from "#veryfront/agent/project/agent-runtime.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "#veryfront/agent/runtime/agent-markdown-adapter.ts";
import { parseRuntimeAgentMarkdownDefinition } from "#veryfront/agent/runtime/agent-definition.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { createPreparedHostedRuntimeAgent } from "#veryfront/agent/hosted/default-chat-runtime.ts";
const unrestrictedSourceIntegrationPolicy = { schemaVersion: 1, mode: "unrestricted" } as const;
import { runAgentRuntimeForkStep } from "#veryfront/agent/streaming/fork-runtime-stream.ts";

for (const pii of [true, false]) {
  it(`code definitions retain pii=${pii}`, async () => {
    const definition = await createRuntimeAgentDefinitionFromAgent(
      agent({ id: "support", system: "Answer.", security: { pii } }),
    );
    assertEquals(definition.security, { pii });
  });
  for (const path of ["generate", "stream", "fork"] as const) {
    it(`explicit pii=${pii} controls hosted ${path} output`, async () => {
      const modelId = "veryfront-cloud/test/masking";
      const expected = pii ? "mail [EMAIL]" : "mail support@acme.com";
      if (path !== "fork") {
        const runtime = createPreparedHostedRuntimeAgent({
          options: {
            projectId: "project",
            instructions: "Answer.",
            model: modelId,
            security: { pii },
          },
          taskContext: { projectId: "project", branchId: null },
          toolAssembly: {
            sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
            runtimeTools: {},
            remoteToolSources: [],
            localToolNames: [],
            remoteToolNames: [],
            providerToolNames: [],
            availableToolNames: [],
            modelVisibleToolNames: [],
            toolLoadingMode: "eager",
            compatibleRemoteToolNames: [],
            systemInstructions: "Answer.",
          },
          modelId,
          sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        }, {
          resolveModelRuntime: () =>
            scriptedModel([{ text: "mail support@acme.com" }], {
              provider: "test",
              modelId: "masking",
            }),
        });
        if (path === "stream") {
          const chunks: string[] = [];
          const result = await runtime.stream({
            input: "Contact?",
            onChunk: (chunk) => chunks.push(chunk),
          });
          await result.toDataStreamResponse().text();
          assertEquals(chunks.join(""), expected);
        } else {
          assertEquals((await runtime.generate({ input: "Contact?" })).text, expected);
        }
      } else {
        const fork = await runAgentRuntimeForkStep({
          apiUrl: "https://api.example.com",
          authToken: "fixture-token",
          projectId: "project",
          model: modelId,
          security: { pii },
          resolveModelRuntime: () =>
            scriptedModel([{ text: "mail support@acme.com" }], {
              provider: "test",
              modelId: "masking",
            }),
          messages: [{ id: "question", role: "user", parts: [{ type: "text", text: "Contact?" }] }],
          system: "Answer.",
          forkToolNames: [],
          runtimeTools: {},
        });
        await new Response(fork.stream).text();
        assertEquals((await fork.responsePromise).text, expected);
      }
    });
  }
}

it("Markdown agents retain explicit masking without disabling injection checks", async () => {
  const definition = parseRuntimeAgentMarkdownDefinition({
    id: "support",
    content: "---\nname: Support\nsecurity:\n  pii: true\n---\nAnswer.",
  });
  assertEquals(definition.security, { pii: true });
  const runtime = createRuntimeAgentFromMarkdownDefinition(definition);
  assertEquals(runtime.config.security, { pii: true });
  assertEquals((await createRuntimeAgentDefinitionFromAgent(runtime)).security, { pii: true });
  const disabled = await createRuntimeAgentDefinitionFromAgent(
    agent({ id: "disabled", system: "Answer.", security: false }),
  );
  assertEquals(disabled.security, undefined);
});
