import { conversationMessages, hasConversationInput } from "./ag-ui/request-shared.ts";
import { inheritDirectToolIdentity } from "#veryfront/tool/direct-identity.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import type { RuntimeResolvedAgentConfig } from "./runtime-agent-config.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { getAgentRequestCalls, registerAgentRequestCalls } from "./request-calls.ts";
import {
  type NormalizedProjectKnowledgeScopeSelector,
  normalizeProjectKnowledgeScopeSelector,
} from "#veryfront/knowledge/index.ts";
import { getModelOverrideError, registerOmittedModelConfig } from "./runtime/execution-config.ts";
import { recordAgentSharingSnapshot } from "./sharing-snapshot.ts";
import { lockAgentSharing, readOwnAgentVisibility } from "./agent-visibility.ts";
import type {
  Agent,
  AgentConfig,
  AgentGenerateInput,
  AgentMiddleware,
  AgentOutputSchema,
  AgentResponse,
  AgentStreamInput,
  AgentStreamResult,
  AgentSystem,
  InferAgentOutputSchema,
  Message,
  ResolvedAgentConfig,
} from "./types.ts";
import {
  AgentRuntime,
  type AgentRuntimeInternalOptions,
  generateWithAgentRuntimeDispatch,
  streamWithAgentRuntimeDispatch,
} from "./runtime/index.ts";
import { normalizeInput } from "#veryfront/agent/runtime/input-utils.ts";
import { isRuntimeLocalTool, markRuntimeLocalTool } from "./runtime/local-tool.ts";
import {
  detectPlatform,
  validatePlatformCompatibility,
} from "#veryfront/platform/core-platform.ts";
import { registerTool } from "#veryfront/mcp";
import { assertLocalToolId, toolRegistry, toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import {
  resolveSkillToolDisposition,
  resolveTrustedSkillLoaderToolName,
  type SkillToolDisposition,
} from "./skill-tool-disposition.ts";
import type { Skill } from "#veryfront/skill/types.ts";
import type { ResolvedSkillSelectorSnapshot } from "#veryfront/skill/selector.ts";
import {
  createExecuteSkillScriptTool,
  createLoadSkillReferenceTool,
  createLoadSkillTool,
} from "#veryfront/skill/tools.ts";
import { agentRegistry } from "./composition/index.ts";
import { agentLogger } from "#veryfront/utils";
import { createError, INVALID_ARGUMENT, toError } from "#veryfront/errors";
import { COMMON_BLOCKED_PATTERNS, securityMiddleware } from "./middleware/security/validator.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  resolveConfiguredAgentModel,
  resolveModelProviderOptionKey,
  resolveRuntimeModel,
} from "./runtime/model-resolution.ts";
import {
  createProviderAwareAgentSystemResolver,
  type ResolveAgentSystemFromResolvedBaseOptions,
  setEffectiveAgentSystem,
} from "./runtime/effective-agent-system.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getMessageSchema } from "./schemas/agent.schema.ts";
import {
  isRequestBodyTooLargeError,
  readBodyWithLimit,
} from "#veryfront/security/input-validation/limits.ts";
import { DEFAULT_MAX_BODY_SIZE_BYTES } from "#veryfront/utils/constants/index.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import {
  buildAgentDelegateTools,
  CANONICAL_INVOKE_AGENT_TOOL_ID,
  createInvokeAgentTool,
  INVOKE_AGENT_TOOL_ID,
} from "./runtime/agent-delegation.ts";
import { normalizeAgentDelegateIds } from "./runtime/agent-delegation-names.ts";
import { readEvalEnvironmentContext } from "./runtime/eval-environment-context-scope.ts";
import { normalizeEagerLoadingConfig } from "./eager-loading-config.ts";
import { filtersStreamedPII, parseAgentSecurityConfig } from "./agent-security-config.ts";
import { isStreamingTurn } from "./middleware/turn-validation.ts";
import {
  assertActsForPersonWithinAgent,
  listActsForPeopleCapabilities,
  snapshotActsForPeople,
} from "#veryfront/tool/acts-for-person.ts";
import {
  buildAgentCallContext,
  type BuildAgentCallContextInput,
  buildAgentCallContextPreservingRuntimeMarker,
} from "./runtime/call-context.ts";
import type { RuntimeSkillDefinition } from "./runtime/skill-metadata.ts";
import {
  createAgentKnowledgeTool,
  isAgentKnowledgeTool,
  isKnowledgeEnabled,
} from "#veryfront/agent/runtime/knowledge-tools.ts";
import { inheritTerminalRunControl } from "./runtime/terminal-run-control.ts";

const IntrinsicReflectApply = Reflect.apply;
const IntrinsicStringTrim = String.prototype.trim;
const IntrinsicArrayFilter = Array.prototype.filter;
const IntrinsicObjectEntries = Object.entries;
const IntrinsicObjectKeys = Object.keys;
const IntrinsicObjectSetPrototypeOf = Object.setPrototypeOf;

const STREAMING_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "x-vercel-ai-ui-message-stream": "v1",
};

const getAgentRespondRequestSchema = defineSchema((v) =>
  v.object({
    messages: v.array(getMessageSchema()).refine(
      hasConversationInput,
      { message: "Invalid request message role" },
    ).transform((messages) => conversationMessages(messages)).optional().default([]),
    model: v.string().optional(),
    maxOutputTokens: v.number().int().positive().optional(),
  })
);

async function parseAgentRespondRequest(request: Request) {
  let data: unknown;
  try {
    data = JSON.parse(await readBodyWithLimit(request, DEFAULT_MAX_BODY_SIZE_BYTES));
  } catch (error) {
    const tooLarge = isRequestBodyTooLargeError(error);
    return Response.json(
      { error: tooLarge ? "Request body too large" : "Malformed JSON request body" },
      { status: tooLarge ? 413 : 400 },
    );
  }

  const parsed = getAgentRespondRequestSchema().safeParse(data);
  if (parsed.success) return parsed.data;

  return Response.json(
    { error: "Invalid agent request" },
    { status: 400 },
  );
}

const SKILL_TOOL_REGISTRATIONS = [
  { id: "load_skill", create: createLoadSkillTool },
  { id: "load_skill_reference", create: createLoadSkillReferenceTool },
  { id: "execute_skill_script", create: createExecuteSkillScriptTool },
] as const;

/**
 * Projects a registered skill onto the runtime skill shape the shared skills
 * renderer consumes. Instructions stay empty: the call context advertises
 * skills, and `veryfront__load_skill` delivers their bodies.
 */
function toRuntimeSkillDefinition(skill: Skill): RuntimeSkillDefinition {
  return {
    id: skill.id,
    name: skill.metadata.name,
    ...(skill.metadata.displayName ? { displayName: skill.metadata.displayName } : {}),
    description: skill.metadata.description,
    instructions: "",
    allowedTools: skill.metadata.allowedTools ?? [],
  };
}

function withAllowedSkillIdsContext(
  context: Record<string, unknown> | undefined,
  allowedSkillIds: readonly string[],
  shouldAttachAllowedSkillIds: boolean,
): Record<string, unknown> | undefined {
  if (!shouldAttachAllowedSkillIds) {
    return context;
  }
  return inheritTerminalRunControl(context, { ...context, allowedSkillIds: [...allowedSkillIds] });
}

function createAgentStreamResult(stream: ReadableStream<Uint8Array>): AgentStreamResult {
  return {
    toDataStreamResponse(options): Response {
      return new Response(stream, {
        status: options?.status ?? 200,
        statusText: options?.statusText,
        headers: { ...STREAMING_HEADERS, ...options?.headers },
      });
    },
  };
}

/** Keep explicit project-tool denials authoritative over provider-native bindings. */
function resolveProviderToolsConfiguration(
  config: Pick<AgentConfig, "providerTools" | "tools">,
): string[] | undefined {
  const providerTools = config.providerTools;
  const toolSelection = config.tools;
  if (
    providerTools === undefined || toolSelection === undefined ||
    toolSelection === true || toolSelection === false
  ) {
    return providerTools;
  }

  return IntrinsicReflectApply(IntrinsicArrayFilter, providerTools, [
    (toolName: string) => toolSelection[toolName] !== false,
  ]) as string[];
}

/** Everything the public surface closes over, named so the closure is visible. */
interface AgentInstanceDeps {
  id: string;
  publicConfig: ResolvedAgentConfig;
  toolsConfig: AgentConfig["tools"];
  runtime: AgentRuntime;
  /** Builds a runtime with its own memory; absent when the agent keeps no memory. */
  createRequestRuntime?: () => AgentRuntime;
  resolveSkillSnapshot: () => Pick<ResolvedSkillSelectorSnapshot<Skill>, "allowedSkillIds">;
  shouldAttachAllowedSkillIds: boolean;
}

/**
 * Build the public agent surface over a constructed runtime.
 *
 * Separated from `agent()` so the three request paths can be read without the
 * construction that precedes them. Each resolves the skill snapshot per call
 * rather than capturing it, so registry changes during a long-lived process are
 * picked up on the next invocation instead of being frozen at creation.
 */
function createAgentInstance(deps: AgentInstanceDeps): Agent {
  const { id, publicConfig, toolsConfig, runtime, shouldAttachAllowedSkillIds } = deps;
  const resolveSkillSnapshot = deps.resolveSkillSnapshot;
  const requestRuntime = () => deps.createRequestRuntime?.() ?? runtime;
  const generateOn = (target: AgentRuntime) =>
    ((input: AgentGenerateInput): Promise<AgentResponse> =>
      withSpan(
        "agent.factory.generate",
        () => {
          const skillSnapshot = resolveSkillSnapshot();
          return generateWithAgentRuntimeDispatch(
            target,
            input.input,
            withAllowedSkillIdsContext(
              input.context,
              skillSnapshot.allowedSkillIds,
              shouldAttachAllowedSkillIds,
            ),
            input.model,
            input.maxOutputTokens,
            readSignal(input),
            {
              toolReplacements: input.tools,
              retainSkillLoaderTools: input.retainSkillLoaderTools,
              outputSchema: input.outputSchema,
            },
          );
        },
        { "agent.id": id },
      )) as Agent["generate"];

  const streamOn =
    (target: AgentRuntime) => (input: AgentStreamInput): Promise<AgentStreamResult> =>
      withSpan(
        "agent.factory.stream",
        async () => {
          const inputMessages: Message[] = input.input
            ? normalizeInput(input.input)
            : (input.messages ?? []);

          const skillSnapshot = resolveSkillSnapshot();
          const stream = await streamWithAgentRuntimeDispatch(
            target,
            inputMessages,
            withAllowedSkillIdsContext(
              input.context,
              skillSnapshot.allowedSkillIds,
              shouldAttachAllowedSkillIds,
            ),
            {
              onToolCall: input.onToolCall,
              onChunk: input.onChunk,
              onFinish: input.onFinish,
            },
            input.model,
            input.maxOutputTokens,
            readSignal(input),
            { outputSchema: input.outputSchema },
          );

          return createAgentStreamResult(stream);
        },
        { "agent.id": id, "agent.input_type": input.input ? "string" : "messages" },
      );

  const instance: Agent = {
    id,
    config: lockAgentSharing({ ...publicConfig, tools: toolsConfig }, publicConfig),

    generate: generateOn(runtime),

    stream: streamOn(runtime),

    respond(request, options): Promise<Response> {
      return withSpan(
        "agent.factory.respond",
        async () => {
          const body = await parseAgentRespondRequest(request);
          if (body instanceof Response) return body;

          const error = getModelOverrideError(publicConfig, body.model);
          if (error) return Response.json({ error }, { status: 403 });

          const messages = body.messages;
          const skillSnapshot = resolveSkillSnapshot();
          // The request carries its whole conversation, so it runs on its own
          // memory: concurrent requests never see each other's messages.
          const stream = await streamWithAgentRuntimeDispatch(
            requestRuntime(),
            messages,
            withAllowedSkillIdsContext(
              options?.context,
              skillSnapshot.allowedSkillIds,
              shouldAttachAllowedSkillIds,
            ),
            undefined,
            body.model,
            body.maxOutputTokens,
          );

          return new Response(stream, { headers: STREAMING_HEADERS });
        },
        { "agent.id": id },
      );
    },

    getMemory() {
      return runtime.getMemory();
    },

    getMemoryStats() {
      return runtime.getMemoryStats();
    },

    clearMemory() {
      return runtime.clearMemory();
    },
  };
  registerAgentRequestCalls(instance, {
    hasMemory: deps.createRequestRuntime !== undefined,
    generate: (input) => generateOn(requestRuntime())(input),
    stream: (input) => streamOn(requestRuntime())(input),
  });
  return instance;
}

/**
 * @internal Streams one request that supplies its whole conversation.
 *
 * The turn runs on memory no other call can see, so overlapping requests to
 * one agent never read each other's messages. Direct `stream()` calls keep the
 * agent's shared memory. Agents not built by the factory are cleared first.
 */
export async function streamAgentRequest(
  agent: Agent,
  input: AgentStreamInput,
): Promise<AgentStreamResult> {
  const calls = getAgentRequestCalls(agent);
  if (calls) return await calls.stream(input);
  await agent.clearMemory();
  return await agent.stream(input);
}

/** @internal `generate()` counterpart of {@link streamAgentRequest}. */
export async function generateAgentRequest(
  agent: Agent,
  input: AgentGenerateInput,
): Promise<AgentResponse> {
  const calls = getAgentRequestCalls(agent);
  if (calls) return await calls.generate(input);
  await agent.clearMemory();
  return await agent.generate(input);
}

/**
 * Merge skill tooling and delegate tooling into the authored tool selection.
 *
 * Skill tools are framework infrastructure shared by every skill-enabled agent,
 * so they are registered once in the shared registry and then added to this
 * agent's selection. Project skills stay project-scoped and owner-aware, which
 * is why the allowed ids are resolved per call rather than captured here.
 *
 * `tools: true` is left as-is: it authorizes the whole catalog, so there is
 * nothing to merge into. That is also why it cannot be combined with delegates,
 * whose capabilities have to stay individually declared.
 */
function resolveToolsConfiguration(input: {
  config: AgentConfig;
  id: string;
  delegates: string[] | undefined;
  skillTools: SkillToolDisposition;
  resolveSkillSnapshot: () => Pick<
    ResolvedSkillSelectorSnapshot<Skill>,
    "allowedSkillIds" | "definitions"
  >;
}): AgentConfig["tools"] {
  const { config, id, delegates, skillTools, resolveSkillSnapshot } = input;
  let merged = config.tools;

  ensureBuiltinSchemaValidator();
  if (config.tools === false) return false;

  for (let index = 0; index < SKILL_TOOL_REGISTRATIONS.length; index++) {
    const registration = SKILL_TOOL_REGISTRATIONS[index]!;
    const canonicalId = `veryfront__${registration.id}` as const;
    if (!toolRegistry.has(canonicalId)) {
      toolRegistryInternal.registerPlatformShared(
        canonicalId,
        markRuntimeLocalTool(markTrustedHostToolProvenance({
          ...registration.create(),
          id: canonicalId,
        })),
      );
    }
  }

  if (config.tools !== true) {
    const configuredTools = { ...(config.tools ?? {}) };
    if (delegates !== undefined) {
      delete configuredTools[INVOKE_AGENT_TOOL_ID];
      delete configuredTools[CANONICAL_INVOKE_AGENT_TOOL_ID];
    } else {
      const legacyTool = configuredTools[INVOKE_AGENT_TOOL_ID];
      const canonicalTool = configuredTools[CANONICAL_INVOKE_AGENT_TOOL_ID];
      if (legacyTool === true) delete configuredTools[INVOKE_AGENT_TOOL_ID];
      if (canonicalTool === true) delete configuredTools[CANONICAL_INVOKE_AGENT_TOOL_ID];
      if (
        (legacyTool === true || canonicalTool === true) &&
        legacyTool !== false && canonicalTool !== false &&
        (canonicalTool === undefined || canonicalTool === true)
      ) {
        configuredTools[CANONICAL_INVOKE_AGENT_TOOL_ID] = createInvokeAgentTool({ selfId: id });
      }
    }
    for (let index = 0; index < SKILL_TOOL_REGISTRATIONS.length; index++) {
      const registration = SKILL_TOOL_REGISTRATIONS[index]!;
      const canonicalId = `veryfront__${registration.id}` as const;
      if (skillTools === "disable" || skillTools === "omit") {
        if (configuredTools[registration.id] !== false) {
          delete configuredTools[registration.id];
        }
        if (configuredTools[canonicalId] !== false) {
          delete configuredTools[canonicalId];
        }
        continue;
      }

      const configuredTool = configuredTools[registration.id];
      const configuredCanonicalTool = configuredTools[canonicalId];
      const hasTrustedCanonicalTool = hasTrustedHostToolProvenance(configuredCanonicalTool);
      if (
        configuredTool === false && configuredCanonicalTool !== true &&
        !hasTrustedCanonicalTool
      ) {
        if (configuredCanonicalTool !== false) delete configuredTools[canonicalId];
        continue;
      }

      if (configuredTool === true) delete configuredTools[registration.id];
      const platformTool = markRuntimeLocalTool(markTrustedHostToolProvenance({
        ...registration.create({
          resolveAllowedSkillIds: () => resolveSkillSnapshot().allowedSkillIds,
        }),
        id: canonicalId,
      }));
      if (
        configuredCanonicalTool !== false &&
        !hasTrustedCanonicalTool
      ) {
        configuredTools[canonicalId] = platformTool;
      }
    }
    const hasConfiguredTools = IntrinsicObjectKeys(configuredTools).length > 0;
    merged = hasConfiguredTools || config.tools !== undefined ? configuredTools : undefined;
  }

  if (delegates !== undefined) {
    if (merged === true) {
      throw INVALID_ARGUMENT.create({
        detail: `Agent "${id}" cannot combine delegates with tools: true. ` +
          "Declare the required tools by name so delegate capabilities remain explicit.",
      });
    }
    if (delegates.length > 0) {
      const delegateTools = buildAgentDelegateTools({ delegates, selfId: id });
      for (const toolName of IntrinsicObjectKeys(delegateTools)) {
        if (merged && merged[toolName] === false) {
          delete delegateTools[toolName];
        }
      }
      merged = {
        ...(merged ?? {}),
        ...delegateTools,
      };
    }
  }

  return merged;
}

/**
 * Build the system prompt lazily, per invocation.
 *
 * Assembled at call time rather than construction time so registry-backed
 * skills pick up HMR changes and host-supplied project and environment facts
 * stay current across a long-lived process.
 */
function createAugmentedSystem(input: {
  agentId: string;
  config: AgentConfig;
  skillLoaderToolName: BuildAgentCallContextInput["skillLoaderToolName"];
  resolveSkillSnapshot: () => Pick<ResolvedSkillSelectorSnapshot<Skill>, "definitions">;
}): () => Promise<AgentSystem> {
  const { config, skillLoaderToolName, resolveSkillSnapshot } = input;
  const originalSystem = config.system;

  const augmentSystem = (
    resolvedBase: AgentSystem,
    providerOptionKey: string | undefined,
    options?: ResolveAgentSystemFromResolvedBaseOptions,
  ): AgentSystem => {
    // Owner-aware: omitted selectors advertise every skill visible to this
    // agent (unowned project skills plus its own). Explicit lists, including
    // an empty list, retain their authored catalog selection.
    const snapshot = resolveSkillSnapshot();
    const basePrompt = resolvedBase ?? "You are a helpful assistant.";
    const preassembledSkillContext = (config as AgentConfig & {
      __vfPreassembledSkillContext?: boolean;
    }).__vfPreassembledSkillContext === true;
    const anthropicProviderAlias = providerOptionKey ??
      resolveModelProviderOptionKey(resolveRuntimeModel(config.model));
    // A local eval case can send what Studio sends in place of the configured facts.
    const environmentContext = readEvalEnvironmentContext(input.agentId) ??
      config.environmentContext;

    const contextInput = {
      // A denied or absent loader suppresses the catalog: advertising skills
      // the agent cannot load would only steer the model into blocked calls.
      ...(preassembledSkillContext || !skillLoaderToolName
        ? {}
        : { skills: snapshot.definitions.map(toRuntimeSkillDefinition), skillLoaderToolName }),
      ...(config.projectContext ? { projectContext: config.projectContext } : {}),
      ...(environmentContext ? { environmentContext } : {}),
    };

    const buildCallContext = options?.preserveRuntimeContextMarker
      ? buildAgentCallContextPreservingRuntimeMarker
      : buildAgentCallContext;
    return buildCallContext({
      instructions: basePrompt,
      ...(anthropicProviderAlias ? { anthropicProviderAlias } : {}),
      ...contextInput,
    });
  };

  return createProviderAwareAgentSystemResolver(
    async (providerOptionKey) =>
      augmentSystem(
        typeof originalSystem === "function" ? await originalSystem() : originalSystem,
        providerOptionKey,
      ),
    (resolvedBase, providerOptionKey, options) =>
      Promise.resolve(augmentSystem(resolvedBase, providerOptionKey, options)),
  );
}

/**
 * Agent helper.
 *
 * `TOutput` is inferred from `config.outputSchema`, so `response.data` (also available as `response.object`) is
 * typed without an annotation. Agents without one keep no `object`.
 */
export function agent<TOutputSchema extends AgentOutputSchema>(
  config: AgentConfig<InferAgentOutputSchema<TOutputSchema>> & { outputSchema: TOutputSchema },
): Agent<InferAgentOutputSchema<TOutputSchema>>;
export function agent<TOutput = never>(config: AgentConfig<TOutput>): Agent<TOutput>;
export function agent<TOutput = never>(config: AgentConfig<TOutput>): Agent<TOutput> {
  return createAgent(config, { register: true });
}

/**
 * Build an agent runtime without adding it to the project registry.
 *
 * Framework facades use this when they need the agent runtime pipeline for a
 * single call, but must not expose a reusable agent in registry-backed
 * listings.
 */
export function createEphemeralAgent<TOutputSchema extends AgentOutputSchema>(
  config: AgentConfig<InferAgentOutputSchema<TOutputSchema>> & { outputSchema: TOutputSchema },
): Agent<InferAgentOutputSchema<TOutputSchema>>;
export function createEphemeralAgent<TOutput = never>(
  config: AgentConfig<TOutput>,
): Agent<TOutput>;
export function createEphemeralAgent<TOutput = never>(
  config: AgentConfig<TOutput>,
): Agent<TOutput> {
  return createAgent(config, { register: false });
}

/** @internal Creates an unregistered agent with framework-private runtime options. */
export function createEphemeralAgentWithRuntimeOptions<TOutput = never>(
  config: AgentConfig<TOutput>,
  runtimeOptions: AgentRuntimeInternalOptions,
): Agent<TOutput> {
  return createAgent(config, { register: false, runtimeOptions });
}

type ObservedSelector = NormalizedProjectKnowledgeScopeSelector | null | undefined;
const disabledToolsSelectors = createPrivateWeakStore<
  object,
  { config: object; selector: ObservedSelector }
>();

function observeSelectorPaths(
  selector: readonly unknown[],
): NormalizedProjectKnowledgeScopeSelector | undefined {
  // The path normalizer accepts coercible values. Never run an author's
  // coercion hooks or array getters while collecting the declaration.
  const length = Object.getOwnPropertyDescriptor(selector, "length")?.value;
  if (
    !Number.isSafeInteger(length) || length < 0 || length > 1024 ||
    Object.getOwnPropertyNames(selector).length !== length + 1
  ) return undefined;
  const paths: string[] = [];
  for (let i = 0; i < length; i++) {
    const item = Object.getOwnPropertyDescriptor(selector, i);
    if (!item?.enumerable || !Object.hasOwn(item, "value") || typeof item.value !== "string") {
      return undefined;
    }
    paths.push(item.value);
  }
  return normalizeProjectKnowledgeScopeSelector(paths);
}

function observeSelector(config: unknown): ObservedSelector {
  try {
    if (!config || typeof config !== "object") return undefined;
    const proto = Object.getPrototypeOf(config);
    if (proto !== null && proto !== Object.prototype) return undefined;
    const field = Object.getOwnPropertyDescriptor(config, "knowledge");
    if (!field) return "knowledge" in config ? undefined : null;
    if (!Object.hasOwn(field, "value") || !field.enumerable) return undefined;
    if (field.value === undefined) return null;
    const selector = field.value;
    if (selector && typeof selector === "object" && Object.getOwnPropertySymbols(selector).length) {
      return undefined;
    }
    if (Array.isArray(selector)) return observeSelectorPaths(selector);
    return normalizeProjectKnowledgeScopeSelector(selector);
  } catch {
    // Invalid selectors have no observation. Never reinterpret them as absent.
    return undefined;
  }
}

/** @internal Read the authored rule for discovery only. This never grants a capability. */
export function readAgentSelectorObservation(agent: Agent): ObservedSelector {
  try {
    const property = Object.getOwnPropertyDescriptor(agent, "config");
    if (!property || !Object.hasOwn(property, "value")) return undefined;
    const config = property.value;
    const saved = disabledToolsSelectors.get(agent);
    const tools = Object.getOwnPropertyDescriptor(config, "tools");
    if (tools && !Object.hasOwn(tools, "value")) return undefined;
    if (!saved) return tools?.value === false ? undefined : observeSelector(config);
    if (saved.config !== config || tools?.value !== false || observeSelector(config) !== null) {
      return undefined;
    }
    return saved.selector;
  } catch {
    return undefined;
  }
}

function createAgent<TOutput = never>(
  authoredConfig: AgentConfig<TOutput>,
  options: { register: boolean; runtimeOptions?: AgentRuntimeInternalOptions },
): Agent<TOutput> {
  // Read sharing fields before eager-loading normalization spreads the config
  // and runs any enumerable getters.
  const sharing = readOwnAgentVisibility(
    authoredConfig,
    typeof authoredConfig.id === "string" ? authoredConfig.id : undefined,
  );
  const config = normalizeEagerLoadingConfig(authoredConfig);
  const security = parseAgentSecurityConfig(config.security);
  if (
    typeof config.id === "string" &&
    IntrinsicReflectApply(IntrinsicStringTrim, config.id, []).length === 0
  ) {
    throw toError(
      createError({
        type: "agent",
        message: "Agent id cannot be empty.",
      }),
    );
  }

  const id = config.id ?? generateAgentId();
  const actsForPeople = snapshotActsForPeople(config.actsForPeople, id);
  const delegates = config.tools === false
    ? undefined
    : normalizeAgentDelegateIds(id, config.delegates);
  const skillsConfig = config.tools === false || config.skills === false ? [] : config.skills;
  const shouldAttachAllowedSkillIds = skillsConfig !== undefined;

  const resolveSkillSnapshot = () =>
    skillRegistryInternal.resolveSelectorForAgent(skillsConfig, { agentId: id });

  if (Array.isArray(skillsConfig) && skillsConfig.length > 0) {
    resolveSkillSnapshot();
  }

  // The disabled-tools public config intentionally omits knowledge. Capture
  // its source declaration separately before normalizing the runtime view.
  const disabledSelector = config.tools === false ? observeSelector(authoredConfig) : undefined;
  const publicConfig: RuntimeResolvedAgentConfig = {
    ...config,
    ...(config.tools === false
      ? {
        skills: false,
        knowledge: undefined,
        delegates: undefined,
        mcpServers: undefined,
        bootstrapSkill: undefined,
        bootstrapTools: undefined,
        optionalBootstrapTools: undefined,
        toolResultContext: undefined,
      }
      : delegates === undefined
      ? {}
      : { delegates }),
    ...(config.providerTools === undefined
      ? {}
      : { providerTools: resolveProviderToolsConfiguration(config) }),
    model: resolveConfiguredAgentModel(config.model),
    ...(security === undefined ? {} : { security }),
    ...(actsForPeople === undefined ? {} : { actsForPeople }),
  };
  lockAgentSharing(publicConfig, sharing);
  const preserveToolCatalog = options.runtimeOptions?.preserveToolCatalog === true;
  if (preserveToolCatalog) IntrinsicObjectSetPrototypeOf(publicConfig, null);

  // Before registration, so an agent refused here leaves no tool registered.
  assertToolsActForPeopleWithinAgent(config, id, actsForPeople);
  registerConfiguredLocalTools(config);

  let mergedToolsConfig: AgentConfig["tools"];
  if (preserveToolCatalog) {
    if (config.tools === true || delegates !== undefined) {
      throw new TypeError(
        "A prevalidated agent requires an explicit tool catalog without delegates",
      );
    }
    ensureBuiltinSchemaValidator();
    mergedToolsConfig = config.tools === false ? false : { ...(config.tools ?? {}) };
    if (mergedToolsConfig !== false) IntrinsicObjectSetPrototypeOf(mergedToolsConfig, null);
  } else {
    mergedToolsConfig = resolveToolsConfiguration({
      config,
      id,
      delegates,
      skillTools: resolveSkillToolDisposition(config, id),
      resolveSkillSnapshot,
    });
  }

  // Hosted callers already assembled the catalog under their authorization
  // ceiling. Feature configuration must not re-add a filtered capability.
  const knowledgeEnabled = isKnowledgeEnabled(config.knowledge);
  if (
    preserveToolCatalog && knowledgeEnabled && mergedToolsConfig !== true &&
    mergedToolsConfig !== false
  ) {
    const configuredKnowledgeTool = mergedToolsConfig?.veryfront__search_knowledge;
    if (
      typeof configuredKnowledgeTool === "object" && configuredKnowledgeTool !== null &&
      !isAgentKnowledgeTool(configuredKnowledgeTool)
    ) {
      throw INVALID_ARGUMENT.create({
        detail:
          "A custom veryfront__search_knowledge tool conflicts with the agent knowledge scope. " +
          "Rename the custom tool or remove the knowledge selector.",
      });
    }
  }
  const knowledgeTool = preserveToolCatalog || config.tools === false
    ? undefined
    : createAgentKnowledgeTool(config, id);
  if (knowledgeTool && mergedToolsConfig !== true && mergedToolsConfig !== false) {
    const configuredKnowledgeTool = mergedToolsConfig?.veryfront__search_knowledge;
    if (
      configuredKnowledgeTool && configuredKnowledgeTool !== true &&
      !isAgentKnowledgeTool(configuredKnowledgeTool)
    ) {
      throw INVALID_ARGUMENT.create({
        detail:
          "A custom veryfront__search_knowledge tool conflicts with the agent knowledge scope. " +
          "Rename the custom tool or remove the knowledge selector.",
      });
    }
    if (configuredKnowledgeTool !== false && mergedToolsConfig?.search_knowledge !== false) {
      mergedToolsConfig = { ...mergedToolsConfig, veryfront__search_knowledge: knowledgeTool };
    }
  }

  const augmentedSystem = createAugmentedSystem({
    agentId: id,
    config,
    skillLoaderToolName: resolveTrustedSkillLoaderToolName(mergedToolsConfig),
    resolveSkillSnapshot,
  });

  const resolvedMiddleware = resolveSecurityMiddleware(config);

  assertPlatformCompatible(config, id);

  const runtimeConfig = {
    ...publicConfig,
    // Preserve omission so request-scoped hosted defaults resolve at execution.
    model: config.model,
    tools: mergedToolsConfig,
    system: augmentedSystem,
    middleware: resolvedMiddleware,
  };
  lockAgentSharing(runtimeConfig, sharing);
  if (preserveToolCatalog) IntrinsicObjectSetPrototypeOf(runtimeConfig, null);
  const runtime = new AgentRuntime(id, runtimeConfig, options.runtimeOptions);

  const agentInstance = createAgentInstance({
    id,
    publicConfig,
    toolsConfig: mergedToolsConfig,
    runtime,
    createRequestRuntime: runtimeConfig.memory && runtimeConfig.memory.enabled !== false
      ? () => new AgentRuntime(id, runtimeConfig, options.runtimeOptions)
      : undefined,
    resolveSkillSnapshot,
    shouldAttachAllowedSkillIds,
  });

  recordAgentSharingSnapshot(agentInstance, sharing);
  if (mergedToolsConfig === false) {
    disabledToolsSelectors.set(agentInstance, {
      config: agentInstance.config,
      selector: disabledSelector,
    });
  }
  if (config.model === undefined) registerOmittedModelConfig(agentInstance.config);
  setEffectiveAgentSystem(agentInstance, augmentedSystem);
  if (options.register) {
    agentRegistry.register(id, agentInstance);
  }

  return agentInstance;
}

// Register on globalThis so compiled-binary runtime shim can delegate to the
// real factory. External temp-file modules can't import from the embedded
// binary FS, so they use globalThis bridges instead.
if (!("__vfAgentFactory" in globalThis)) {
  Object.defineProperty(globalThis, "__vfAgentFactory", {
    value: agent,
    writable: false,
    enumerable: false,
    configurable: false,
  });
}

/**
 * Resolve the middleware array for an agent, prepending security middleware
 * unless explicitly opted out with `security: false`.
 *
 * The security middleware does not impose any input character limit: agent
 * input (latest user message plus conversation history and structured tool
 * results) can be arbitrarily large. Prompt-injection pattern blocking and
 * output PII filtering still apply. Streamed answers are filtered only when the
 * agent sets `security.output.filterStreamedPII`.
 */
export function resolveSecurityMiddleware(
  config: Pick<AgentConfig, "security" | "middleware">,
): AgentMiddleware[] {
  if (config.security === false) return config.middleware ?? [];
  const input = { blockedPatterns: COMMON_BLOCKED_PATTERNS.promptInjection };
  const inputOnly = securityMiddleware({ input });
  const inputAndOutput = securityMiddleware({ input, output: { filterPII: true } });
  const filterStreams = filtersStreamedPII(config.security);
  return [
    (context, next) =>
      (isStreamingTurn(context) && !filterStreams ? inputOnly : inputAndOutput)(context, next),
    ...(config.middleware ?? []),
  ];
}

let agentIdCounter = 0;

/**
 * Names advertised to the model in the system-prompt tool inventory.
 *
 * `tools: true` authorizes the whole catalog but sends only the tools that make
 * the deferred catalog reachable: `veryfront__tool_search` finds schemas, `veryfront__load_skill`
 * loads instructions, and `veryfront__form_input` asks the user. Project tools are
 * deferred and are named by the runtime inventory instead.
 *
 * An explicit map advertises exactly what it authorizes, minus entries switched
 * off with `false`. `undefined` advertises nothing, which is distinct from an
 * empty list: the caller renders no inventory at all.
 */

/** Reject a platform that cannot run this configuration, and warn about the rest. */
function assertPlatformCompatible(config: AgentConfig, id: string): void {
  const compatibility = validatePlatformCompatibility(
    {
      maxSteps: config.maxSteps,
      streaming: config.streaming,
      requiresFileSystem: false,
      requiresMCP: false,
    },
    detectPlatform(),
  );

  if (!compatibility.compatible) {
    throw toError(
      createError({
        type: "agent",
        message: `Agent "${id}" is not compatible with current platform:\n${
          compatibility.errors.join("\n")
        }`,
      }),
    );
  }

  if (compatibility.warnings.length) {
    agentLogger.warn(`Agent "${id}" warnings:\n${compatibility.warnings.join("\n")}`);
  }
}

/**
 * Register inline tool objects so the runtime can resolve them by id later.
 *
 * Authored entries are normalized in place: an entry whose `id` disagrees with
 * its key is rewritten to match the key, because the key is what the model
 * calls.
 */
function registerConfiguredLocalTools(config: AgentConfig): void {
  if (!config.tools || config.tools === true) return;

  const entries = IntrinsicReflectApply(IntrinsicObjectEntries, Object, [config.tools]) as Array<
    [string, (typeof config.tools)[string]]
  >;
  // Project code may have patched Array.prototype[Symbol.iterator]. Consume
  // the captured Object.entries result by own numeric positions so an iterator
  // cannot inject an additional tool while a restricted agent is rebuilt.
  for (let index = 0; index < entries.length; index++) {
    const pair = entries[index];
    if (pair === undefined) continue;
    const name = pair[0];
    const entry = pair[1];
    if (!entry || typeof entry !== "object") continue;
    if (isRuntimeLocalTool(entry) || isAgentKnowledgeTool(entry)) continue;
    // A remote-source tool under its own canonical integration name resolves
    // from the agent config, because the project registry reserves "__".
    if (
      name.includes("__") && entry.id === name && getRemoteToolProvenance(entry) === name
    ) continue;
    assertLocalToolId(name);
    assertLocalToolId(entry.id);

    const normalizedTool = entry.id === name
      ? entry
      : inheritDirectToolIdentity(entry, { ...entry, id: name });
    registerTool(normalizedTool.id, normalizedTool);
    config.tools[name] = normalizedTool;
  }
}

/**
 * Refuse a tool attached to this agent whose `actsForPerson` reaches beyond the agent's
 * `actsForPeople`. Only tool objects in the `tools` map are checked here; a tool selected by name
 * (`true`, or `tools: true`) is resolved later, and the API checks those when the agent is published.
 */
function assertToolsActForPeopleWithinAgent(
  config: AgentConfig,
  id: string,
  actsForPeople: AgentConfig["actsForPeople"],
): void {
  if (!config.tools || config.tools === true) return;
  const agentCapabilities = listActsForPeopleCapabilities(actsForPeople);
  const entries = IntrinsicReflectApply(IntrinsicObjectEntries, Object, [config.tools]) as Array<
    [string, (typeof config.tools)[string]]
  >;
  for (let index = 0; index < entries.length; index++) {
    const pair = entries[index];
    if (pair === undefined) continue;
    const entry = pair[1];
    if (!entry || typeof entry !== "object") continue;
    assertActsForPersonWithinAgent(id, pair[0], entry.actsForPerson, agentCapabilities);
  }
}

function generateAgentId(): string {
  return `agent_${Date.now()}_${agentIdCounter++}`;
}
