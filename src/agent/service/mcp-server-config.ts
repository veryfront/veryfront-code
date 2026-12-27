import { createProjectScopedMcpUrl } from "./project-scoped-mcp-url.ts";
export { createProjectScopedMcpUrl } from "./project-scoped-mcp-url.ts";
import type { RemoteMCPToolSourceConfig } from "#veryfront/tool";
import type { AgentMcpToolPolicy } from "../types.ts";
import { buildStudioMcpHeaders, type StudioMcpTab } from "../project/live-studio-mcp-tools.ts";
import { clientAllowsStudioMcp, type RuntimeClientProfile } from "../runtime/client-profile.ts";

export type AgentServiceVeryfrontApiMcpServerConfig = {
  kind: "veryfront-api";
  id?: string;
  toolPolicy?: AgentMcpToolPolicy;
};

export type AgentServiceVeryfrontStudioMcpServerConfig = {
  kind: "veryfront-studio";
  /** Require a usable Studio transport; defaults to true. */
  required?: boolean;
  id?: string;
  toolPolicy?: AgentMcpToolPolicy;
};

export type AgentServiceGenericMcpServerConfig = {
  kind?: "generic";
  id?: string;
  endpoint: RemoteMCPToolSourceConfig["endpoint"];
  headers?: RemoteMCPToolSourceConfig["headers"];
  listMethod?: RemoteMCPToolSourceConfig["listMethod"];
  callMethod?: RemoteMCPToolSourceConfig["callMethod"];
  toolPolicy?: AgentMcpToolPolicy;
};

export type AgentServiceMcpServerConfig =
  | AgentServiceVeryfrontApiMcpServerConfig
  | AgentServiceVeryfrontStudioMcpServerConfig
  | AgentServiceGenericMcpServerConfig;

export type CreateAgentServiceRemoteMcpConfigInput = {
  server: AgentServiceMcpServerConfig;
  authToken: string;
  apiMcpUrl: string;
  studioMcpUrl?: string | null;
  clientProfile?: RuntimeClientProfile | null;
  getProjectId?: () => string | null | undefined;
  conversationId?: string;
  defaultSourceId?: string;
  /**
   * The host resolves the project references of Studio navigation calls
   * itself (a run with a delegated user grant). Studio MCP only.
   */
  studioProjectReferencesResolved?: boolean;
  /**
   * The workspace tabs the Studio chat request carried, forwarded to Studio MCP so
   * `studio_current_location` can say which page the user is on. Studio MCP only.
   */
  studioTabs?: readonly StudioMcpTab[];
};

export function defaultAgentServiceMcpServers(): AgentServiceMcpServerConfig[] {
  return [{ kind: "veryfront-api" }];
}

function createGenericRemoteMcpConfig(
  server: AgentServiceGenericMcpServerConfig,
): RemoteMCPToolSourceConfig {
  const config: RemoteMCPToolSourceConfig = {
    endpoint: server.endpoint,
  };

  if (server.id !== undefined) config.id = server.id;
  if (server.headers !== undefined) config.headers = server.headers;
  if (server.listMethod !== undefined) config.listMethod = server.listMethod;
  if (server.callMethod !== undefined) config.callMethod = server.callMethod;

  return config;
}

function createVeryfrontApiRemoteMcpConfig(
  input: Pick<
    CreateAgentServiceRemoteMcpConfigInput,
    "apiMcpUrl" | "authToken" | "defaultSourceId" | "getProjectId"
  >,
  server: AgentServiceVeryfrontApiMcpServerConfig,
): RemoteMCPToolSourceConfig {
  return {
    id: server.id ?? input.defaultSourceId ?? "veryfront-mcp",
    endpoint: () => createProjectScopedMcpUrl(input.apiMcpUrl, input.getProjectId?.()),
    headers: () => ({ Authorization: `Bearer ${input.authToken}` }),
  };
}

function createVeryfrontStudioRemoteMcpConfig(
  input: Pick<
    CreateAgentServiceRemoteMcpConfigInput,
    | "authToken"
    | "clientProfile"
    | "conversationId"
    | "getProjectId"
    | "studioMcpUrl"
    | "studioProjectReferencesResolved"
    | "studioTabs"
  >,
  server: AgentServiceVeryfrontStudioMcpServerConfig,
): RemoteMCPToolSourceConfig | null {
  if (!input.studioMcpUrl || !clientAllowsStudioMcp(input.clientProfile)) {
    return null;
  }

  return {
    id: server.id ?? "studio-mcp",
    endpoint: input.studioMcpUrl,
    headers: () =>
      buildStudioMcpHeaders(
        input.authToken,
        input.getProjectId?.() ?? null,
        input.conversationId,
        {
          projectReferencesResolved: input.studioProjectReferencesResolved === true,
          ...(input.studioTabs ? { studioTabs: input.studioTabs } : {}),
        },
      ),
  };
}

export function createAgentServiceRemoteMcpConfig(
  input: CreateAgentServiceRemoteMcpConfigInput,
): RemoteMCPToolSourceConfig | null {
  if (input.server.kind === "veryfront-api") {
    return createVeryfrontApiRemoteMcpConfig(input, input.server);
  }

  if (input.server.kind === "veryfront-studio") {
    return createVeryfrontStudioRemoteMcpConfig(input, input.server);
  }

  return createGenericRemoteMcpConfig(input.server);
}
