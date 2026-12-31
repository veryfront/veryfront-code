import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { inheritConfirmingSource } from "#veryfront/tool/approval-start-gate.ts";
import {
  inheritRemoteCallPreparation,
  prepareInnerRemoteToolCall,
  registerRemoteCallPreparation,
} from "#veryfront/tool/prepared-remote-call.ts";
import type { HostToolTraceRunner } from "#veryfront/tool/tracing.ts";
import { accountRulesAllowFallback } from "../runtime/account-rules-policy.ts";
import {
  currentPlatformToolName,
  renamedPlatformToolNameCounterpart,
  resolveCalledPlatformToolName,
} from "#veryfront/tool/platform-tool-renames.ts";
import {
  createLivePlatformMcpSource,
  platformMcpLegacyName,
  withPlatformMcpPolicyAliases,
} from "../platform-mcp-tool-source.ts";
import {
  hasTrustedPlatformSource,
  inheritTrustedPlatformSource,
  markTrustedPlatformSource,
} from "#veryfront/tool/platform-source-provenance.ts";
import {
  assertPreparedRemoteToolCall,
  createScopedCatalogWithVisibility,
  isProjectNavigationRemoteTool,
  type ProjectScopedRemoteToolCatalogOptions,
  type ProjectScopedRemoteToolDefaultProjectId,
  type ProjectScopedRemoteToolOptions,
  withActiveProjectContext,
  withProjectNameReader,
} from "#veryfront/tool/project-scoped-remote-tools.ts";
import {
  createRemoteMCPToolSource,
  type RemoteMCPToolSourceConfig,
} from "#veryfront/tool/remote-mcp.ts";
import type {
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool/types.ts";

import {
  type AgentServiceMcpServerConfig,
  createAgentServiceRemoteMcpConfig,
  defaultAgentServiceMcpServers,
} from "../service/mcp-server-config.ts";
import type { StudioMcpTab } from "../project/live-studio-mcp-tools.ts";
import type { AgentMcpToolPolicy } from "../types.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "../mcp-tool-policy.ts";
import { CONFIG_INVALID, PERMISSION_DENIED, VeryfrontError } from "#veryfront/errors";
import { toChildRunToolInputRecord } from "../child-run/execution-support.ts";
import type { RuntimeClientProfile } from "../runtime/client-profile.ts";
import {
  type ConfirmedAgentProjectContextSwitch,
  createUnconfirmedProjectContextSwitchResult,
  getConfirmedProjectContextSwitch,
  getProjectContextSwitchConfirmedByResolution,
  isClaimedSuccessfulProjectContextSwitchResult,
} from "../project/context.ts";
import {
  getProjectSteeringMutation,
  isSuccessfulProjectSteeringMutationResult,
  type ProjectSteeringMutationResult,
  type ProjectSteeringPaths,
} from "../project/steering-mutation.ts";
import {
  createCachedVeryfrontApiToolVisibility,
  resolveVeryfrontApiToolAccessProfileToolName,
} from "./veryfront-api-tool-access.ts";
import { serverLogger } from "#veryfront/utils";
import { isRemoteToolCatalogRefreshRequested } from "#veryfront/tool/remote-tool-catalog-refresh.ts";

const objectSetPrototypeOf = Object.setPrototypeOf;
const logger = serverLogger.component("agent");

/**
 * Everything a remote catalog can depend on. A cached catalog is reused only
 * for the same project, branch, credential and run, so nothing crosses
 * tenants, projects, branches or credentials.
 */
interface RemoteToolCatalogScope {
  readonly projectId: string | null;
  readonly sourceProjectId: string | null;
  readonly branch: string | null;
  readonly activeBranchId: string | null;
  readonly authToken: string | null;
  readonly runId: string | null;
  readonly runIdBindsToolAuthorization: boolean;
}

interface CachedRemoteToolCatalog {
  readonly scope: RemoteToolCatalogScope;
  readonly definitions: ToolDefinition[];
  /** Set when a call proves the catalog out of date; the next listing refetches. */
  stale: boolean;
  /** Set once a listing is answered from the cache rather than by its own fetch. */
  reused: boolean;
}

interface InFlightRemoteToolCatalog {
  readonly scope: RemoteToolCatalogScope;
  readonly signal: AbortSignal | undefined;
  promise?: Promise<ToolDefinition[]>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveRemoteToolCatalogScope(
  context: ToolExecutionContext | undefined,
  options: RunCachedRemoteToolSourceOptions,
): RemoteToolCatalogScope {
  const authToken = context?.authToken;
  return {
    projectId: nonEmptyString(context?.projectId),
    sourceProjectId: nonEmptyString(options.getSourceProjectId?.()),
    branch: nonEmptyString(context?.branch),
    activeBranchId: nonEmptyString(options.getActiveBranchId?.()),
    authToken: typeof authToken === "string" && authToken.length > 0 ? authToken : null,
    runId: nonEmptyString(context?.runId),
    runIdBindsToolAuthorization: context?.runIdBindsToolAuthorization === true,
  };
}

function isSameRemoteToolCatalogScope(
  left: RemoteToolCatalogScope,
  right: RemoteToolCatalogScope,
): boolean {
  return left.projectId === right.projectId &&
    left.sourceProjectId === right.sourceProjectId &&
    left.branch === right.branch &&
    left.activeBranchId === right.activeBranchId &&
    left.authToken === right.authToken &&
    left.runId === right.runId &&
    left.runIdBindsToolAuthorization === right.runIdBindsToolAuthorization;
}

function isTransientRemoteToolCatalogError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  return error instanceof VeryfrontError && error.slug === "timeout-error";
}

/** Forward session release from a wrapper to the source it wraps. */
function forwardDispose(source: RemoteToolSource): Pick<RemoteToolSource, "dispose"> {
  const dispose = source.dispose;
  return dispose ? { dispose: (context) => dispose.call(source, context) } : {};
}

type RunCachedRemoteToolSourceOptions = {
  /** Keep one private array identity per fetch for the API schema snapshot. */
  stableCatalog?: boolean;
  getActiveBranchId?: () => string | null | undefined;
  /** The project the wrapped source addresses on its own, such as its endpoint's project. */
  getSourceProjectId?: () => string | null | undefined;
};

type RunCachedRemoteToolSource = {
  source: RemoteToolSource;
  /**
   * Mark the cached catalog out of date so the next listing refetches it.
   * With `onlyIfReused`, a catalog fetched for the current listing and not
   * served from the cache since is kept, since refetching it proves nothing.
   * Returns whether the next listing refetches.
   */
  invalidate(options?: { onlyIfReused?: boolean }): boolean;
};

/**
 * Cache one source's catalog for the life of a run. Listing a remote catalog
 * is a full round trip, so steps and tool calls reuse the cached catalog until
 * the project, branch, credential or run changes, or a call proves it out of
 * date. Concurrent listings share one fetch. A failed fetch is never cached:
 * the error surfaces and the next listing retries. A transient failure while
 * refreshing a catalog for the same scope serves the previous catalog.
 */
function createRunCachedRemoteToolSource(
  source: RemoteToolSource,
  options: RunCachedRemoteToolSourceOptions,
  trace?: HostToolTraceRunner,
): RunCachedRemoteToolSource {
  let cached: CachedRemoteToolCatalog | undefined;
  let inFlight: InFlightRemoteToolCatalog | undefined;

  function reset(): void {
    cached = undefined;
    inFlight = undefined;
  }

  function listing(definitions: ToolDefinition[]): ToolDefinition[] {
    return options.stableCatalog ? definitions : [...definitions];
  }

  function startFetch(
    context: ToolExecutionContext | undefined,
    scope: RemoteToolCatalogScope,
  ): InFlightRemoteToolCatalog {
    const entry: InFlightRemoteToolCatalog = { scope, signal: readSignal(context) };
    inFlight = entry;
    entry.promise = (async () => {
      try {
        const fetchCatalog = () => source.listTools(context);
        const definitions = [
          ...await (trace ? trace("chat.fetchRemoteCatalog", fetchCatalog) : fetchCatalog()),
        ];
        // A newer fetch or an invalidation superseded this one: return its
        // answer to its own callers without caching it.
        if (inFlight === entry) cached = { scope, definitions, stale: false, reused: false };
        return listing(definitions);
      } catch (error) {
        const previous = cached && isSameRemoteToolCatalogScope(cached.scope, scope)
          ? cached
          : undefined;
        if (previous && isTransientRemoteToolCatalogError(error) && !entry.signal?.aborted) {
          logger.warn("Remote tool discovery failed; using the last successful catalog", {
            sourceId: source.id,
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return listing(previous.definitions);
        }
        if (previous && !isTransientRemoteToolCatalogError(error)) cached = undefined;
        throw error;
      } finally {
        if (inFlight === entry) inFlight = undefined;
      }
    })();
    return entry;
  }

  async function listTools(context?: ToolExecutionContext): Promise<ToolDefinition[]> {
    readSignal(context)?.throwIfAborted();
    const scope = resolveRemoteToolCatalogScope(context, options);
    // A call named a tool no cached catalog lists: refetch once, unless this
    // catalog was fetched for that call and not served from the cache since.
    if (isRemoteToolCatalogRefreshRequested()) invalidate({ onlyIfReused: true });
    for (let attempt = 0;; attempt++) {
      if (cached && !cached.stale && isSameRemoteToolCatalogScope(cached.scope, scope)) {
        cached.reused = true;
        return listing(cached.definitions);
      }
      const entry = inFlight && isSameRemoteToolCatalogScope(inFlight.scope, scope)
        ? inFlight
        : startFetch(context, scope);
      try {
        // Wait for the fetch to settle even when this caller is cancelled, so
        // the source's discovery work never outlives the caller that holds it.
        const definitions = await entry.promise!;
        readSignal(context)?.throwIfAborted();
        return definitions;
      } catch (error) {
        readSignal(context)?.throwIfAborted();
        // A shared fetch ended because the caller that started it was
        // cancelled. This caller was not, so it fetches for itself once.
        if (attempt === 0 && entry.signal !== readSignal(context) && entry.signal?.aborted) {
          continue;
        }
        throw error;
      }
    }
  }

  function invalidate(invalidateOptions?: { onlyIfReused?: boolean }): boolean {
    if (invalidateOptions?.onlyIfReused && cached && !cached.stale && !cached.reused) {
      return false;
    }
    if (cached) cached.stale = true;
    inFlight = undefined;
    return true;
  }

  return {
    invalidate,
    source: {
      id: source.id,
      ...(source.dispose
        ? {
          dispose: async (context: ToolExecutionContext | undefined) => {
            reset();
            await source.dispose!(context);
          },
        }
        : {}),
      listTools,
      executeTool: (toolName, args, context) => source.executeTool(toolName, args, context),
    },
  };
}

/**
 * Whether a remote tool call answered like a JSON-RPC "Unknown tool" error.
 * Tool output can carry the same fields, so this only decides whether to
 * refresh the cached catalog; the answer is returned as it is and the call is
 * never replayed.
 */
function isUnknownRemoteToolAnswer(value: unknown): boolean {
  if (value instanceof Error) return /^unknown tool:/i.test(value.message);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const answer = value as Record<string, unknown>;
  return (answer.json_rpc_code === -32602 || answer.json_rpc_code === -32601) &&
    typeof answer.message === "string" && /^unknown tool:/i.test(answer.message);
}

/** Handler for hosted project remote tool source mutation. */
export type HostedProjectRemoteToolSourceMutationHandler = (
  mutation: ProjectSteeringMutationResult,
) => Promise<void> | void;

/** Handler for hosted project remote tool source project switch. */
export type HostedProjectRemoteToolSourceProjectSwitchHandler = (
  projectId: string,
  confirmedProject?: Readonly<ConfirmedAgentProjectContextSwitch>,
) => Promise<void> | void;

/**
 * Input payload for hosted project remote tool source prepare tool. The hook
 * may answer asynchronously, for example to resolve a project reference
 * before the call is forwarded. A rejection fails the tool call.
 */
export type HostedProjectRemoteToolSourcePrepareToolInput = (input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  context?: ToolExecutionContext;
}) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** Resolves a project UUID, slug or name to one confirmed project identity. */
export type HostedStudioProjectReferenceResolver = (input: {
  projectReference: string;
  abortSignal?: AbortSignal;
}) => Promise<ConfirmedAgentProjectContextSwitch>;

/** The Studio tools that take a project, and the input field that names it. */
const STUDIO_PROJECT_REFERENCE_FIELDS: Readonly<Record<string, string>> = {
  studio_open_project: "project_reference",
  studio_navigate: "project",
};

/** Prepared tool inputs whose project the host resolved itself. */
const hostResolvedProjects = new WeakMap<object, Readonly<ConfirmedAgentProjectContextSwitch>>();

/**
 * Resolve the project a Studio navigation call names before the call is
 * forwarded, so Studio receives a canonical slug (or the id of a project
 * without one) and looks nothing up with the run's own credential. Use it from
 * `prepareToolInput`. Other tools, and calls that name no project, pass
 * through unchanged.
 */
export async function resolveHostedStudioProjectToolInput(input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  context?: ToolExecutionContext;
  resolveProjectReference: HostedStudioProjectReferenceResolver;
}): Promise<Record<string, unknown>> {
  const toolName = input.toolName.startsWith("veryfront__")
    ? input.toolName.slice("veryfront__".length)
    : input.toolName;
  const field = Object.hasOwn(STUDIO_PROJECT_REFERENCE_FIELDS, toolName)
    ? STUDIO_PROJECT_REFERENCE_FIELDS[toolName]
    : undefined;
  if (field === undefined) return input.toolInput;
  const descriptor = Object.getOwnPropertyDescriptor(input.toolInput, field);
  const reference = descriptor && "value" in descriptor ? descriptor.value : undefined;
  // Studio reports a missing or malformed reference itself.
  if (typeof reference !== "string" || reference.trim().length === 0) return input.toolInput;

  const resolved = await input.resolveProjectReference({
    projectReference: reference.trim(),
    ...(readSignal(input.context) ? { abortSignal: readSignal(input.context) } : {}),
  });
  const prepared = {
    ...input.toolInput,
    [field]: resolved.projectSlug ?? resolved.projectId,
  };
  hostResolvedProjects.set(prepared, resolved);
  return prepared;
}

/** Public API contract for hosted project remote tool source retry policy. */
export type HostedProjectRemoteToolSourceRetryPolicy = (input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  activeProjectId: string | null;
  activeBranchId: string | null;
  error: unknown;
}) => boolean;

/** Input payload for create hosted project remote tool source. */
export type CreateHostedProjectRemoteToolSourceInput = {
  source: RemoteToolSource;
  defaultProjectId?: ProjectScopedRemoteToolDefaultProjectId;
  getActiveBranchId?: () => string | null | undefined;
  allowedToolNames?: ReadonlySet<string> | null;
  /**
   * Narrower execution gate for the remote tool catalog. When set, only tools
   * in this Set can be listed or executed, overriding `allowedToolNames`. The
   * Set is held by reference, so growing it exposes tools without re-creating
   * the catalog.
   *
   * `null` is not a fallback: it overrides `allowedToolNames` and disables name
   * filtering entirely. Omit the property to keep `allowedToolNames` as the
   * gate.
   *
   * @deprecated No framework path supplies this. It is retained because
   * `CreateHostedProjectRemoteToolSourceInput` is public API, and dropping it
   * would silently widen the catalog to `allowedToolNames` for any caller that
   * relies on it as the gate.
   */
  activatedRemoteToolNames?: ReadonlySet<string> | null;
  projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
  filterToolDefinitions?: ProjectScopedRemoteToolCatalogOptions["filterToolDefinitions"];
  prepareToolInput?: HostedProjectRemoteToolSourcePrepareToolInput;
  retryToolName?: string;
  shouldRetryWithTool?: HostedProjectRemoteToolSourceRetryPolicy;
  steeringPaths?: ProjectSteeringPaths;
  onProjectSwitch?: HostedProjectRemoteToolSourceProjectSwitchHandler;
  onSteeringMutation?: HostedProjectRemoteToolSourceMutationHandler;
};

function resolveActiveBranchId(
  getActiveBranchId: (() => string | null | undefined) | undefined,
): string | null {
  return getActiveBranchId?.() ?? null;
}

/**
 * Create a project-scoped remote tool source. Create one per run: the source
 * caches its catalog for the run and refetches it when the project, branch or
 * credential changes, or when a call names a tool the catalog or the server
 * does not know. It keeps its last successful catalog for the active project
 * during a transient refresh failure.
 */
export function createHostedProjectRemoteToolSource(
  input: CreateHostedProjectRemoteToolSourceInput,
): RemoteToolSource {
  return createRunCachedHostedProjectRemoteToolSource(input);
}

function createRunCachedHostedProjectRemoteToolSource(
  input: CreateHostedProjectRemoteToolSourceInput,
  cacheOptions: Pick<RunCachedRemoteToolSourceOptions, "getSourceProjectId"> = {},
  trace?: HostToolTraceRunner,
  resolveVisibility?: Parameters<typeof createScopedCatalogWithVisibility>[1],
): RemoteToolSource {
  // `activatedRemoteToolNames` is the gate whenever the property is present,
  // including when it is `null`, which disables name filtering entirely. Only
  // an omitted property falls back to `allowedToolNames`.
  const catalogAllowedToolNames = input.activatedRemoteToolNames !== undefined
    ? input.activatedRemoteToolNames
    : input.allowedToolNames;
  // Only the API source uses the private, name-only visibility selector.
  // A custom filter can call the source itself and must never see its cache.
  const stableCatalog = !!resolveVisibility && !input.filterToolDefinitions;
  const cachedCatalog = createRunCachedRemoteToolSource(input.source, {
    stableCatalog,
    ...(input.getActiveBranchId ? { getActiveBranchId: input.getActiveBranchId } : {}),
    ...cacheOptions,
  }, trace);
  const catalogSource = inheritTrustedPlatformSource(input.source, cachedCatalog.source);
  const catalogOptions: ProjectScopedRemoteToolCatalogOptions = {
    source: catalogSource,
    defaultProjectId: input.defaultProjectId,
    allowedToolNames: catalogAllowedToolNames,
    projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
    filterToolDefinitions: input.filterToolDefinitions,
    refreshToolDefinitions: () => cachedCatalog.invalidate({ onlyIfReused: true }),
  };
  objectSetPrototypeOf(catalogOptions, null);
  const toolCatalog = createScopedCatalogWithVisibility(
    catalogOptions,
    resolveVisibility,
    trace,
    stableCatalog,
  );
  const configuredRetryToolName = input.retryToolName ?? "update_file";
  const retryToolName =
    hasTrustedPlatformSource(input.source) && !configuredRetryToolName.includes("__")
      ? `veryfront__${configuredRetryToolName}`
      : configuredRetryToolName;

  function normalizeProjectToolInput(
    toolName: string,
    toolInput: Record<string, unknown>,
  ): Record<string, unknown> {
    if (isProjectNavigationRemoteTool(toolName, input.projectScopedRemoteToolOptions)) {
      return toolInput;
    }

    const { project_reference: _untrustedProjectReference, ...trustedInput } = toolInput;
    return trustedInput;
  }

  async function executeRetryTool(inputExecution: {
    toolInput: Record<string, unknown>;
    context?: ToolExecutionContext;
  }): Promise<unknown> {
    const retryExecution = await toolCatalog.prepareExecution({
      toolName: retryToolName,
      toolInput: normalizeProjectToolInput(retryToolName, inputExecution.toolInput),
      context: inputExecution.context,
    });
    return await input.source.executeTool(
      retryToolName,
      retryExecution.toolInput,
      retryExecution.executeContext,
    );
  }

  async function executeWithRetry(inputExecution: {
    toolName: string;
    toolInput: Record<string, unknown>;
    activeProjectId: string | null;
    activeBranchId: string | null;
    context?: ToolExecutionContext;
    send: () => Promise<unknown>;
  }): Promise<unknown> {
    try {
      return await inputExecution.send();
    } catch (error) {
      if (
        input.shouldRetryWithTool?.({
          toolName: hasTrustedPlatformSource(input.source)
            ? platformMcpLegacyName(inputExecution.toolName)
            : inputExecution.toolName,
          toolInput: inputExecution.toolInput,
          activeProjectId: inputExecution.activeProjectId,
          activeBranchId: inputExecution.activeBranchId,
          error,
        }) && await accountRulesAllowFallback(inputExecution.context, retryToolName)
      ) {
        return await executeRetryTool(inputExecution);
      }

      throw error;
    }
  }

  /** Everything that decides what is sent: the tool's listed name, its arguments and its project. */
  async function prepareCall(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
  ) {
    if (currentPlatformToolName(toolName) !== toolName) {
      // A call under the previous name of a renamed platform tool.
      toolName = await resolveCalledPlatformToolName(
        toolName,
        hasTrustedPlatformSource(input.source),
        () => toolCatalog.listTools(context),
      );
    }
    const normalizedToolInput = (input.prepareToolInput
      ? await input.prepareToolInput({
        toolName: hasTrustedPlatformSource(input.source)
          ? platformMcpLegacyName(toolName)
          : toolName,
        toolInput: toChildRunToolInputRecord(args),
        context,
      })
      : undefined) ?? toChildRunToolInputRecord(args);
    const hostResolvedProject = hostResolvedProjects.get(normalizedToolInput);
    const trustedToolInput = normalizeProjectToolInput(toolName, normalizedToolInput);
    const prepare = () =>
      toolCatalog.prepareExecution({
        toolName,
        toolInput: trustedToolInput,
        context,
      });
    const {
      activeProjectId,
      toolInput: hydratedToolInput,
      executeContext,
    } = await (trace ? trace("chat.prepareRemoteTool", prepare) : prepare());
    return {
      toolName,
      hostResolvedProject,
      trustedToolInput,
      activeProjectId,
      hydratedToolInput,
      executeContext,
    };
  }

  type PreparedCall = Omit<Awaited<ReturnType<typeof prepareCall>>, "executeContext">;

  /** Send a prepared call, or the retry tool in its place when the policy asks for it. */
  async function sendCall(
    call: PreparedCall,
    activeBranchId: string | null,
    context: ToolExecutionContext | undefined,
    send: () => Promise<unknown>,
  ): Promise<unknown> {
    const { toolName, trustedToolInput, activeProjectId, hydratedToolInput } = call;
    let result: unknown;
    try {
      const execute = () =>
        executeWithRetry({
          toolName,
          toolInput: hydratedToolInput,
          activeProjectId,
          activeBranchId,
          context,
          send,
        });
      result = await (trace ? trace("chat.executeRemoteTool", execute) : execute());
    } catch (error) {
      if (isUnknownRemoteToolAnswer(error)) cachedCatalog.invalidate();
      throw error;
    }
    // The server no longer serves a tool the cached catalog advertised:
    // the next listing refetches the catalog.
    if (isUnknownRemoteToolAnswer(result)) cachedCatalog.invalidate();

    if (
      input.shouldRetryWithTool?.({
        toolName: hasTrustedPlatformSource(input.source)
          ? platformMcpLegacyName(toolName)
          : toolName,
        toolInput: hydratedToolInput,
        activeProjectId,
        activeBranchId,
        error: result,
      }) && await accountRulesAllowFallback(context, retryToolName)
    ) {
      return await executeRetryTool({ toolInput: trustedToolInput, context });
    }
    return result;
  }

  /** The project a successful navigation call switched to, or null when its answer does not confirm one. */
  function confirmedProjectSwitch(call: PreparedCall, result: unknown) {
    // A project the host resolved itself is confirmed against that
    // resolution alone: Studio only has to open it, may answer without
    // naming it, and cannot retarget the run by naming another one.
    if (call.hostResolvedProject) {
      return getProjectContextSwitchConfirmedByResolution(result, call.hostResolvedProject);
    }
    const requested = call.trustedToolInput.project_reference;
    return typeof requested === "string"
      ? getConfirmedProjectContextSwitch(result, requested)
      : null;
  }

  /** Send a prepared call and act on its result. */
  async function runCall(
    call: PreparedCall,
    context: ToolExecutionContext | undefined,
    send: () => Promise<unknown>,
  ): Promise<unknown> {
    const { toolName, hostResolvedProject, activeProjectId, hydratedToolInput } = call;
    const activeBranchId = resolveActiveBranchId(input.getActiveBranchId);
    const result = await sendCall(call, activeBranchId, context, send);

    if (!isSuccessfulProjectSteeringMutationResult(result)) {
      return result;
    }

    if (isProjectNavigationRemoteTool(toolName, input.projectScopedRemoteToolOptions)) {
      const confirmedProject = confirmedProjectSwitch(call, result);
      if (confirmedProject) {
        await input.onProjectSwitch?.(confirmedProject.projectId, confirmedProject);
        return result;
      }

      return isClaimedSuccessfulProjectContextSwitchResult(result)
        ? createUnconfirmedProjectContextSwitchResult()
        : result;
    }

    if (hostResolvedProject) {
      // Any other Studio call whose project the host resolved, such as
      // studio_navigate, moved Studio to that project once it succeeded.
      // Only a run with a delegated grant resolves projects, and its handler
      // compares the target to the run's project and ends the turn when
      // they differ. The resolution, not Studio's answer, names the target.
      await input.onProjectSwitch?.(hostResolvedProject.projectId, hostResolvedProject);
      return result;
    }

    const mutation = getProjectSteeringMutation({
      toolName: hasTrustedPlatformSource(input.source) ? platformMcpLegacyName(toolName) : toolName,
      toolInput: hydratedToolInput,
      activeProjectId,
      activeBranchId,
      steeringPaths: input.steeringPaths,
    });

    if (mutation.instructionsChanged || mutation.skillsChanged) {
      await input.onSteeringMutation?.(mutation);
    }

    return result;
  }

  const hosted: RemoteToolSource = inheritTrustedPlatformSource(input.source, {
    id: input.source.id,
    ...forwardDispose(catalogSource),
    listTools: (context) =>
      trace
        ? trace("chat.listRemoteTools", () => toolCatalog.listTools(context))
        : toolCatalog.listTools(context),
    async executeTool(toolName, args, context) {
      const { executeContext, ...call } = await prepareCall(toolName, args, context);
      return await runCall(
        call,
        context,
        () => input.source.executeTool(call.toolName, call.hydratedToolInput, executeContext),
      );
    },
  });
  registerRemoteCallPreparation(hosted, async (calledName, args, context) => {
    const { executeContext, ...call } = await prepareCall(calledName, args, context);
    const inner = await prepareInnerRemoteToolCall(
      input.source,
      call.toolName,
      call.hydratedToolInput,
      executeContext,
    );
    return {
      ...inner,
      execute: async (current) => {
        await assertPreparedRemoteToolCall(toolCatalog, call, current, input.defaultProjectId);
        return await runCall(
          call,
          current,
          () => inner.execute(withActiveProjectContext(current, call.activeProjectId)),
        );
      },
    };
  });
  return withProjectNameReader(
    toolCatalog,
    inheritConfirmingSource(input.source, hosted),
    (read) => (context) =>
      trace ? trace("chat.listRemoteTools", () => read(context)) : read(context),
  );
}

/** Input payload for create hosted project remote tool sources. */
export type CreateHostedProjectRemoteToolSourcesInput =
  & Omit<
    CreateHostedProjectRemoteToolSourceInput,
    "source" | "onProjectSwitch"
  >
  & {
    authToken: string;
    apiMcpUrl: string;
    /** Time remote discovery and execution without recording arguments or credentials. */
    traceRemoteTools?: HostToolTraceRunner;
    studioMcpUrl?: string | null;
    mcpServers?: readonly AgentServiceMcpServerConfig[];
    clientProfile?: RuntimeClientProfile | null;
    getProjectId: () => string | null | undefined;
    conversationId?: string;
    /** Studio may skip its own project lookup: the host resolves references. */
    studioProjectReferencesResolved?: boolean;
    /** The workspace tabs the Studio chat request carried, for `studio_current_location`. */
    studioTabs?: readonly StudioMcpTab[];
    createRemoteToolSource?: (
      config: RemoteMCPToolSourceConfig,
      server?: AgentServiceMcpServerConfig,
    ) => RemoteToolSource;
    onStudioProjectSwitch?: HostedProjectRemoteToolSourceProjectSwitchHandler;
  };

function resolveHostedProjectMcpServers(
  input: CreateHostedProjectRemoteToolSourcesInput,
): readonly AgentServiceMcpServerConfig[] {
  return input.mcpServers ?? defaultAgentServiceMcpServers();
}

/** Reject a required Studio server without an eligible transport. */
export function throwExplicitStudioMcpUnavailable(
  input: Pick<CreateHostedProjectRemoteToolSourcesInput, "studioMcpUrl" | "clientProfile">,
): never {
  const requirement =
    'Provide studioMcpUrl with a trusted Veryfront Studio client profile, or remove { kind: "veryfront-studio" } from mcpServers.';
  if (!input.studioMcpUrl) {
    throw CONFIG_INVALID.create({
      detail:
        `Explicit Veryfront Studio MCP server requires a hosted Studio MCP transport, but studioMcpUrl was not provided. ${requirement}`,
    });
  }

  const clientId = input.clientProfile?.id ?? "unknown";
  throw PERMISSION_DENIED.create({
    detail:
      `Explicit Veryfront Studio MCP server requires a hosted Studio MCP transport, but client "${clientId}" is not allowed to use Studio MCP. ${requirement}`,
  });
}

function createHostedProjectRemoteToolSourceFromConfig(
  input: CreateHostedProjectRemoteToolSourcesInput,
  server: AgentServiceMcpServerConfig,
  source: RemoteToolSource,
  onProjectSwitch?: HostedProjectRemoteToolSourceProjectSwitchHandler,
): RemoteToolSource {
  if (server.kind === "veryfront-api") markTrustedPlatformSource(source);
  const isPlatform = server.kind === "veryfront-api" || server.kind === "veryfront-studio";
  let accessProfileToolName = "veryfront__get_tool_access_profile";
  const traceRemoteTools = Object.hasOwn(input, "traceRemoteTools")
    ? input.traceRemoteTools
    : undefined;
  const resolveVisibility = server.kind === "veryfront-api"
    ? createCachedVeryfrontApiToolVisibility(traceRemoteTools)
    : undefined;
  const discoverySource = server.kind === "veryfront-api"
    ? inheritRemoteCallPreparation(
      source,
      inheritTrustedPlatformSource(source, {
        id: source.id,
        ...forwardDispose(source),
        async listTools(context?: ToolExecutionContext) {
          const listing = source.listTools(context);
          // Every fetched listing is filtered by the access profile. A hosted
          // run bound to this deployment's API knows the operation's name
          // before the listing, so the profile request overlaps it. A listing
          // that names another operation still fetches under that name.
          const profile = context?.runIdBindsToolAuthorization === true
            ? resolveVisibility?.prefetch({
              source,
              projectId: context.projectId ?? null,
              context,
              profileToolName: accessProfileToolName,
            })
            : undefined;
          let definitions: ToolDefinition[];
          try {
            definitions = await listing;
          } catch (error) {
            // Discovery work never outlives the listing that started it.
            await profile?.settled;
            profile?.drop();
            throw error;
          }
          accessProfileToolName = resolveVeryfrontApiToolAccessProfileToolName(definitions);
          return definitions;
        },
        executeTool: (
          name: string,
          args: Record<string, unknown>,
          context?: ToolExecutionContext,
        ) => source.executeTool(name, args, context),
      }),
    )
    : source;
  const wireSource = isPlatform ? createLivePlatformMcpSource(discoverySource) : source;
  const policySource = createHostedMcpToolPolicySource(
    wireSource,
    isPlatform ? withPlatformMcpPolicyAliases(server.toolPolicy) : server.toolPolicy,
  );
  const allowedNames = input.activatedRemoteToolNames !== undefined
    ? input.activatedRemoteToolNames
    : input.allowedToolNames;
  // A selector for either name of a renamed platform tool admits that one tool.
  const isAllowedName = (name: string): boolean => {
    if (!allowedNames || allowedNames.has(name)) return true;
    const renamed = isPlatform ? renamedPlatformToolNameCounterpart(name) : undefined;
    return renamed !== undefined && allowedNames.has(renamed);
  };
  const assertAllowedName = (name: string): void => {
    if (isAllowedName(name)) return;
    throw PERMISSION_DENIED.create({ detail: `Tool "${name}" is not allowed for this run` });
  };
  const runtimeHookOptions = () => ({
    ...(input.prepareToolInput !== undefined ? { prepareToolInput: input.prepareToolInput } : {}),
    ...(input.retryToolName !== undefined ? { retryToolName: input.retryToolName } : {}),
    ...(input.shouldRetryWithTool !== undefined
      ? { shouldRetryWithTool: input.shouldRetryWithTool }
      : {}),
    ...(input.steeringPaths !== undefined ? { steeringPaths: input.steeringPaths } : {}),
    ...(input.onSteeringMutation !== undefined
      ? { onSteeringMutation: input.onSteeringMutation }
      : {}),
    ...(onProjectSwitch !== undefined ? { onProjectSwitch } : {}),
  });
  const hostedSource = createRunCachedHostedProjectRemoteToolSource(
    {
      source: policySource,
      ...(input.defaultProjectId !== undefined ? { defaultProjectId: input.defaultProjectId } : {}),
      ...(input.getActiveBranchId !== undefined
        ? { getActiveBranchId: input.getActiveBranchId }
        : {}),
      ...(!isPlatform && allowedNames !== undefined ? { allowedToolNames: allowedNames } : {}),
      ...(input.projectScopedRemoteToolOptions !== undefined
        ? { projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions }
        : {}),
      ...runtimeHookOptions(),
    },
    { getSourceProjectId: input.getProjectId },
    traceRemoteTools,
    resolveVisibility && (async (projectId, context, prepareCatalog) => {
      const visible = await resolveVisibility({
        source,
        projectId,
        context,
        profileToolName: accessProfileToolName,
      }, prepareCatalog);
      return (name: string) =>
        visible(name) && (
          isAllowedName(name) || isAllowedName(platformMcpLegacyName(name)) ||
          isAllowedName(`veryfront__${name}`)
        );
    }),
  );
  if (!isPlatform) return hostedSource;
  const platformSource = createLivePlatformMcpSource(hostedSource);
  const filtered: RemoteToolSource = inheritTrustedPlatformSource(platformSource, {
    id: platformSource.id,
    ...forwardDispose(platformSource),
    listTools: async (context) =>
      (await platformSource.listTools(context)).filter(({ name }) => isAllowedName(name)),
    executeTool: (name, args, context) => {
      assertAllowedName(name);
      return platformSource.executeTool(name, args, context);
    },
  });
  inheritRemoteCallPreparation(platformSource, filtered, { check: assertAllowedName });
  return withProjectNameReader(
    platformSource,
    inheritConfirmingSource(platformSource, filtered),
    (read) => async (context) => (await read(context)).filter(({ name }) => isAllowedName(name)),
  );
}

export function createHostedMcpToolPolicySource(
  source: RemoteToolSource,
  policy: AgentMcpToolPolicy | undefined,
): RemoteToolSource {
  return wrapRemoteToolSourceWithMcpPolicy(source, policy, {
    deniedDetail: (toolName) => `Tool "${toolName}" is not allowed for this MCP server`,
  });
}

/** Create hosted project remote tool sources. */
export function createHostedProjectRemoteToolSources(
  input: CreateHostedProjectRemoteToolSourcesInput,
): RemoteToolSource[] {
  const createRemoteToolSource = input.createRemoteToolSource ?? createRemoteMCPToolSource;
  const sources: RemoteToolSource[] = [];
  const mcpServers = resolveHostedProjectMcpServers(input);
  const hasExplicitMcpServers = input.mcpServers !== undefined;

  for (const server of mcpServers) {
    const remoteConfig = createAgentServiceRemoteMcpConfig({
      server,
      authToken: input.authToken,
      apiMcpUrl: input.apiMcpUrl,
      studioMcpUrl: input.studioMcpUrl,
      clientProfile: input.clientProfile,
      getProjectId: input.getProjectId,
      conversationId: input.conversationId,
      studioProjectReferencesResolved: input.studioProjectReferencesResolved === true,
      ...(input.studioTabs ? { studioTabs: input.studioTabs } : {}),
    });
    if (!remoteConfig) {
      if (
        hasExplicitMcpServers && server.kind === "veryfront-studio" && server.required !== false
      ) {
        throwExplicitStudioMcpUnavailable(input);
      }
      continue;
    }

    sources.push(
      createHostedProjectRemoteToolSourceFromConfig(
        input,
        server,
        createRemoteToolSource(remoteConfig, server),
        server.kind === "veryfront-studio" ? input.onStudioProjectSwitch : undefined,
      ),
    );
  }

  return sources;
}
