import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { inheritTerminalRunControl } from "../runtime/terminal-run-control.ts";
import { prepareDuringRemoteMcpRequest } from "#veryfront/tool/remote-mcp-dispatch.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";
import type {
  HostToolTraceRunner,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";

export type VeryfrontApiToolAccessVisibility = "visible" | "hidden";
export type VeryfrontApiToolAccessFamily = "collaboration" | "runtime" | "domains" | "export";
export type VeryfrontApiToolAccessAction =
  | "create_invite"
  | "delete_member"
  | "create_server"
  | "delete_server"
  | "create_domain"
  | "download_release";

export type VeryfrontApiToolAccessDecision = {
  visibility: VeryfrontApiToolAccessVisibility;
  reasonCode: string;
};

export type VeryfrontApiToolAccessActionOverride = {
  action: VeryfrontApiToolAccessAction;
  decision: VeryfrontApiToolAccessDecision;
};

export type VeryfrontApiToolAccessFamilyProfile = {
  family: VeryfrontApiToolAccessFamily;
  defaultDecision: VeryfrontApiToolAccessDecision;
  actionOverrides: VeryfrontApiToolAccessActionOverride[];
};

export type VeryfrontApiToolAccessProfile = {
  version: 1;
  freshness: {
    resolvedAt: string;
    validForMs: number;
    failClosedOnExpiry: true;
  };
  families: VeryfrontApiToolAccessFamilyProfile[];
};

type VeryfrontApiToolAccessRule = {
  family: VeryfrontApiToolAccessFamily;
  action: VeryfrontApiToolAccessAction;
};

type FilterMode = "open" | "closed";

const TOOL_ACCESS_PROFILE_TOOL_NAME = "get_tool_access_profile";
const CANONICAL_TOOL_ACCESS_PROFILE_TOOL_NAME = `veryfront__${TOOL_ACCESS_PROFILE_TOOL_NAME}`;

const toolAccessRules = new Map<string, VeryfrontApiToolAccessRule>([
  ["upsert_project_member", { family: "collaboration", action: "create_invite" }],
  // The previous name of upsert_project_member. Gate it like its replacement so a hidden
  // create_invite action cannot leak through either name. Inert once the API drops it.
  ["create_project_invitation", { family: "collaboration", action: "create_invite" }],
  // The API still lists the deprecated create_invite tool. Gate it like its replacement so a
  // hidden create_invite action cannot leak through the alias. Inert once the API drops it.
  ["create_invite", { family: "collaboration", action: "create_invite" }],
  ["delete_project_member", { family: "collaboration", action: "delete_member" }],
  // The API keeps the deprecated delete_member tool as an alias. Gate it like its replacement so a
  // hidden delete_member action cannot leak through either name.
  ["delete_member", { family: "collaboration", action: "delete_member" }],
  ["create_server", { family: "runtime", action: "create_server" }],
  ["delete_server", { family: "runtime", action: "delete_server" }],
  ["create_domain", { family: "domains", action: "create_domain" }],
  ["download_release", { family: "export", action: "download_release" }],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getStringProperty(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function getNumberProperty(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseVisibility(value: string | null): VeryfrontApiToolAccessVisibility | null {
  return value === "visible" || value === "hidden" ? value : null;
}

function parseFamily(value: string | null): VeryfrontApiToolAccessFamily | null {
  return value === "collaboration" || value === "runtime" || value === "domains" ||
      value === "export"
    ? value
    : null;
}

function parseAction(value: string | null): VeryfrontApiToolAccessAction | null {
  return value === "create_invite" || value === "delete_member" ||
      value === "create_server" || value === "delete_server" || value === "create_domain" ||
      value === "download_release"
    ? value
    : null;
}

function parseDecision(value: unknown): VeryfrontApiToolAccessDecision | null {
  if (!isRecord(value)) {
    return null;
  }

  const visibility = parseVisibility(getStringProperty(value, "visibility"));
  const reasonCode = getStringProperty(value, "reason_code");
  if (!visibility || !reasonCode) {
    return null;
  }

  return { visibility, reasonCode };
}

function parseActionOverride(value: unknown): VeryfrontApiToolAccessActionOverride | null {
  if (!isRecord(value)) {
    return null;
  }

  const action = parseAction(getStringProperty(value, "action"));
  const decision = parseDecision(value.decision);
  if (!action || !decision) {
    return null;
  }

  return { action, decision };
}

function parseActionOverrides(value: unknown): VeryfrontApiToolAccessActionOverride[] | null {
  if (!Array.isArray(value)) {
    return [];
  }

  const overrides: VeryfrontApiToolAccessActionOverride[] = [];
  for (const entry of value) {
    const override = parseActionOverride(entry);
    if (!override) {
      return null;
    }
    overrides.push(override);
  }
  return overrides;
}

function parseFamilyProfile(value: unknown): VeryfrontApiToolAccessFamilyProfile | null {
  if (!isRecord(value)) {
    return null;
  }

  const family = parseFamily(getStringProperty(value, "family"));
  const defaultDecision = parseDecision(value.default_decision);
  const actionOverrides = parseActionOverrides(value.action_overrides);
  if (!family || !defaultDecision || !actionOverrides) {
    return null;
  }

  return {
    family,
    defaultDecision,
    actionOverrides,
  };
}

function parseFamilies(value: unknown): VeryfrontApiToolAccessFamilyProfile[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const families: VeryfrontApiToolAccessFamilyProfile[] = [];
  for (const entry of value) {
    const family = parseFamilyProfile(entry);
    if (!family) {
      return null;
    }
    families.push(family);
  }
  return families;
}

export function parseVeryfrontApiToolAccessProfile(
  value: unknown,
): VeryfrontApiToolAccessProfile | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.freshness)) {
    return null;
  }

  const resolvedAt = getStringProperty(value.freshness, "resolved_at");
  const validForMs = getNumberProperty(value.freshness, "valid_for_ms");
  const failClosedOnExpiry = value.freshness.fail_closed_on_expiry;
  const families = parseFamilies(value.families);
  if (!resolvedAt || validForMs === null || failClosedOnExpiry !== true || !families) {
    return null;
  }

  return {
    version: 1,
    freshness: {
      resolvedAt,
      validForMs,
      failClosedOnExpiry,
    },
    families,
  };
}

export function isVeryfrontApiToolAccessProfileFresh(
  profile: VeryfrontApiToolAccessProfile,
  nowMs = Date.now(),
): boolean {
  const resolvedAtMs = Date.parse(profile.freshness.resolvedAt);
  if (!Number.isFinite(resolvedAtMs)) {
    return false;
  }

  return nowMs <= resolvedAtMs + profile.freshness.validForMs;
}

function getToolAccessDecision(
  profile: VeryfrontApiToolAccessProfile,
  rule: VeryfrontApiToolAccessRule,
): VeryfrontApiToolAccessDecision | null {
  const family = profile.families.find((candidate) => candidate.family === rule.family);
  if (!family) {
    return null;
  }

  return family.actionOverrides.find((override) => override.action === rule.action)?.decision ??
    family.defaultDecision;
}

export function shouldExposeVeryfrontApiTool(
  profile: VeryfrontApiToolAccessProfile | null,
  toolName: string,
  mode: FilterMode = "open",
): boolean {
  const rule = toolAccessRules.get(platformMcpLegacyName(toolName));
  if (!rule) {
    return true;
  }

  if (!profile) {
    return mode === "open";
  }

  const decision = getToolAccessDecision(profile, rule);
  return decision?.visibility === "visible";
}

export function filterVeryfrontApiToolDefinitionsByAccessProfile(input: {
  toolDefinitions: readonly ToolDefinition[];
  profile: VeryfrontApiToolAccessProfile | null;
  mode?: FilterMode;
}): ToolDefinition[] {
  return input.toolDefinitions.filter((toolDefinition) =>
    shouldExposeVeryfrontApiTool(input.profile, toolDefinition.name, input.mode ?? "open")
  );
}

/** Resolve the access-profile operation's raw transport spelling from its catalog. */
export function resolveVeryfrontApiToolAccessProfileToolName(
  toolDefinitions: readonly ToolDefinition[],
): string {
  if (toolDefinitions.some(({ name }) => name === CANONICAL_TOOL_ACCESS_PROFILE_TOOL_NAME)) {
    return CANONICAL_TOOL_ACCESS_PROFILE_TOOL_NAME;
  }
  if (toolDefinitions.some(({ name }) => name === TOOL_ACCESS_PROFILE_TOOL_NAME)) {
    return TOOL_ACCESS_PROFILE_TOOL_NAME;
  }
  return toolDefinitions.some(({ name }) => name.startsWith("veryfront__"))
    ? CANONICAL_TOOL_ACCESS_PROFILE_TOOL_NAME
    : TOOL_ACCESS_PROFILE_TOOL_NAME;
}

function accessProfileExecutionContext(
  context: ToolExecutionContext | undefined,
): ToolExecutionContext | undefined {
  if (!context?.requestToolApproval) return context;
  // Discovery is a framework read, not a call that borrowed a tool's approval.
  const { requestToolApproval: _approval, ...frameworkContext } = context;
  return inheritTerminalRunControl(context, frameworkContext);
}

export async function fetchVeryfrontApiToolAccessProfile(input: {
  source: RemoteToolSource;
  projectId: string;
  context?: ToolExecutionContext;
  toolName?: string;
}): Promise<VeryfrontApiToolAccessProfile | null> {
  const executeContext = accessProfileExecutionContext(input.context);
  const rawProfile = await input.source.executeTool(
    input.toolName ?? CANONICAL_TOOL_ACCESS_PROFILE_TOOL_NAME,
    { project_reference: input.projectId },
    executeContext,
  );
  return parseVeryfrontApiToolAccessProfile(rawProfile);
}

export async function filterVeryfrontApiToolDefinitionsWithAccessProfile(input: {
  source: RemoteToolSource;
  toolDefinitions: readonly ToolDefinition[];
  projectId: string | null;
  context?: ToolExecutionContext;
  nowMs?: number;
  profileToolName?: string;
}): Promise<ToolDefinition[]> {
  if (!input.projectId) {
    return [...input.toolDefinitions];
  }

  try {
    const profile = await fetchVeryfrontApiToolAccessProfile({
      source: input.source,
      projectId: input.projectId,
      context: input.context,
      toolName: input.profileToolName,
    });
    if (profile && isVeryfrontApiToolAccessProfileFresh(profile, input.nowMs)) {
      return filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions: input.toolDefinitions,
        profile,
      });
    }
  } catch {
    // Fall through to fail-closed visibility for mapped API-owned tools.
  }

  return filterVeryfrontApiToolDefinitionsByAccessProfile({
    toolDefinitions: input.toolDefinitions,
    profile: null,
    mode: "closed",
  });
}

type ProfileRequest = Omit<
  Parameters<typeof filterVeryfrontApiToolDefinitionsWithAccessProfile>[0],
  "toolDefinitions"
>;

type VeryfrontApiToolAccessProfileScope = {
  readonly projectId: string;
  readonly toolName: string | undefined;
  readonly authToken: unknown;
  readonly branch: unknown;
  readonly runId: unknown;
};

function isSameVeryfrontApiToolAccessProfileScope(
  left: VeryfrontApiToolAccessProfileScope,
  right: VeryfrontApiToolAccessProfileScope,
): boolean {
  return left.projectId === right.projectId && left.toolName === right.toolName &&
    left.authToken === right.authToken && left.branch === right.branch &&
    left.runId === right.runId;
}

/** Run-scoped access profile visibility, see {@link createCachedVeryfrontApiToolVisibility}. */
export type CachedVeryfrontApiToolVisibility = {
  (input: ProfileRequest, prepareCatalog?: () => void): Promise<(name: string) => boolean>;
  /**
   * Start the profile request a listing will need, so it overlaps the catalog
   * fetch. The next resolution for the same scope uses its answer, including
   * a failure, which fails that listing closed. A resolution for another
   * scope, such as a different profile tool name, fetches its own profile.
   * Call `drop` when the listing fails, after awaiting `settled`.
   */
  prefetch(input: ProfileRequest): { settled: Promise<void>; drop(): void };
};

/**
 * Resolve a name predicate that reuses one fetched profile while it
 * stays fresh, for the same project, credential, branch and run. Concurrent
 * listings share one fetch. A failed, malformed or expired profile is never
 * reused: the listing fails closed and the next one fetches again. Create one
 * per run.
 */
export function createCachedVeryfrontApiToolVisibility(
  trace?: HostToolTraceRunner,
): CachedVeryfrontApiToolVisibility {
  let cached:
    | { scope: VeryfrontApiToolAccessProfileScope; profile: VeryfrontApiToolAccessProfile }
    | undefined;
  let inFlight:
    | {
      scope: VeryfrontApiToolAccessProfileScope;
      signal: AbortSignal | undefined;
      promise?: Promise<VeryfrontApiToolAccessProfile | null>;
    }
    | undefined;

  function fetchProfile(
    input: ProfileRequest,
    scope: VeryfrontApiToolAccessProfileScope,
  ): NonNullable<typeof inFlight> {
    const entry: NonNullable<typeof inFlight> = { scope, signal: readSignal(input.context) };
    inFlight = entry;
    entry.promise = (async () => {
      try {
        const requestProfile = () =>
          fetchVeryfrontApiToolAccessProfile({
            source: input.source,
            projectId: scope.projectId,
            context: input.context,
            toolName: input.profileToolName,
          });
        const profile =
          await (trace ? trace("chat.fetchToolAccessProfile", requestProfile) : requestProfile());
        if (inFlight === entry && profile && isVeryfrontApiToolAccessProfileFresh(profile)) {
          cached = { scope, profile };
        }
        return profile;
      } finally {
        if (inFlight === entry) inFlight = undefined;
      }
    })();
    return entry;
  }

  /** Load a profile, or `null` so the listing fails closed. */
  async function loadProfile(
    input: ProfileRequest,
    scope: VeryfrontApiToolAccessProfileScope,
  ): Promise<VeryfrontApiToolAccessProfile | null> {
    const signal = readSignal(input.context);
    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = inFlight && isSameVeryfrontApiToolAccessProfileScope(inFlight.scope, scope)
        ? inFlight
        : fetchProfile(input, scope);
      try {
        const profile = await entry.promise!;
        signal?.throwIfAborted();
        return profile;
      } catch {
        // A shared fetch ended because the caller that started it was
        // cancelled. This caller was not, so it fetches for itself once.
        const initiatorCancelled = !signal?.aborted && entry.signal !== signal &&
          entry.signal?.aborted === true;
        if (!initiatorCancelled) return null;
      }
    }
    return null;
  }

  function profileScope(
    input: ProfileRequest & { projectId: string },
  ): VeryfrontApiToolAccessProfileScope {
    return {
      projectId: input.projectId,
      toolName: input.profileToolName,
      authToken: input.context?.authToken,
      branch: input.context?.branch,
      runId: input.context?.runId,
    };
  }

  function cachedProfile(scope: VeryfrontApiToolAccessProfileScope, nowMs?: number) {
    return cached && isSameVeryfrontApiToolAccessProfileScope(cached.scope, scope) &&
        isVeryfrontApiToolAccessProfileFresh(cached.profile, nowMs)
      ? cached.profile
      : undefined;
  }

  // Preparation and transport must share the same context for the dispatch observer.
  const profileRequest = (input: ProfileRequest) => ({
    ...input,
    context: accessProfileExecutionContext(input.context),
  });

  let prefetched:
    | {
      scope: VeryfrontApiToolAccessProfileScope;
      promise: Promise<VeryfrontApiToolAccessProfile | null>;
    }
    | undefined;

  async function resolve(input: ProfileRequest, prepareCatalog?: () => void) {
    if (!input.projectId) {
      return () => true;
    }
    const request = profileRequest(input);
    const scope = profileScope({ ...input, projectId: input.projectId });
    const early = prefetched && isSameVeryfrontApiToolAccessProfileScope(prefetched.scope, scope)
      ? prefetched
      : undefined;
    let profile: VeryfrontApiToolAccessProfile | null;
    if (early) {
      prefetched = undefined;
      prepareCatalog?.();
      profile = cachedProfile(scope, input.nowMs) ?? await early.promise;
    } else if (prepareCatalog && request.context && !cached && !inFlight) {
      profile = await prepareDuringRemoteMcpRequest(
        request.context,
        () => loadProfile(request, scope),
        prepareCatalog,
      );
    } else {
      // Preserve the freshness check after validation, including on refresh.
      prepareCatalog?.();
      profile = cachedProfile(scope, input.nowMs) ?? await loadProfile(request, scope);
    }

    const fresh = profile && isVeryfrontApiToolAccessProfileFresh(profile, input.nowMs)
      ? profile
      : null;
    return (name: string) => shouldExposeVeryfrontApiTool(fresh, name, "closed");
  }

  function prefetch(input: ProfileRequest) {
    const none = { settled: Promise.resolve(), drop() {} };
    if (!input.projectId) return none;
    const scope = profileScope({ ...input, projectId: input.projectId });
    if (cachedProfile(scope, input.nowMs)) return none;
    // loadProfile settles to null on failure and joins a request in flight.
    const entry = { scope, promise: loadProfile(profileRequest(input), scope) };
    prefetched = entry;
    return {
      settled: entry.promise.then(() => undefined),
      drop() {
        if (prefetched === entry) prefetched = undefined;
      },
    };
  }

  return Object.assign(resolve, { prefetch });
}
