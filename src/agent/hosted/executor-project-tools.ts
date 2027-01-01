import { readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { describeToolApproval } from "#veryfront/tool/approval.ts";
import type { BoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import {
  createToolConsoleTransport,
  PROJECT_TOOL_CONSOLE,
  recordToolConsole,
} from "./executor-tool-console.ts";
import { projectToolChannelAdmission } from "./project-tool-channel-admission.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import {
  createProjectToolApprovalReceiver,
  handleProjectToolApproval,
  hasProjectToolApprovalRequest,
  PROJECT_TOOL_APPROVAL_DECISION,
  PROJECT_TOOL_APPROVAL_REQUEST,
  warmProjectToolApprovalSchemas,
} from "./project-tool-approval.ts";
import {
  createProjectPersonActionReceiver,
  handleProjectPersonAction,
  hasProjectPersonActionRequest,
  type HostedPersonAction,
  markProjectPersonActionRequest,
  parseProjectPersonActionDeclarations,
  PROJECT_PERSON_ACTION_DECLARATIONS,
  PROJECT_PERSON_ACTION_REQUEST,
  PROJECT_PERSON_ACTION_RESULT,
  warmProjectPersonActionSchemas,
} from "./project-person-action.ts";
import { type ActsForPersonName, snapshotActsForPerson } from "#veryfront/tool/acts-for-person.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { copyPrivateSet, createPrivateSet } from "#veryfront/security/private-set.ts";
import { copyPrivateMap, createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  filterPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  slicePrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { captureExecutorProjectCallContext } from "#veryfront/agent/hosted/executor-project-context.ts";
import type { ExecutorChannel, ExecutorOperation } from "#veryfront/agent/executor/channel.ts";
import {
  type ExecutorBinding,
  getExecutorBindingSchema,
} from "#veryfront/agent/executor/protocol.ts";
import type { RemoteToolSource, Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { isToolVisibleTo } from "#veryfront/tool/executor.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { isSkillInfrastructureToolId } from "#veryfront/skill/types.ts";
import { isRuntimeLocalTool } from "#veryfront/agent/runtime/local-tool.ts";
import {
  createExecutorToolBroker,
  type ExecutorToolCapability,
} from "#veryfront/agent/hosted/executor-tool-bridge.ts";
import { createExecutorRemoteToolSources } from "#veryfront/agent/hosted/executor-tool-remote-facade.ts";
import {
  EXECUTOR_TOOL_LIMITS,
  executorToolBytes,
  executorToolDefinition,
  type ExecutorToolLimits,
  executorToolLimits,
  getExecutorToolCallSchema,
  getExecutorToolEmptySchema,
  getExecutorToolIdSchema,
  getExecutorToolListSchema,
  parseExecutorToolData,
} from "#veryfront/agent/hosted/executor-tool-schema.ts";

import { EXECUTOR_PROJECT_TOOL_SOURCE_ID } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
export { EXECUTOR_PROJECT_TOOL_SOURCE_ID } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
const TOOL_ALIASES_OPERATION = "project.tool-aliases";
const apply = Reflect.apply;
const freeze = Object.freeze;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const nativeSetHas = Set.prototype.has;

/** Captured before project code runs. */
const objectHasOwn = Object.hasOwn;

export interface ExecutorProjectToolSource extends RemoteToolSource {
  readonly aliases: readonly { readonly name: string; readonly shortName: string }[];
  /** Validated alias frame bytes reserved by each combined metadata boundary. */
  readonly aliasMetadataBytes: number;
}

export interface ExecutorProjectToolContext {
  agentId: string;
  /** Null binds globally owned source tools without a project identity. */
  projectId: string | null;
  userId?: string;
  projectSlug?: string;
  /** Canonical branch scope captured from the trusted execution grant. */
  branch?: string | null;
  execution: { kind: "canonical"; runId: string } | { kind: "ephemeral" };
}

const getContextSchema = defineSchema((v) =>
  v.object({
    agentId: getExecutorToolIdSchema(),
    projectId: getExecutorToolIdSchema().nullable(),
    userId: getExecutorToolIdSchema().optional(),
    projectSlug: getExecutorToolIdSchema().optional(),
    branch: getExecutorToolIdSchema().nullable().optional(),
    execution: v.discriminatedUnion("kind", [
      v.object({ kind: v.literal("canonical"), runId: getExecutorToolIdSchema() }).strict(),
      v.object({ kind: v.literal("ephemeral") }).strict(),
    ]),
  }).strict().refine(
    (context) =>
      context.projectId !== null ||
      (context.projectSlug === undefined && context.branch == null),
    "Projectless tool context cannot include project scope",
  )
);

function captureContext(input: ExecutorProjectToolContext) {
  const context = parseExecutorToolData(getContextSchema(), input);
  return freeze({
    agentId: context.agentId,
    ...(context.projectId === null ? {} : { projectId: context.projectId }),
    ...(context.userId === undefined ? {} : { userId: context.userId }),
    ...(context.projectSlug === undefined ? {} : { projectSlug: context.projectSlug }),
    ...(context.branch === undefined ? {} : { branch: context.branch }),
    runIdBindsToolAuthorization: context.execution.kind === "canonical",
    ...(context.execution.kind === "canonical" ? { runId: context.execution.runId } : {}),
  });
}

const getAliasesSchema = defineSchema((v) =>
  v.object({
    agentId: getExecutorToolIdSchema(),
    aliases: v.array(
      v.object({ name: getExecutorToolIdSchema(), shortName: getExecutorToolIdSchema() }).strict(),
    ).max(EXECUTOR_TOOL_LIMITS.maxToolsPerSource),
  }).strict()
);

/** A tool's own validated declaration, or undefined when it declares none or an invalid one. */
function readActsForPerson(
  registered: Tool,
  name: string,
): readonly ActsForPersonName[] | undefined {
  if (!objectHasOwn(registered, "actsForPerson")) return undefined;
  try {
    const declared = snapshotActsForPerson(registered.actsForPerson, name);
    return declared && declared.length > 0 ? declared : undefined;
  } catch {
    return undefined;
  }
}

/** Materialize project-tool protocol schemas before project code can run. */
export function warmExecutorProjectToolSchemas(): void {
  getContextSchema();
  getAliasesSchema();
  warmProjectToolApprovalSchemas();
  warmProjectPersonActionSchemas();
}

export interface ExecutorProjectToolOperationsOptions {
  scope: { binding: ExecutorBinding; signal: AbortSignal; assertActive(): void };
  context: ExecutorProjectToolContext;
  tools: ReadonlyMap<string, Tool>;
  /** Restore the exact project source policy while invoking project code. */
  runWithProjectRuntime?: <T>(fn: () => T) => T;
  allowedToolNames: ReadonlySet<string>;
  maxCalls: number;
  maxConcurrent: number;
  limits?: Partial<ExecutorToolLimits>;
}

export interface ExecutorProjectToolSourceOptions {
  channel: ExecutorChannel;
  signal: AbortSignal;
  context: ExecutorProjectToolContext;
  allowedToolNames: ReadonlySet<string>;
  assertActive(): void;
  limits?: Partial<ExecutorToolLimits>;
  /** Host-only: runs a person action a tool declared. Present only for a bound publication run. */
  personActions?: HostedPersonAction;
}

function captureNames(names: ReadonlySet<string>, limits: ExecutorToolLimits): Set<string> {
  const result = copyPrivateSet(names, limits.maxToolsPerSource);
  if (result.size > limits.maxToolsPerSource) {
    throw new TypeError("Project tool allowlist exceeds its limit");
  }
  for (const name of result) parseExecutorToolData(getExecutorToolIdSchema(), name);
  return result;
}

/** Own selected call fields only; unrelated host context is never enumerated. */
function callField<K extends keyof ToolExecutionContext>(
  context: ToolExecutionContext | undefined,
  key: K,
): ToolExecutionContext[K] {
  if (context === undefined) return undefined;
  const descriptor = getOwnPropertyDescriptor(context, key);
  if (!descriptor) return undefined;
  if (!hasOwn(descriptor, "value")) throw new TypeError("Invalid project tool call context");
  return descriptor.value;
}

/** A metadata operation the host may read once, on this invocation's own binding. */
function describeOnce(
  scope: {
    binding: ExecutorBinding;
    signal: AbortSignal;
    assertActive(): void;
  },
  unavailable: string,
  describe: () => BoundedJsonValue,
): ExecutorOperation {
  let described = false;
  return {
    mode: "unary",
    handle(value, context) {
      parseExecutorToolData(getExecutorToolEmptySchema(), value);
      scope.assertActive();
      scope.signal.throwIfAborted();
      context.signal.throwIfAborted();
      const { binding } = scope;
      if (
        described || context.deadline <= Date.now() ||
        binding.allocationId !== context.binding.allocationId ||
        binding.invocationId !== context.binding.invocationId ||
        binding.generation !== context.binding.generation
      ) {
        throw new TypeError(unavailable);
      }
      described = true;
      return describe();
    },
  };
}

/** The tool's `actsForPerson` declaration, recorded for the host when there is one. */
function recordActsForPerson(
  declarations: { name: string; capabilities: string[] }[],
  registered: Tool,
  name: string,
): { actsForPerson?: readonly ActsForPersonName[] } {
  const actsForPerson = readActsForPerson(registered, name);
  if (!actsForPerson) return {};
  pushPrivateArray(declarations, { name, capabilities: slicePrivateArray(actsForPerson) });
  return { actsForPerson };
}

/** Install only project-tool operations. Construction receives no private host capabilities. */
export function createExecutorProjectToolOperations(
  options: ExecutorProjectToolOperationsOptions,
): ReadonlyMap<string, ExecutorOperation> {
  // Project code executes in this dedicated process and may replace native
  // collection methods. Keep executor construction on the captured host
  // intrinsic; the callback below restores the project method only while the
  // authored tool is running.
  const projectSetHas = Set.prototype.has;
  if (projectSetHas !== nativeSetHas) Set.prototype.has = nativeSetHas;
  let projectSetHasTail = resolvePrivatePromise();
  let projectIntrinsicsUnavailable = false;
  function restoreProjectMembership(): void {
    projectIntrinsicsUnavailable = true;
    Set.prototype.has = nativeSetHas;
    if (getOwnPropertyDescriptor(Set.prototype, "has")?.value !== nativeSetHas) {
      throw new TypeError("Project tool runtime is unavailable");
    }
    projectIntrinsicsUnavailable = false;
  }
  const fixed = captureContext(options.context);
  const limits = executorToolLimits(options.limits);
  const approvalReceiver = createProjectToolApprovalReceiver(
    options.scope,
    limits.maxArgumentBytes,
  );
  const personActionReceiver = createProjectPersonActionReceiver(
    options.scope,
    limits.maxArgumentBytes,
  );
  const allowed = captureNames(options.allowedToolNames, limits);
  const tools = copyPrivateMap(options.tools, limits.maxTotalTools);
  if (tools.size > limits.maxTotalTools) {
    throw new TypeError("Project tool catalog exceeds its limit");
  }
  const catalog = createPrivateMap<string, {
    definition: ReturnType<typeof toolToProviderDefinition>;
    execute: Tool["execute"];
    actsForPerson?: readonly ActsForPersonName[];
  }>();
  const aliases: { name: string; shortName: string }[] = [];
  const declarations: { name: string; capabilities: string[] }[] = [];
  for (const [name, registered] of tools) {
    if (
      !allowed.has(name) || isSkillInfrastructureToolId(name) || isRuntimeLocalTool(registered) ||
      !isToolVisibleTo(registered, { agentId: fixed.agentId })
    ) continue;
    if (typeof registered.execute !== "function") throw new TypeError("Invalid project tool");
    const callback = registered.execute;
    const runWithProjectRuntime = options.runWithProjectRuntime;
    const execute: Tool["execute"] = async (args, context) => {
      if (projectIntrinsicsUnavailable) throw new TypeError("Project tool runtime is unavailable");
      const invoke = () => apply(callback, registered, [args, context]);
      if (projectSetHas === nativeSetHas) {
        return await (runWithProjectRuntime === undefined
          ? invoke()
          : runWithProjectRuntime(invoke));
      }
      // A mutable process-global intrinsic cannot safely be switched for
      // concurrent authored callbacks. Serialize the project-code scope while
      // preserving the broker's independent admission limits.
      const predecessor = projectSetHasTail;
      const release = createPrivateDeferred<void>();
      projectSetHasTail = chainPrivatePromise(
        predecessor,
        () => release.promise,
        () => release.promise,
      );
      await observePrivatePromise(predecessor);
      try {
        if (projectIntrinsicsUnavailable) {
          throw new TypeError("Project tool runtime is unavailable");
        }
        readSignal(context)?.throwIfAborted();
        // Establish policy using native membership before restoring project
        // hooks for the authored callback itself.
        const invokeProject = () => {
          Set.prototype.has = projectSetHas;
          return invoke();
        };
        try {
          return await (runWithProjectRuntime === undefined
            ? invokeProject()
            : runWithProjectRuntime(invokeProject));
        } finally {
          restoreProjectMembership();
        }
      } finally {
        release.resolve();
      }
    };
    // The project runs the tool's own approval; the definition publishes it so the host knows the tool is gated.
    const ownApproval = objectHasOwn(registered, "approval") ? registered.approval : undefined;
    const definition = executorToolDefinition({
      ...toolToProviderDefinition(registered),
      name,
      ...(ownApproval ? { approval: describeToolApproval(ownApproval) } : {}),
    }, limits);
    catalog.set(name, {
      definition,
      execute,
      ...recordActsForPerson(declarations, registered, name),
    });
    if (registered.ownerAgentId === fixed.agentId && registered.shortName !== undefined) {
      pushPrivateArray(aliases, {
        name,
        shortName: parseExecutorToolData(getExecutorToolIdSchema(), registered.shortName),
      });
    }
  }
  const source: RemoteToolSource = {
    id: EXECUTOR_PROJECT_TOOL_SOURCE_ID,
    listTools: () =>
      chainPrivatePromise(
        resolvePrivatePromise(),
        () =>
          mapPrivateArray([...catalog.values()], ({ definition }) =>
            executorToolDefinition(definition, limits)),
      ),
    async executeTool(name, args, context) {
      const selected = catalog.get(name);
      if (!selected || !context?.toolCallId) {
        throw new TypeError("Project tool call is not allowed");
      }
      const approval = hasProjectToolApprovalRequest(context)
        ? approvalReceiver.forCall(name, context)
        : undefined;
      // Only a call the host opened person actions for, and only for a tool that declared them.
      const person = hasProjectPersonActionRequest(context)
        ? personActionReceiver.forCall(name, context, selected.actsForPerson)
        : undefined;
      try {
        return await selected.execute(args, {
          ...fixed,
          ...captureExecutorProjectCallContext(context),
          toolCallId: context.toolCallId,
          ...(context.progressToken === undefined ? {} : { progressToken: context.progressToken }),
          ...(approval ? { requestToolApproval: approval.gate } : {}),
          ...(person ? { asPerson: person.client } : {}),
          ...signalFields(readSignal(context)),
          publishDataEvent: context.publishDataEvent,
        });
      } finally {
        approval?.close();
        person?.close();
      }
    },
  };
  const sources = createPrivateMap<string, ExecutorToolCapability>();
  sources.set(source.id, {
    source,
    allowedToolNames: createPrivateSet(catalog.keys()),
    context: fixed,
    projectContext: "skill",
    toolApproval: true,
    personActions: true,
  });
  const transport = createToolConsoleTransport();
  const operations = copyPrivateMap(createExecutorToolBroker({
    runWithConsole: transport.run,
    scope: options.scope,
    sources,
    maxCalls: options.maxCalls,
    maxConcurrent: options.maxConcurrent,
    limits,
  }));
  const binding = parseExecutorToolData(getExecutorBindingSchema(), options.scope.binding);
  const signal = options.scope.signal;
  const assertScope = options.scope.assertActive;
  const assertActive = () => apply(assertScope, options.scope, []);
  const scope = { binding, signal, assertActive };
  operations.set(
    TOOL_ALIASES_OPERATION,
    describeOnce(
      scope,
      "Project tool metadata is unavailable",
      () => parseExecutorToolData(getAliasesSchema(), { agentId: fixed.agentId, aliases }),
    ),
  );
  // A separate operation, so a host or executor one version apart never sees an unknown field.
  operations.set(
    PROJECT_PERSON_ACTION_DECLARATIONS,
    describeOnce(
      scope,
      "Project person action declarations are unavailable",
      () => parseProjectPersonActionDeclarations({ tools: declarations }),
    ),
  );
  operations.set(
    PROJECT_TOOL_CONSOLE,
    describeOnce(scope, "Console unavailable", transport.enable),
  );
  operations.set(PROJECT_TOOL_APPROVAL_DECISION, approvalReceiver.operation);
  operations.set(PROJECT_TOOL_APPROVAL_REQUEST, approvalReceiver.requestOperation);
  operations.set(PROJECT_PERSON_ACTION_REQUEST, personActionReceiver.requestOperation);
  operations.set(PROJECT_PERSON_ACTION_RESULT, personActionReceiver.resultOperation);
  return operations;
}

/** What each project tool declared in `actsForPerson`, keyed by tool, as the executor reports it. */
async function readDeclarations(
  channel: ExecutorChannel,
  catalog: ReadonlyMap<string, unknown>,
  signal: AbortSignal,
): Promise<Map<string, Set<string>>> {
  let reported: unknown;
  try {
    reported = await channel.request(PROJECT_PERSON_ACTION_DECLARATIONS, {}, { signal });
  } catch {
    // An executor without person actions has no such operation: its tools get no asPerson.
    signal.throwIfAborted();
    reported = { tools: [] };
  }
  const declared = createPrivateMap<string, Set<string>>();
  const declarations = parseProjectPersonActionDeclarations(reported).tools;
  for (let index = 0; index < declarations.length; index++) {
    const entry = declarations[index]!;
    if (declared.has(entry.name) || !catalog.has(entry.name)) {
      throw new TypeError("Invalid project person action declarations");
    }
    declared.set(entry.name, createPrivateSet(entry.capabilities));
  }
  return declared;
}

/** Trusted peer adapter. Peer metadata never enlarges the invocation's tool grant. */
export async function createExecutorProjectToolSource(
  options: ExecutorProjectToolSourceOptions,
): Promise<ExecutorProjectToolSource> {
  const fixed = captureContext(options.context);
  const limits = executorToolLimits(options.limits);
  const allowed = captureNames(options.allowedToolNames, limits);
  const { channel, signal, assertActive } = options;
  const personActions = options.personActions;
  const admission = projectToolChannelAdmission(channel);
  const check = () => {
    assertActive();
    signal.throwIfAborted();
    channel.signal.throwIfAborted();
  };
  const projectContext = (context?: ToolExecutionContext): ToolExecutionContext => {
    check();
    for (
      const key of [
        "agentId",
        "runId",
        "projectId",
        "runIdBindsToolAuthorization",
        "userId",
        "projectSlug",
        "branch",
      ] as const
    ) {
      const requested = callField(context, key);
      if (requested !== undefined && requested !== fixed[key]) {
        throw new TypeError("Project tool call identity mismatch");
      }
    }
    const toolCallId = callField(context, "toolCallId");
    const progressToken = callField(context, "progressToken");
    const correlation = parseExecutorToolData(getExecutorToolListSchema(), {
      sourceId: EXECUTOR_PROJECT_TOOL_SOURCE_ID,
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(progressToken === undefined ? {} : { progressToken }),
    });
    const callerSignal = readSignal({
      signal: callField(context, "signal"),
      abortSignal: callField(context, "abortSignal"),
    } as { signal?: AbortSignal });
    callerSignal?.throwIfAborted();
    const publish = callField(context, "publishDataEvent");
    return {
      ...captureExecutorProjectCallContext(context),
      toolCallId: correlation.toolCallId,
      progressToken: correlation.progressToken,
      ...signalFields(callerSignal),
      ...(publish === undefined ? {} : {
        publishDataEvent: async (event) => {
          check();
          await apply(publish, context, [event]);
          check();
        },
      }),
    };
  };
  check();
  const metadata = parseExecutorToolData(
    getAliasesSchema(),
    await channel.request(TOOL_ALIASES_OPERATION, {}, { signal }),
  );
  check();
  const aliasMetadataBytes = executorToolBytes(metadata);
  const remainingMetadataBytes = limits.maxMetadataBytes - aliasMetadataBytes;
  if (
    metadata.agentId !== fixed.agentId || metadata.aliases.length > limits.maxToolsPerSource ||
    remainingMetadataBytes < 1
  ) {
    throw new TypeError("Project tool metadata owner mismatch");
  }
  const { projectId, runId } = fixed;
  let consoleEnabled = false;
  if (projectId && runId) {
    try {
      consoleEnabled = await channel.request(PROJECT_TOOL_CONSOLE, {}, { signal }) === true;
    } catch {
      // Executors without this operation send only progress and terminal frames.
      check();
    }
  }
  const sources = await createExecutorRemoteToolSources({
    onConsole: (name, frame) => {
      check();
      if (consoleEnabled && projectId && runId) recordToolConsole(projectId, runId, name, frame);
    },
    channel,
    signal,
    limits: { ...limits, maxMetadataBytes: remainingMetadataBytes },
    projectContextSources: createPrivateSet([EXECUTOR_PROJECT_TOOL_SOURCE_ID]),
  });
  check();
  if (sources.length !== 1 || sources[0]?.id !== EXECUTOR_PROJECT_TOOL_SOURCE_ID) {
    throw new TypeError("Invalid project tool source");
  }
  const remote = sources[0];
  const definitions = await remote.listTools();
  check();
  const catalog = createPrivateMap<string, (typeof definitions)[number]>();
  for (let index = 0; index < definitions.length; index++) {
    const definition = definitions[index]!;
    if (allowed.has(definition.name)) catalog.set(definition.name, definition);
  }
  const aliases = createPrivateMap<string, string>();
  for (let index = 0; index < metadata.aliases.length; index++) {
    const entry = metadata.aliases[index]!;
    if (
      !somePrivateArray(definitions, (definition) => definition.name === entry.name) ||
      aliases.has(entry.shortName)
    ) {
      throw new TypeError("Invalid project tool aliases");
    }
    aliases.set(entry.shortName, entry.name);
  }
  // What each tool declared, recorded before any call. The API checks the release's own record.
  // Read only by a host that can act for the person, on a channel with room for the handshake.
  const declared = options.personActions && admission.supportsPersonActions
    ? await readDeclarations(channel, catalog, signal)
    : createPrivateMap<string, Set<string>>();
  check();
  return freeze({
    id: EXECUTOR_PROJECT_TOOL_SOURCE_ID,
    aliasMetadataBytes,
    aliases: freeze(
      mapPrivateArray(
        filterPrivateArray([...aliases], (entry) => catalog.has(entry[1])),
        (entry) => freeze({ name: entry[1], shortName: entry[0] }),
      ),
    ),
    async listTools(context?: ToolExecutionContext) {
      projectContext(context);
      return mapPrivateArray(
        [...catalog.values()],
        (definition) => executorToolDefinition(definition, limits),
      );
    },
    async executeTool(name: string, args: Record<string, unknown>, context?: ToolExecutionContext) {
      const call = projectContext(context);
      if (!call.toolCallId || !catalog.has(name)) {
        throw new TypeError("Project tool call is not allowed");
      }
      // Validate locally before writing even one frame to the project connection.
      parseExecutorToolData(getExecutorToolCallSchema(), {
        sourceId: EXECUTOR_PROJECT_TOOL_SOURCE_ID,
        toolName: name,
        args,
        toolCallId: call.toolCallId,
        ...(call.progressToken === undefined ? {} : { progressToken: call.progressToken }),
      });
      const gate = callField(context, "requestToolApproval");
      if (gate && !admission.supportsApproval) {
        throw new TypeError("Project channel cannot carry approval control");
      }
      const toolDeclared = declared.get(name);
      const act = personActions && toolDeclared ? personActions : undefined;
      const sentChanges = createPrivateSet<string>();
      const callerSignal = readSignal(call);
      const callSignal = joinPrivateAbortSignals(
        signal,
        callerSignal ? joinPrivateAbortSignals(callerSignal, channel.signal) : channel.signal,
      );
      const release = await admission.acquire(callSignal);
      try {
        check();
        callSignal.throwIfAborted();
        const publisher = call.publishDataEvent;
        const remoteContext: ToolExecutionContext = {
          ...call,
          ...signalFields(callSignal),
          ...(gate ? { requestToolApproval: gate } : {}),
          publishDataEvent: async (event) => {
            check();
            if (
              await handleProjectPersonAction(event, {
                channel,
                toolName: name,
                toolCallId: call.toolCallId,
                declared: toolDeclared,
                act,
                sentChanges,
                signal: callSignal,
              })
            ) return;
            if (
              await handleProjectToolApproval(event, {
                channel,
                toolName: name,
                toolCallId: call.toolCallId,
                gate,
                ...(publisher ? { publishDataEvent: publisher } : {}),
                signal: callSignal,
                maxArgumentBytes: limits.maxArgumentBytes,
              })
            ) return;
            await publisher?.(event);
            check();
          },
        };
        if (act) markProjectPersonActionRequest(remoteContext);
        const result = await remote.executeTool(name, args, remoteContext);
        check();
        return result;
      } finally {
        release();
      }
    },
  });
}
