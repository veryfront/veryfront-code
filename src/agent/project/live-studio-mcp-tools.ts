import { RESOURCE_NOT_FOUND } from "#veryfront/errors";
import { createRemoteToolSourceOwner } from "#veryfront/tool/remote-tool-source-owner.ts";
import {
  createRemoteMCPToolSource,
  type HostToolSet,
  loadRemoteToolsFromSource,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  type ToolExecutionContext,
} from "#veryfront/tool";
import { createLiveMcpToolExecute } from "../mcp-tool-policy.ts";
import { clientAllowsStudioMcp, type RuntimeClientProfile } from "../runtime/client-profile.ts";
import {
  bindToolExecutionIdentityContext,
  type ConfirmedToolExecutionIdentity,
  resolveToolExecutionIdentity,
} from "../runtime/tool-execution-identity.ts";

/** Options accepted by live studio MCP tools. */
export type LiveStudioMcpToolsOptions = {
  authToken: string;
  clientProfile?: RuntimeClientProfile | null;
  getProjectId: () => string | null | undefined;
  studioMcpUrl?: string | null;
  conversationId?: string;
  /** The workspace tabs the Studio chat request carried; see `buildStudioMcpHeaders`. */
  studioTabs?: readonly StudioMcpTab[];
  sourceId?: string;
  createRemoteToolSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  loadRemoteTools?: typeof loadRemoteToolsFromSource;
};

type StudioMcpIdentity = ConfirmedToolExecutionIdentity;

type StudioMcpState = StudioMcpIdentity & {
  tools: HostToolSet;
};

type PendingStudioMcpState = StudioMcpIdentity & {
  generation: number;
  promise: Promise<StudioMcpState>;
};

function studioMcpIdentitiesEqual(
  left: StudioMcpIdentity,
  right: StudioMcpIdentity,
): boolean {
  return left.authToken === right.authToken && left.projectId === right.projectId;
}

function createStudioMcpIdentityContext(
  identity: StudioMcpIdentity,
): ToolExecutionContext {
  return {
    authToken: identity.authToken,
    ...(identity.projectId === null ? {} : { projectId: identity.projectId }),
  };
}

/**
 * Tells Studio that the runtime already resolved the project references of
 * `studio_open_project` and `studio_navigate`, so Studio skips its own lookup
 * with the run token. A header, not a tool argument, so the model cannot claim it.
 */
export const STUDIO_PROJECT_REFERENCES_HEADER = "x-veryfront-project-references";
const STUDIO_PROJECT_REFERENCES_RESOLVED = "resolved";

/**
 * The Studio UI snapshot the request was sent from. Studio's MCP server reads it to answer
 * `studio_current_location`. A header, not a tool argument, for the same reason as the one above:
 * where the user is, is a fact about the request, so the model cannot claim a different page.
 */
export const STUDIO_CONTEXT_HEADER = "x-studio-context";

/** A workspace tab the Studio message was sent from, by its Studio path. */
export type StudioMcpTab = { href: string; active: boolean };

/**
 * The tab strip Studio sends: the one on screen and ten others. Studio caps it before the request
 * and caps it again on receipt; the runtime holds to the same number so a header it builds can
 * never be the thing that is cut.
 */
const MAX_STUDIO_TABS = 11;

/**
 * The header value, or undefined when there is nothing to say. Each tab is rebuilt field by field,
 * so a tab that reached the runtime with anything else on it hands that no further.
 */
function buildStudioContextHeader(tabs: readonly StudioMcpTab[] | undefined): string | undefined {
  if (tabs === undefined || tabs.length === 0) return undefined;
  const layoutTabs = tabs.slice(0, MAX_STUDIO_TABS).map((tab) => ({
    href: tab.href,
    active: tab.active === true,
  }));
  // HTTP header values are ByteStrings. JSON escapes preserve Unicode paths without
  // letting native Headers reject the entire Studio MCP request.
  return JSON.stringify({ layout: { tabs: layoutTabs } }).replace(
    /[^\x20-\x7e]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Builds studio MCP headers. */
export function buildStudioMcpHeaders(
  authToken: string,
  projectId: string | null,
  conversationId?: string,
  options?: {
    /**
     * True only for a run whose host resolves Studio project references itself,
     * which is a run that holds a delegated user grant.
     */
    projectReferencesResolved?: boolean;
    /**
     * The workspace tabs the Studio chat request carried. Left out for a run that did not come
     * from a Studio workspace, so `studio_current_location` says it does not know rather than
     * naming a page from an earlier turn.
     */
    studioTabs?: readonly StudioMcpTab[];
  },
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${authToken}`,
  };
  if (projectId) {
    headers["x-project-id"] = projectId;
  }
  if (conversationId) {
    headers["x-conversation-id"] = conversationId;
  }
  if (options?.projectReferencesResolved === true) {
    headers[STUDIO_PROJECT_REFERENCES_HEADER] = STUDIO_PROJECT_REFERENCES_RESOLVED;
  }
  const studioContext = buildStudioContextHeader(options?.studioTabs);
  if (studioContext !== undefined) {
    headers[STUDIO_CONTEXT_HEADER] = studioContext;
  }
  return headers;
}

async function loadStudioMcpState(input: {
  authToken: string;
  projectId: string | null;
  conversationId?: string;
  studioTabs?: readonly StudioMcpTab[];
  url: string;
  sourceId: string;
  createRemoteToolSource: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  loadRemoteTools: typeof loadRemoteToolsFromSource;
}): Promise<StudioMcpState> {
  const boundIdentity = {
    authToken: input.authToken,
    projectId: input.projectId,
  };
  const source = input.createRemoteToolSource({
    id: input.sourceId,
    endpoint: input.url,
    headers: (context) => {
      const identity = resolveToolExecutionIdentity(
        context,
        boundIdentity.authToken,
        () => boundIdentity.projectId,
        "Studio execution context",
      );
      return buildStudioMcpHeaders(
        identity.authToken,
        identity.projectId,
        input.conversationId,
        { studioTabs: input.studioTabs },
      );
    },
  });

  return {
    authToken: input.authToken,
    projectId: input.projectId,
    tools: await input.loadRemoteTools(source, {
      context: createStudioMcpIdentityContext(boundIdentity),
    }),
  };
}

/** Create live studio MCP tools. */
export async function createLiveStudioMcpTools(input: LiveStudioMcpToolsOptions): Promise<{
  tools: HostToolSet;
  close: () => Promise<void>;
}> {
  const studioMcpUrl = input.studioMcpUrl;

  if (!studioMcpUrl || !clientAllowsStudioMcp(input.clientProfile)) {
    return {
      tools: {},
      close: async () => undefined,
    };
  }

  const sourceId = input.sourceId ?? "studio-mcp-live-tools";
  // Every source created for an identity is retained until close, so the
  // sessions its discovery or calls negotiated are terminated.
  const sourceOwner = createRemoteToolSourceOwner();
  const createSource = input.createRemoteToolSource ?? createRemoteMCPToolSource;
  const createRemoteToolSource = (config: RemoteMCPToolSourceConfig) =>
    sourceOwner.own(createSource(config));
  const loadRemoteTools = input.loadRemoteTools ?? loadRemoteToolsFromSource;
  let studioState: StudioMcpState | null = null;
  let pendingStates: PendingStudioMcpState[] = [];
  let latestRequestedIdentity: StudioMcpIdentity | null = null;
  let generation = 0;

  const getFallbackIdentity = (): StudioMcpIdentity =>
    resolveToolExecutionIdentity(
      undefined,
      input.authToken,
      input.getProjectId,
      "Studio execution context",
    );

  const loadState = async (identity: StudioMcpIdentity): Promise<StudioMcpState> => {
    const requestGeneration = generation;
    latestRequestedIdentity = identity;

    if (studioState && studioMcpIdentitiesEqual(studioState, identity)) {
      return studioState;
    }

    let pendingState = pendingStates.find((candidate) =>
      candidate.generation === requestGeneration &&
      studioMcpIdentitiesEqual(candidate, identity)
    );
    let createdPendingState = false;

    if (!pendingState) {
      pendingState = {
        ...identity,
        generation: requestGeneration,
        promise: loadStudioMcpState({
          ...identity,
          conversationId: input.conversationId,
          ...(input.studioTabs ? { studioTabs: input.studioTabs } : {}),
          url: studioMcpUrl,
          sourceId,
          createRemoteToolSource,
          loadRemoteTools,
        }),
      };
      pendingStates.push(pendingState);
      createdPendingState = true;
    }

    try {
      const loadedState = await pendingState.promise;
      if (
        generation === requestGeneration &&
        latestRequestedIdentity &&
        studioMcpIdentitiesEqual(latestRequestedIdentity, loadedState)
      ) {
        studioState = loadedState;
      }
      return loadedState;
    } finally {
      if (createdPendingState) {
        pendingStates = pendingStates.filter((candidate) => candidate !== pendingState);
      }
    }
  };

  let initialState: StudioMcpState;
  try {
    initialState = await loadState(getFallbackIdentity());
  } catch (error) {
    return await sourceOwner.fail(error);
  }
  const wrappedTools: HostToolSet = {};

  for (const [toolName, toolDefinition] of Object.entries(initialState.tools)) {
    if (typeof toolDefinition.execute !== "function") {
      wrappedTools[toolName] = toolDefinition;
      continue;
    }

    wrappedTools[toolName] = {
      ...toolDefinition,
      execute: createLiveMcpToolExecute(async (execOptions) => {
        const identity = resolveToolExecutionIdentity(
          execOptions,
          input.authToken,
          input.getProjectId,
          "Studio execution context",
        );
        const liveState = await loadState(identity);
        const liveTool = liveState.tools[toolName];

        if (!liveTool || typeof liveTool.execute !== "function") {
          throw RESOURCE_NOT_FOUND.create({
            detail: `Studio MCP tool unavailable for current project: ${toolName}`,
          });
        }

        return {
          definition: liveTool,
          run: (toolInput) =>
            liveTool.execute!(
              toolInput,
              bindToolExecutionIdentityContext(execOptions, identity, "Studio execution context"),
            ),
        };
      }),
    };
  }

  return {
    tools: wrappedTools,
    close: async () => {
      generation += 1;
      latestRequestedIdentity = null;
      studioState = null;
      pendingStates = [];
      await sourceOwner.dispose();
    },
  };
}
