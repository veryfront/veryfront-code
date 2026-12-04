import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import { type HostToolSet, tool } from "#veryfront/tool";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createStdYamlSkillDocumentParserProvider } from "../../../extensions/ext-yaml/src/adapter.ts";
import { buildLocalTools } from "./cloud-agent-chat-execution.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "./cloud-agent-config.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "./delegated-user-credential.ts";
import {
  createHostedDelegatedUserTools,
  HOSTED_DELEGATED_USER_TOOL_NAMES,
} from "./delegated-user-tools.ts";

const API_URL = "https://api.veryfront.example";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";
const DELEGATED_TOOL_NAMES = HOSTED_DELEGATED_USER_TOOL_NAMES.flatMap((name) => [
  name,
  `veryfront__${name}`,
]);

function localTools(delegatedUserTools?: HostToolSet): HostToolSet {
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
  const context = createNodeVeryfrontCloudAgentServiceContext({
    serviceName: "test-agent-service",
    createBashTool,
    env: {
      VERYFRONT_API_URL: API_URL,
      NODE_ENV: "test",
      PORT: "3180",
      ALLOWED_ORIGINS: "https://studio.example.test",
    },
  });
  context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
  return buildLocalTools(
    context,
    {
      projectId: "project-1",
      authToken: "token-1",
      instructions: "Use the available tools.",
      allowDelegation: false,
    },
    {
      authToken: "token-1",
      agentId: "agent-1",
      projectId: "project-1",
      branchId: null,
      model: "anthropic/claude-sonnet-4-6",
    },
    undefined,
    delegatedUserTools,
  );
}

describe("hosted local tools with a delegated user grant", () => {
  it("has no delegated tool for a run without a grant", () => {
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    // No grant was bound to the request, so there is no client to build tools on.
    assertEquals(createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL }), undefined);
    const tools = localTools();
    assertEquals(DELEGATED_TOOL_NAMES.filter((name) => name in tools), []);
  });

  it("has every delegated tool, as a trusted platform tool, for a run with a grant", () => {
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, "vf-delegated-user-token-j1k2l3", "run_1");
    const client = createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL })!;
    const tools = localTools(createHostedDelegatedUserTools(client));
    assertEquals(DELEGATED_TOOL_NAMES.filter((name) => !(name in tools)), []);
    for (const name of HOSTED_DELEGATED_USER_TOOL_NAMES) {
      assertEquals(hasTrustedHostToolProvenance(tools[`veryfront__${name}`]), true, name);
      assertEquals(tools[`veryfront__${name}`]?.id, `veryfront__${name}`);
    }
  });

  it("lets a project tool keep a colliding bare name beside the platform tool", () => {
    const projectTool = tool({
      id: "user_projects_search",
      description: "Project-owned search",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ owner: "project" }),
    });
    toolRegistryInternal.registerShared("user_projects_search", projectTool);
    try {
      const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
      registerHostedDelegatedUserCredential(request, "vf-delegated-user-token-j1k2l3", "run_1");
      const client = createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL })!;
      const tools = localTools(createHostedDelegatedUserTools(client));
      assertEquals(tools.user_projects_search, projectTool);
      assertEquals(hasTrustedHostToolProvenance(tools.user_projects_search), false);
      assertEquals(hasTrustedHostToolProvenance(tools.veryfront__user_projects_search), true);
    } finally {
      toolRegistryInternal.clearAll();
    }
  });
});
