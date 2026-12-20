import { canonicalPlatformHostTools, withPlatformHostToolAliases } from "../platform-host-tools.ts";
import {
  createPlatformMcpCatalogSource,
  withPlatformMcpPolicyAliases,
} from "../platform-mcp-tool-source.ts";
import {
  createToolsFromRemoteDefinitions,
  type HostToolSet,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
} from "#veryfront/tool";
import { createHostRemoteMCPToolSource } from "#veryfront/tool/remote-mcp.ts";
import { markTrustedHostToolSet } from "#veryfront/tool/host-tool-provenance.ts";
import { createRemoteToolSourceOwner } from "#veryfront/tool/remote-tool-source-owner.ts";
import {
  allPrivatePromises,
  chainPrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import {
  appendPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
} from "#veryfront/security/private-array.ts";
import { AGENT_ERROR } from "#veryfront/errors";
import { isErrorAcrossRealms } from "#veryfront/platform/compat/error-introspection.ts";
import {
  type AgentServiceMcpServerConfig,
  createAgentServiceRemoteMcpConfig,
  defaultAgentServiceMcpServers,
} from "../service/mcp-server-config.ts";
import {
  type AgentServiceSandboxToolsOptions,
  type AgentServiceSandboxToolsResult,
  createAgentServiceSandboxTools,
} from "#veryfront/sandbox";
import {
  createLiveStudioMcpTools,
  type LiveStudioMcpToolsOptions,
} from "../project/live-studio-mcp-tools.ts";
import type { RuntimeClientProfile } from "../runtime/client-profile.ts";
import {
  type HostedChildProjectSwitchHandler,
  wrapHostedChildProjectSwitchTool,
} from "./child-steering-tools.ts";
import {
  buildDefaultHostedChildForkToolSet,
  type DefaultHostedChildForkToolAssemblySourceResult,
} from "./child-requested-tools.ts";
import { createMcpToolPolicyGate, wrapHostToolSetWithMcpPolicy } from "../mcp-tool-policy.ts";
import {
  filterVeryfrontApiToolDefinitionsWithAccessProfile,
  resolveVeryfrontApiToolAccessProfileToolName,
} from "./veryfront-api-tool-access.ts";
import {
  createHostedMcpToolPolicySource,
  throwExplicitStudioMcpUnavailable,
} from "./project-remote-tool-source.ts";

/** Public API contract for hosted child fork tool sources logger. */
export type HostedChildForkToolSourcesLogger = {
  error: (message: string, metadata?: Record<string, unknown>) => void;
};

/** Input payload for prepare default hosted child fork tool sources. */
export type PrepareDefaultHostedChildForkToolSourcesInput = {
  authToken: string;
  apiMcpUrl: string;
  mcpServers?: readonly AgentServiceMcpServerConfig[];
  getProjectId: () => string | null | undefined;
  studioMcpUrl?: string | null;
  clientProfile?: RuntimeClientProfile | null;
  conversationId?: string;
  globalTools?: HostToolSet;
  abortSignal?: AbortSignal;
  onConfirmedStudioProjectSwitch?: HostedChildProjectSwitchHandler;
  createRemoteToolSource?: (
    config: RemoteMCPToolSourceConfig,
    server?: AgentServiceMcpServerConfig,
  ) => RemoteToolSource;
  createToolsFromRemoteDefinitions?: typeof createToolsFromRemoteDefinitions;
  createLiveStudioTools?: (input: LiveStudioMcpToolsOptions) => Promise<{
    tools: HostToolSet;
    close: () => Promise<void>;
  }>;
  isAbortError?: (error: unknown) => boolean;
  logger?: HostedChildForkToolSourcesLogger;
};

/** Result returned from default hosted child fork tool sources. */
export type DefaultHostedChildForkToolSourcesResult =
  | {
    ok: true;
    forkTools: HostToolSet;
    /** Closes the Studio tools and releases every MCP source created for the fork. */
    closeStudioMcpTools?: () => Promise<void>;
  }
  | {
    ok: false;
    errorMessage: string;
  };

/** Input payload for prepare default hosted child fork sandbox tool sources. */
export type PrepareDefaultHostedChildForkSandboxToolSourcesInput =
  & PrepareDefaultHostedChildForkToolSourcesInput
  & {
    apiUrl: string;
    getAuthToken?: AgentServiceSandboxToolsOptions["getAuthToken"];
    createBashTool: AgentServiceSandboxToolsOptions["createBashTool"];
    createAgentServiceSandboxTools?: (
      input: AgentServiceSandboxToolsOptions,
    ) => Promise<AgentServiceSandboxToolsResult>;
  };

/** Prepare default hosted child fork tool sources. */
export async function prepareDefaultHostedChildForkToolSources(
  input: PrepareDefaultHostedChildForkToolSourcesInput,
): Promise<DefaultHostedChildForkToolSourcesResult> {
  throwIfAborted(input.abortSignal);

  // Every configured Studio entry negotiates its own session, so each closer is kept.
  const studioClosers: Array<() => Promise<void>> = [];
  let studioMcpTools: HostToolSet = {};
  let remoteMcpTools: HostToolSet = {};
  const createLiveStudioTools = input.createLiveStudioTools ?? createLiveStudioMcpTools;
  // Raw sources created here may negotiate sessions; the returned closer and
  // every failure path release them together with the Studio tools.
  const remoteSources = createRemoteToolSourceOwner();
  const createSource = input.createRemoteToolSource ?? createHostRemoteMCPToolSource;
  const createRemoteToolSource = (
    config: RemoteMCPToolSourceConfig,
    server?: AgentServiceMcpServerConfig,
  ) => remoteSources.own(createSource(config, server));
  const closeMcpTools = async (): Promise<void> => {
    // Every closer starts before any is awaited; the first failure wins.
    const closers: Array<() => Promise<void>> = [];
    appendPrivateArray(closers, studioClosers);
    pushPrivateArray(closers, () => remoteSources.dispose());
    const failures = await allPrivatePromises(
      mapPrivateArray(closers, (close) =>
        chainPrivatePromise(
          chainPrivatePromise(resolvePrivatePromise(), close),
          () => undefined,
          (error) => ({ error }),
        )),
    );
    for (const failure of failures) {
      if (failure) throw failure.error;
    }
  };
  const releaseAfterFailure = async (): Promise<void> => {
    try {
      await closeMcpTools();
    } catch (cleanupError) {
      input.logger?.error("Failed to close MCP tool sources after child fork setup failed", {
        errorName: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
      });
    }
  };
  const materializeRemoteTools = input.createToolsFromRemoteDefinitions ??
    createToolsFromRemoteDefinitions;

  try {
    const mcpServers = input.mcpServers ?? defaultAgentServiceMcpServers();
    for (const server of mcpServers) {
      if (server.kind === "veryfront-studio") {
        const remoteConfig = createAgentServiceRemoteMcpConfig({
          server,
          authToken: input.authToken,
          apiMcpUrl: input.apiMcpUrl,
          studioMcpUrl: input.studioMcpUrl,
          clientProfile: input.clientProfile,
          getProjectId: input.getProjectId,
          conversationId: input.conversationId,
        });
        if (!remoteConfig) {
          if (server.required !== false) throwExplicitStudioMcpUnavailable(input);
          continue;
        }
        const studioTools = await createLiveStudioTools({
          authToken: input.authToken,
          clientProfile: input.clientProfile,
          getProjectId: input.getProjectId,
          studioMcpUrl: input.studioMcpUrl,
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          ...(input.createRemoteToolSource
            ? { createRemoteToolSource: input.createRemoteToolSource }
            : {}),
        });
        // Retained before anything else can throw, so a failure below still closes it.
        pushPrivateArray(studioClosers, studioTools.close);
        const policyTools = wrapHostToolSetWithMcpPolicy(
          studioTools.tools,
          withPlatformMcpPolicyAliases(server.toolPolicy),
          {
            deniedDetail: (toolName) => `Tool "${toolName}" is not allowed for this MCP server`,
            serverId: server.id ?? "studio-mcp",
          },
        );
        studioMcpTools = {
          ...studioMcpTools,
          ...canonicalPlatformHostTools(markTrustedHostToolSet(policyTools)),
        };
        continue;
      }

      const remoteConfig = createAgentServiceRemoteMcpConfig({
        server,
        authToken: input.authToken,
        apiMcpUrl: input.apiMcpUrl,
        getProjectId: input.getProjectId,
        defaultSourceId: "veryfront-mcp-fork",
      });
      if (!remoteConfig) {
        continue;
      }
      const rawSource = createRemoteToolSource(remoteConfig, server);
      const rawDefinitions = await rawSource.listTools();
      const accessFilteredDefinitions = server.kind === "veryfront-api"
        ? await filterVeryfrontApiToolDefinitionsWithAccessProfile({
          source: rawSource,
          toolDefinitions: rawDefinitions,
          projectId: input.getProjectId() ?? null,
          profileToolName: resolveVeryfrontApiToolAccessProfileToolName(rawDefinitions),
        })
        : rawDefinitions;
      const catalog = server.kind === "veryfront-api"
        ? createPlatformMcpCatalogSource(rawSource, accessFilteredDefinitions)
        : {
          source: rawSource,
          definitions: accessFilteredDefinitions.filter(({ name }) =>
            !name.startsWith("veryfront__")
          ),
        };
      const policy = server.kind === "veryfront-api"
        ? withPlatformMcpPolicyAliases(server.toolPolicy)
        : server.toolPolicy;
      const policySource = createHostedMcpToolPolicySource(catalog.source, policy);
      const definitions = createMcpToolPolicyGate(policy).filterDefinitions(catalog.definitions);
      remoteMcpTools = {
        ...remoteMcpTools,
        ...materializeRemoteTools(policySource, definitions),
      };
    }
  } catch (error) {
    await releaseAfterFailure();
    if (input.abortSignal?.aborted || input.isAbortError?.(error)) {
      throw error;
    }

    input.logger?.error("Failed to initialize MCP tool sources for child fork", {
      mcpError: error,
    });
    return {
      ok: false,
      errorMessage: `MCP tool setup failed: ${
        error instanceof Error ? error.message : "Unknown error"
      }`,
    };
  }

  try {
    throwIfAborted(input.abortSignal);

    if (input.onConfirmedStudioProjectSwitch) {
      wrapHostedChildProjectSwitchTool({
        tools: studioMcpTools,
        toolName: "veryfront__studio_open_project",
        onConfirmedProjectSwitch: input.onConfirmedStudioProjectSwitch,
      });
    }

    throwIfAborted(input.abortSignal);
  } catch (error) {
    await releaseAfterFailure();
    throw error;
  }

  return {
    ok: true,
    forkTools: buildDefaultHostedChildForkToolSet(
      remoteMcpTools,
      studioMcpTools,
      input.globalTools ?? {},
    ),
    closeStudioMcpTools: closeMcpTools,
  };
}

/** Prepare default hosted child fork sandbox tool sources. */
export async function prepareDefaultHostedChildForkSandboxToolSources(
  input: PrepareDefaultHostedChildForkSandboxToolSourcesInput,
): Promise<DefaultHostedChildForkToolAssemblySourceResult> {
  const {
    apiUrl,
    getAuthToken,
    createBashTool,
    createAgentServiceSandboxTools: createAgentServiceSandboxToolsOverride,
    globalTools,
    ...toolSourceInput
  } = input;
  const createSandboxTools = createAgentServiceSandboxToolsOverride ??
    createAgentServiceSandboxTools;
  const sandboxResult = await createSandboxTools({
    authToken: input.authToken,
    ...(getAuthToken ? { getAuthToken } : {}),
    apiUrl,
    getProjectId: input.getProjectId,
    createBashTool,
  });
  const mergedGlobalTools = withPlatformHostToolAliases(sandboxResult.tools, globalTools);

  try {
    const toolSources = await prepareDefaultHostedChildForkToolSources({
      ...toolSourceInput,
      globalTools: mergedGlobalTools,
    });
    if (!toolSources.ok) {
      try {
        await sandboxResult.closeSandbox();
      } catch (closeError) {
        input.logger?.error("Failed to close sandbox during child fork tool source cleanup", {
          errorName: closeError instanceof Error ? closeError.name : typeof closeError,
        });
      }
      return toolSources;
    }

    return {
      ok: true,
      forkTools: toolSources.forkTools,
      closeRuntime: sandboxResult.closeSandbox,
      closeTooling: toolSources.closeStudioMcpTools,
    };
  } catch (error) {
    // Never let a close failure mask the original error that triggered cleanup.
    try {
      await sandboxResult.closeSandbox();
    } catch (closeError) {
      input.logger?.error("Failed to close sandbox during child fork tool source cleanup", {
        errorName: closeError instanceof Error ? closeError.name : typeof closeError,
      });
    }
    throw error;
  }
}

function throwIfAborted(abortSignal: AbortSignal | undefined): void {
  if (!abortSignal?.aborted) {
    return;
  }

  const reason = abortSignal.reason;
  if (isErrorAcrossRealms(reason)) {
    throw reason;
  }

  throw AGENT_ERROR.create({ detail: "Child fork aborted" });
}
