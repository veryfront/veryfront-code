import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { createStdYamlSkillDocumentParserProvider } from "../../../extensions/ext-yaml/src/adapter.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "#veryfront/agent/hosted/cloud-agent-config.ts";
import { prepareChatExecutionWithinProjectRuntime } from "#veryfront/agent/hosted/cloud-agent-chat-execution.ts";
import { registerHostedTerminalCredential } from "#veryfront/agent/hosted/terminal-credential.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";

const runId = "11111111-1111-4111-8111-111111111111";
const model = "test/catalog-steering";
const projectId = "project-1";

describe("hosted API discovery during project steering", () => {
  for (const profileName of ["veryfront__get_tool_access_profile", "get_tool_access_profile"]) {
    it(`starts one run-bound listing before steering finishes and resolves ${profileName} afterwards`, async () => {
      using _catalog = useServedCatalogForTests();
      const order: string[] = [];
      const context = createNodeVeryfrontCloudAgentServiceContext({
        serviceName: "test-agent-service",
        createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
        env: {
          VERYFRONT_API_URL: "https://api.veryfront.example",
          NODE_ENV: "test",
          PORT: "3180",
          ALLOWED_ORIGINS: "https://studio.example.test",
        },
      });
      context.defaultAgentId = "root-agent";
      context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
      context.options.createRemoteToolSource = (config) => ({
        id: config.id ?? "injected",
        listTools: (scope) => {
          order.push("list");
          assertEquals(scope?.projectId, projectId);
          assertEquals(scope?.runId, runId);
          assertEquals(scope?.runIdBindsToolAuthorization, true);
          return Promise.resolve([{
            name: profileName,
            description: "Read access profile",
            parameters: { type: "object", properties: {} },
          }]);
        },
        executeTool: (name) => {
          order.push(name);
          if (name !== profileName) return Promise.reject(new Error("Unknown profile operation"));
          return Promise.resolve({
            version: 1,
            freshness: {
              resolved_at: new Date().toISOString(),
              valid_for_ms: 60_000,
              fail_closed_on_expiry: true,
            },
            families: [],
          });
        },
      });
      context.discoveryResult = {
        agents: new Map(),
        tools: new Map(),
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      } as unknown as typeof context.discoveryResult;
      const trace = context.trace;
      context.trace = <T>(name: string, operation: () => T): T => {
        const result = trace(name, operation);
        if (name === "chat.fetchSteering") {
          return Promise.resolve(result).then((value) => {
            order.push("steering finished");
            return value;
          }) as T;
        }
        return result;
      };
      const request = {
        agentId: "root-agent",
        userId: "user-1",
        authToken: "fixture",
        messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "Hello" }] }],
        validatedContext: { projectId, branchId: "branch-1", conversationId: "conversation-1" },
        projectId,
        conversationId: "conversation-1",
        allowDelegation: false,
        durableRootRun: { runId, messageId: "message-1" },
        persistLatestUserMessageBeforeDurableRun: false,
        agentConfig: { id: "root-agent", model, instructions: "Answer briefly." },
      } as unknown as ParsedHostedChatRequest;
      registerHostedTerminalCredential(
        request,
        `header.${
          btoa(JSON.stringify({
            runId,
            canonicalRunId: runId,
            tokenUse: "run_event_writer",
            writerPurpose: "current_run_terminal",
            dispatchNonce: "fixture-generation",
          }))
        }.signature`,
      );
      clearModelProviders();
      registerModelProvider("test", () => ({
        provider: "test",
        modelId: model,
        doGenerate: () => Promise.reject(new Error("unused")),
        doStream: () => Promise.reject(new Error("unused")),
      }));
      try {
        await withMockFetch(
          (input) => {
            const url = new URL(input instanceof Request ? input.url : input);
            const response = url.pathname.endsWith("AGENTS.md")
              ? new Response(null, { status: 404 })
              : Response.json({ data: [], page_info: { next: null } });
            return Promise.resolve(response);
          },
          async () => {
            const prepared = await prepareChatExecutionWithinProjectRuntime(context, request);
            await prepared.cleanup();
            prepared.rootRunContext.durableRunMirror?.dispose();
          },
        );
      } finally {
        clearModelProviders();
      }
      assertEquals(order, [
        "list",
        "steering finished",
        "veryfront__get_tool_access_profile",
        ...(profileName === "get_tool_access_profile" ? [profileName] : []),
      ]);
    });
  }
});
