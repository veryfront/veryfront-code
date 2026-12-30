import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import {
  confirmRunningToolStart,
  isConfirmingExecute,
  isConfirmingSource,
  markConfirmingExecute,
  markConfirmingSource,
} from "#veryfront/tool/approval-start-gate.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { recordToolDispatchNotStarted } from "#veryfront/tool/dispatch-attempt.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { withProjectNameReader } from "#veryfront/tool/project-scoped-remote-tools.ts";
import { inheritTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  type PreparedRemoteToolCall,
  prepareInnerRemoteToolCall,
  prepareRemoteToolCall,
  registerRemoteCallPreparation,
} from "#veryfront/tool/prepared-remote-call.ts";
import { CONFIG_INVALID, PERMISSION_DENIED, VeryfrontError } from "#veryfront/errors";
import type {
  HostToolDefinition,
  HostToolSet,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";
import {
  askToolCallApproval,
  carryCoveredToolCall,
  combineToolApprovalPolicies,
  describeToolApproval,
  isPerCallToolApprovalPolicy,
  namesNoApproversDetail,
  ownToolTitle,
  readToolApprovalMetadata,
  snapshotToolApprovalArguments,
  snapshotToolApprovalPolicy,
  throwIfRunCancelled,
  type ToolApprovalOrigin,
  type ToolApprovalOriginSource,
  type ToolApprovalPolicy,
  withToolApprovalRefusal,
} from "#veryfront/tool/approval.ts";
import type {
  AgentMcpToolApproval,
  AgentMcpToolApprovalPolicy,
  AgentMcpToolPolicy,
} from "./types.ts";

const ReflectApply = Reflect.apply;
const ArrayIncludes = Array.prototype.includes;
const isArray = Array.isArray;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

function includesName(names: readonly string[], toolName: string): boolean {
  return ReflectApply(ArrayIncludes, names, [toolName]);
}

export type McpToolPolicyGate = {
  allows(toolName: string): boolean;
  filterDefinitions<T extends { name: string }>(definitions: readonly T[]): T[];
  assertAllowed(toolName: string): void;
  /** Whether a call to this tool must wait for human approval. Unknown shapes fail closed. */
  requiresApproval(toolName: string): boolean;
};

function isApprovalOff(approval: unknown): boolean {
  return approval === undefined || approval === "never";
}

function isPolicyEmpty(policy: AgentMcpToolPolicy | undefined): boolean {
  return policy?.allow === undefined && policy?.deny === undefined &&
    isApprovalOff(policy?.approval) && policy?.approvalPolicy === undefined;
}

function isToolsApproval(approval: unknown): approval is { tools: string[] } {
  return approval !== null && typeof approval === "object" && !isArray(approval) &&
    isArray((approval as { tools?: unknown }).tools);
}

/** Whether `approval` gates `toolName`. Anything but a known shape gates every call. */
function approvalGates(approval: unknown, toolName: string): boolean {
  if (isApprovalOff(approval)) return false;
  if (approval === "always") return true;
  if (isToolsApproval(approval)) return includesName(approval.tools, toolName);
  return true;
}

function invalidApproval(label: string, detail: string): VeryfrontError {
  return CONFIG_INVALID.create({ detail: `MCP server "${label}" toolPolicy.${detail}` });
}

function assertValidApproval(approval: unknown, label: string): void {
  if (isApprovalOff(approval) || approval === "always") return;
  if (!isToolsApproval(approval)) {
    throw invalidApproval(label, 'approval must be "never", "always" or { tools: string[] }');
  }
  const keys = objectKeys(approval);
  for (let index = 0; index < keys.length; index++) {
    if (keys[index] !== "tools") {
      throw invalidApproval(label, `approval has unknown key "${keys[index]}"`);
    }
  }
  const tools = approval.tools;
  for (let index = 0; index < tools.length; index++) {
    const name = tools[index];
    if (typeof name !== "string" || name.length === 0) {
      throw invalidApproval(label, "approval.tools must list non-empty tool names");
    }
  }
}

/**
 * The approval policy a gated call asks under: validated with the same rules as a local tool's
 * `approval`, without `summary`, which names arguments no single MCP server shares.
 */
function snapshotMcpApprovalPolicy(
  policy: AgentMcpToolPolicy | undefined,
  label: string,
): ToolApprovalPolicy {
  const approvalPolicy = policy?.approvalPolicy as unknown;
  if (approvalPolicy === undefined) return {};
  if (isApprovalOff(policy?.approval)) {
    throw invalidApproval(label, 'approvalPolicy requires approval "always" or { tools }');
  }
  if (
    approvalPolicy !== null && typeof approvalPolicy === "object" &&
    objectHasOwn(approvalPolicy, "summary")
  ) {
    throw invalidApproval(label, 'approvalPolicy has unknown key "summary"');
  }
  try {
    return snapshotToolApprovalPolicy(approvalPolicy, `${label}`) ?? {};
  } catch (error) {
    if (error instanceof VeryfrontError) {
      throw invalidApproval(label, `approvalPolicy is invalid: ${error.detail ?? error.message}`);
    }
    throw error;
  }
}

/**
 * Validate a policy's approval settings, so a typo fails when the server is configured. There is no
 * default approver: an approval that gates calls must name its approvers in `approvalPolicy`.
 */
export function assertValidMcpToolApproval(
  policy: AgentMcpToolPolicy | undefined,
  label: string,
): void {
  assertValidApproval(policy?.approval, label);
  const approvalPolicy = snapshotMcpApprovalPolicy(policy, label);
  if (!isApprovalOff(policy?.approval) && approvalPolicy.approvers === undefined) {
    throw invalidApproval(label, namesNoApproversDetail("approvalPolicy"));
  }
}

/**
 * The stricter of two layers' approval settings for one server: `"always"` wins, and two tool
 * lists gate every tool either names.
 */
export function mergeMcpToolApproval(
  outer: AgentMcpToolApproval | undefined,
  inner: AgentMcpToolApproval | undefined,
): AgentMcpToolApproval | undefined {
  if (outer === undefined) return inner;
  if (inner === undefined) return outer;
  if (outer === "never") return inner;
  if (inner === "never") return outer;
  if (!isToolsApproval(outer) || !isToolsApproval(inner)) return "always";
  const tools = [...outer.tools];
  for (let index = 0; index < inner.tools.length; index++) {
    const name = inner.tools[index]!;
    if (!includesName(tools, name)) tools[tools.length] = name;
  }
  return { tools };
}

/** One approver policy for two layers' settings: each strictness wins. */
export function mergeMcpToolApprovalPolicy(
  outer: AgentMcpToolApprovalPolicy | undefined,
  inner: AgentMcpToolApprovalPolicy | undefined,
): AgentMcpToolApprovalPolicy | undefined {
  if (outer === undefined) return inner;
  if (inner === undefined) return outer;
  return combineToolApprovalPolicies(outer, inner);
}

/**
 * Run a gated MCP call once a checker approves it. The call runs on the approved JSON snapshot of
 * its arguments; a refusal is returned instead, and a missing approval channel throws, so neither
 * reaches the MCP server.
 */
async function runApprovedMcpToolCall(
  receiver: unknown,
  toolName: string,
  args: unknown,
  context: ToolExecutionContext | undefined,
  policy: ToolApprovalPolicy,
  origin: ToolApprovalOriginSource,
  leavesStart: boolean,
  run: (input: Record<string, unknown>) => unknown,
  prepare?: (input: Record<string, unknown>) => Promise<PreparedRemoteToolCall | undefined>,
): Promise<unknown> {
  let input: Record<string, unknown>;
  let prepared: PreparedRemoteToolCall | undefined;
  try {
    input = snapshotToolApprovalArguments(toolName, args ?? {});
    prepared = await prepare?.(input);
    if (prepared) {
      const called = input;
      input = snapshotToolApprovalArguments(toolName, prepared.input);
      // An approval already given for the call as it was made covers it as it is sent.
      carryCoveredToolCall(context?.requestToolApproval, toolName, called, input);
    }
    const refusal = await askToolCallApproval(receiver, toolName, policy, input, context, origin);
    if (refusal) {
      recordToolDispatchNotStarted(refusal, context);
      return refusal;
    }
    throwIfRunCancelled(context);
  } catch (error) {
    recordToolDispatchNotStarted(error, context);
    throw error;
  }
  // A tool that confirms its own calls does so after an approval it may still ask for.
  const starting = leavesStart ? undefined : confirmRunningToolStart(toolName, true, context);
  if (starting) await starting;
  return await (prepared ? prepared.execute(context) : run(input));
}

/** Run a call this policy asks no approval for. A rule may still have had it approved. */
function runUngatedMcpToolCall<T>(
  toolName: string,
  context: ToolExecutionContext | undefined,
  leavesStart: boolean,
  run: () => T,
): T | Promise<Awaited<T>> {
  const starting = leavesStart ? undefined : confirmRunningToolStart(toolName, false, context);
  return starting ? chainPrivatePromise(starting, run) as Promise<Awaited<T>> : run();
}

/**
 * Where a remote call goes, with the title and input schema its tool is listed with for this call's context. Read
 * fresh, never cached: a source's catalog can differ per context, and a stale or another context's listing would show
 * the checker the wrong labels. Display only: a listing that fails leaves the titles out.
 */
async function listedApprovalOrigin(
  source: RemoteToolSource,
  serverId: string,
  toolName: string,
  context: ToolExecutionContext | undefined,
): Promise<ToolApprovalOrigin> {
  try {
    const definitions = await source.listTools(context);
    for (let index = 0; index < definitions.length; index++) {
      const definition = definitions[index]!;
      if (definition.name !== toolName) continue;
      return {
        mcpServerId: serverId,
        title: ownToolTitle(definition),
        inputSchema: definition.parameters,
        sensitiveArguments: definition.sensitiveArguments,
      };
    }
  } catch {
    // The listing only labels the request.
  }
  return { mcpServerId: serverId };
}

function withRefusalOutput<T extends { outputSchema?: unknown }>(definition: T): T {
  const outputSchema = definition.outputSchema;
  if (outputSchema === undefined || outputSchema === null || typeof outputSchema !== "object") {
    return definition;
  }
  return {
    ...definition,
    outputSchema: withToolApprovalRefusal(
      outputSchema as Parameters<typeof withToolApprovalRefusal>[0],
    ),
  };
}

/**
 * The definition with the approval this server's policy asks for, beside any its source already publishes, so a rule
 * on the call sees whom it names and one request covers both. An approval decided per call stays as it is.
 */
function withPublishedApproval(
  definition: ToolDefinition,
  policy: ToolApprovalPolicy,
): ToolDefinition {
  const own = definition.approval === undefined
    ? undefined
    : readToolApprovalMetadata(definition.approval, definition.name);
  if (own && isPerCallToolApprovalPolicy(own)) return definition;
  return {
    ...definition,
    approval: describeToolApproval(own ? combineToolApprovalPolicies(own, policy) : policy),
  };
}

/** As `withPublishedApproval`, for a tool the host already holds. */
function publishedHostApproval(
  definition: HostToolDefinition,
  policy: ToolApprovalPolicy,
): ToolApprovalPolicy {
  const own = definition.sourceApproval;
  if (own === undefined) return policy;
  return isPerCallToolApprovalPolicy(own) ? own : combineToolApprovalPolicies(own, policy);
}

function defaultDeniedDetail(toolName: string): string {
  return `Tool "${toolName}" is not allowed for this run`;
}

export function createMcpToolPolicyGate(
  policy: AgentMcpToolPolicy | undefined,
  options?: { deniedDetail?: (toolName: string) => string },
): McpToolPolicyGate {
  const deniedDetail = options?.deniedDetail ?? defaultDeniedDetail;

  const allows = (toolName: string): boolean => {
    const deny = policy?.deny;
    if (deny !== undefined && includesName(deny, toolName)) return false;

    const allow = policy?.allow;
    if (allow !== undefined) return includesName(allow, toolName);

    return true;
  };

  const filterDefinitions = <T extends { name: string }>(definitions: readonly T[]): T[] => {
    // Platform policy getters expand every selector to its wire aliases.
    // Index them once for this synchronous pass, after discovery resolves.
    // Neither the next listing nor execution may reuse these decisions.
    const denied = policy?.deny;
    const allowed = policy?.allow;
    const deny = denied === undefined ? undefined : createPrivateSet(denied);
    const allow = allowed === undefined ? undefined : createPrivateSet(allowed);
    const filtered: T[] = [];
    for (let index = 0; index < definitions.length; index++) {
      const definition = definitions[index];
      if (definition === undefined) continue;
      const name = definition.name;
      if (deny?.has(name) || (allow && !allow.has(name))) continue;
      filtered[filtered.length] = definition;
    }
    return filtered;
  };

  const assertAllowed = (toolName: string): void => {
    if (allows(toolName)) return;

    throw PERMISSION_DENIED.create({ detail: deniedDetail(toolName) });
  };

  const requiresApproval = (toolName: string): boolean => approvalGates(policy?.approval, toolName);

  return { allows, filterDefinitions, assertAllowed, requiresApproval };
}

export function wrapRemoteToolSourceWithMcpPolicy(
  source: RemoteToolSource,
  policy: AgentMcpToolPolicy | undefined,
  options?: { deniedDetail?: (toolName: string, sourceId: string) => string },
): RemoteToolSource {
  const serverId = source.id;
  assertValidMcpToolApproval(policy, serverId);
  if (isPolicyEmpty(policy)) return source;

  const gate = createMcpToolPolicyGate(policy, {
    deniedDetail: (toolName) =>
      options?.deniedDetail?.(toolName, serverId) ??
        defaultDeniedDetail(toolName),
  });

  /** Run one call under this policy. A gated call the source can prepare is prepared before it is asked about. */
  const runCall = (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
    run: (input: Record<string, unknown>) => Promise<unknown>,
    prepared?: PreparedRemoteToolCall,
  ): Promise<unknown> => {
    gate.assertAllowed(toolName);
    const leavesStart = isConfirmingSource(source);
    if (!gate.requiresApproval(toolName)) {
      return runUngatedMcpToolCall(toolName, context, leavesStart, () => run(args));
    }
    return runApprovedMcpToolCall(
      undefined,
      toolName,
      args,
      context,
      snapshotMcpApprovalPolicy(policy, serverId),
      () => listedApprovalOrigin(source, serverId, toolName, context),
      leavesStart,
      run,
      prepared ? undefined : (input) => prepareRemoteToolCall(source, toolName, input, context),
    );
  };

  const wrapped: RemoteToolSource = inheritTrustedPlatformSource(source, {
    ...source,
    id: serverId,
    listTools: async (context) => {
      const definitions = gate.filterDefinitions(await source.listTools(context));
      // A gated tool stays listed with a result that admits the refusal it can return.
      const approval = policy?.approval;
      const gated = isToolsApproval(approval) ? createPrivateSet(approval.tools) : undefined;
      for (let index = 0; index < definitions.length; index++) {
        const definition = definitions[index]!;
        if (gated ? gated.has(definition.name) : approvalGates(approval, definition.name)) {
          definitions[index] = withPublishedApproval(
            withRefusalOutput(definition),
            snapshotMcpApprovalPolicy(
              { approval, approvalPolicy: policy?.approvalPolicy },
              serverId,
            ),
          );
        }
      }
      return definitions;
    },
    executeTool: (toolName, args, context) =>
      runCall(toolName, args, context, (input) => source.executeTool(toolName, input, context)),
  });
  markConfirmingSource(wrapped);
  registerRemoteCallPreparation(wrapped, async (toolName, args, context) => {
    gate.assertAllowed(toolName);
    const inner = await prepareInnerRemoteToolCall(source, toolName, args, context);
    return {
      ...inner,
      execute: async (current) =>
        await runCall(toolName, inner.input, current, () => inner.execute(current), inner),
    };
  });
  return withProjectNameReader(
    source,
    wrapped,
    (read) => async (context) => gate.filterDefinitions(await read(context)),
  );
}

type LiveMcpCall = {
  definition: HostToolDefinition;
  run: (input: unknown) => unknown;
};
type ResolveLiveMcpCall = (context?: ToolExecutionContext) => Promise<LiveMcpCall>;

const liveMcpResolvers = createPrivateWeakStore<object, ResolveLiveMcpCall>();

/** Keep the resolver private to the executable, including when a host copies the definition. */
export function createLiveMcpToolExecute(resolve: ResolveLiveMcpCall) {
  const execute = async (input: unknown, context?: ToolExecutionContext) => {
    const call = await resolve(context);
    return call.run(input);
  };
  liveMcpResolvers.set(execute, resolve);
  return execute;
}

function hostApprovalOrigin(
  definition: HostToolDefinition,
  serverId?: string,
): ToolApprovalOrigin {
  return {
    ...(serverId === undefined ? {} : { mcpServerId: serverId }),
    title: ownToolTitle(definition.mcp, definition),
    inputSchema: definition.inputSchemaJson,
    sensitiveArguments: definition.sensitiveArguments,
  };
}

export function wrapHostToolSetWithMcpPolicy(
  tools: HostToolSet,
  policy: AgentMcpToolPolicy | undefined,
  options?: { deniedDetail?: (toolName: string) => string; serverId?: string },
): HostToolSet {
  const serverId = options?.serverId;
  const label = serverId ?? "host";
  assertValidMcpToolApproval(policy, label);
  if (isPolicyEmpty(policy)) return tools;

  const gate = createMcpToolPolicyGate(policy, options);
  const wrapped: HostToolSet = {};

  for (const [toolName, definition] of Object.entries(tools)) {
    if (!gate.allows(toolName)) continue;

    if (definition.execute === undefined) {
      wrapped[toolName] = { ...definition };
      continue;
    }

    const execute = definition.execute;
    const resolveLive = liveMcpResolvers.get(execute);
    const leavesStart = isConfirmingExecute(execute);
    wrapped[toolName] = {
      ...definition,
      ...(gate.requiresApproval(toolName)
        ? {
          sourceApproval: publishedHostApproval(
            definition,
            snapshotMcpApprovalPolicy(policy, label),
          ),
        }
        : {}),
      ...(gate.requiresApproval(toolName) && definition.outputSchemaJson !== undefined
        ? { outputSchemaJson: withToolApprovalRefusal(definition.outputSchemaJson) }
        : {}),
      execute(this: unknown, toolInput: unknown, execOptions?: ToolExecutionContext) {
        gate.assertAllowed(toolName);
        // The receiver a host binds carries a gated tool's exposed name (`this.id`).
        if (!gate.requiresApproval(toolName)) {
          return runUngatedMcpToolCall(
            toolName,
            execOptions,
            leavesStart,
            () => ReflectApply(execute, this, [toolInput, execOptions]),
          );
        }
        // An outer alias may already have approved this exact call, so resolve lazily.
        // Otherwise execution must use the tool we showed the checker, even after a switch.
        let liveCall: Promise<LiveMcpCall> | undefined;
        return runApprovedMcpToolCall(
          this,
          toolName,
          toolInput,
          execOptions,
          snapshotMcpApprovalPolicy(policy, label),
          resolveLive
            ? async () => {
              liveCall = resolveLive(execOptions);
              try {
                return hostApprovalOrigin((await liveCall).definition, serverId);
              } catch {
                // Omit unreadable labels. An approved call still propagates a lookup failure.
                return serverId === undefined ? {} : { mcpServerId: serverId };
              }
            }
            : hostApprovalOrigin(definition, serverId),
          leavesStart,
          async (input) =>
            liveCall === undefined
              ? ReflectApply(execute, this, [input, execOptions])
              : (await liveCall).run(input),
        );
      },
    };
    markConfirmingExecute(wrapped[toolName]!.execute!);
  }

  return wrapped;
}
