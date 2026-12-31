import type { AgentSecurityConfig } from "#veryfront/agent/agent-security-config.ts";
import { assertPreparedMessageBudget } from "../../chat/message-prep-budget.ts";
import { estimateOverhead } from "../../chat/message-prep.ts";
import { convertAgentRuntimeMessagesToProviderMessages } from "../runtime/message-adapter.ts";
import type { RuntimeReasoningOption, RuntimeStateResolver } from "../types.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import {
  accountRulesOnlyGate,
  inheritAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { canonicalPlatformHostTools } from "../platform-host-tools.ts";
import {
  hostedPlatformDependencyRuntimeContext,
  inheritHostedPlatformDependencyRuntime,
} from "../hosted/platform-dependency-credential.ts";
import {
  inheritHostedTaskInputAuthority,
  readHostedTaskInputAuthority,
} from "../hosted/task-input.ts";
import {
  createHostedChildInferenceModelResolver,
  type HostedInferenceAuthorityOwner,
  inheritHostedChildInferenceAuthority,
  readHostedChildModelStreamTimeouts,
  readHostedChildStreamIdleTimeoutMs,
} from "../hosted/inference-credential.ts";
import {
  createToolsFromHostDefinitions,
  type HostToolSet,
  type HostToolTraceAttributes,
  type Tool,
  traceHostTools,
  type TraceHostToolsOptions,
} from "#veryfront/tool";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import { streamDataStreamEvents } from "./data-stream.ts";
import {
  buildRecoveredStepParts,
  createForkRuntimeStreamMappingState,
  mapAgUiRuntimeEventToForkParts,
} from "./fork-runtime-part-mapper.ts";
import {
  applyPartToStreamedStepState,
  createAgentRuntimeForkAbortError,
  createStreamedStepState,
  resolveForkStepResponse,
} from "./fork-runtime-step-state.ts";
import {
  getForkRuntimeAllowedToolNames,
  getProviderNativeToolNames,
} from "../runtime/provider-native-tool-inventory.ts";
import type { AgentModelRuntimeResolver } from "../runtime/model-transport.ts";
import { AgentRuntime } from "../runtime/index.ts";
import type { AgentResponse, Message as AgentMessage } from "../schemas/index.ts";
import { AGENT_ERROR, INVALID_ARGUMENT } from "#veryfront/errors";
import type { AgentSystem } from "#veryfront/agent/types.ts";
import {
  commitForkRuntimeStep,
  createForkRuntimeProgress,
  getForkRuntimeProgressUsage,
  shouldContinueForkRuntimeStep,
} from "./fork-runtime-step-progress.ts";
import type { ForkPart, ForkRuntimeStep, ForkRuntimeStreamLogger } from "./fork-runtime-types.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { isToolAllowedBySourcePolicy } from "#veryfront/tool/platform-tool-policy.ts";
import {
  extractSkillId,
  getSkillActivationResult,
  snapshotTrustedSkillLoadResults,
} from "../runtime/skill-policy-enforcement.ts";
import { validateRuntimeSkillBootstrapResult } from "../runtime/skill-bootstrap.ts";
import { PermanentToolFailureRecord } from "../runtime/permanent-tool-failures.ts";

const IntrinsicReadableStream = ReadableStream;

export type { ForkPart, ForkRuntimeStep, ForkRuntimeStreamLogger } from "./fork-runtime-types.ts";

export {
  buildRecoveredStepParts,
  createForkRuntimeStreamMappingState,
  createFrameworkStreamState,
  mapAgUiRuntimeEventToForkParts,
  mapFrameworkEventToForkParts,
} from "./fork-runtime-part-mapper.ts";
export {
  applyPartToStreamedStepState,
  createStreamedStepState,
  resolveForkStepResponse,
} from "./fork-runtime-step-state.ts";
export type {
  ForkRecoveredPartsState,
  ForkRuntimeStreamMappingState,
  FrameworkStreamState,
  RecoveredToolObservation,
} from "./fork-runtime-part-mapper.ts";
export type { StreamedStepState } from "./fork-runtime-step-state.ts";
export {
  buildForkRuntimeStepFromResponse,
  shouldContinueForkRuntimeStep,
} from "./fork-runtime-step-progress.ts";

/** Result returned from fork runtime stream. */
export interface ForkRuntimeStreamResult {
  fullStream: AsyncIterable<ForkPart>;
  steps: PromiseLike<readonly ForkRuntimeStep[]>;
  totalUsage: PromiseLike<
    | {
      inputTokens?: number;
      outputTokens?: number;
    }
    | undefined
  >;
}

/** Default value for fork response promise timeout ms. */
export const DEFAULT_FORK_RESPONSE_PROMISE_TIMEOUT_MS = 1_000;

type ForkRuntimeStepPreparationInput = {
  messages: AgentMessage[];
  buildInstructions: () => AgentSystem;
  forkToolNames: readonly string[];
};

type ForkRuntimeStepPreparation = {
  messages: AgentMessage[];
  system: AgentSystem;
  /**
   * When present (returned by a step preparer that reads from the live
   * activated-tool context), this overrides `input.forkToolNames` for the
   * current step so newly activated remote tool schemas are exposed to the
   * provider without mutating the run-level fixed array.
   */
  forkToolNames?: readonly string[];
};

/** Public API contract for fork runtime step preparer. */
export type ForkRuntimeStepPreparer = (
  input: ForkRuntimeStepPreparationInput,
) => ForkRuntimeStepPreparation | Promise<ForkRuntimeStepPreparation>;

/** Public API contract for agent runtime fork step runner. */
export type AgentRuntimeForkStepRunner = (
  input: RunAgentRuntimeForkStepInput,
) => Promise<{
  stream: ReadableStream<Uint8Array>;
  responsePromise: Promise<AgentResponse>;
}>;

/** Input payload for start agent runtime fork. */
export type StartAgentRuntimeForkInput = {
  /** @internal Exact-run inference resolver supplied by the trusted hosted runtime. */
  createModelRuntimeResolver?: () => AgentModelRuntimeResolver | undefined;
  apiUrl: string;
  authToken: string;
  projectId: string | null;
  model: string;
  temperature?: number;
  parallelToolCalls?: boolean;
  /** Protections authored on the target agent. */
  security?: AgentSecurityConfig;
  /** Canonical startup skill configured by the target agent. */
  bootstrapSkill?: string;
  /**
   * Steps the fork may take. When the budget (with `maxContinuationSteps`) is
   * greater than 1, its last step may call no tool, so a fork that keeps
   * calling tools still ends with an answer.
   */
  maxSteps: number;
  prompt?: string;
  /**
   * Further steps `onBeforeStop` may ask for. A step it asks for keeps its
   * tools, even as the last step of the budget: if that step calls a tool,
   * the fork ends on the tool call without a final answer.
   */
  maxContinuationSteps?: number;
  abortSignal?: AbortSignal;
  forkToolNames: string[];
  providerToolNames?: string[];
  runtimeTools: Record<string, Tool | boolean>;
  sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
  buildInstructions: () => AgentSystem;
  onBeforeStop?: ForkRuntimeContinuationPromptResolver;
  initialMessages?: readonly AgentMessage[];
  responseTimeoutMs?: number;
  logger?: ForkRuntimeStreamLogger;
  prepareStep?: ForkRuntimeStepPreparer;
  /**
   * Runs one step. A runner that builds its own step input must forward
   * `finalAnswerStep`, or the fork's last step keeps its tools.
   */
  runStep?: AgentRuntimeForkStepRunner;
  /**
   * @internal The fork's permanent tool failure record. Absent: a new record
   * for the fork.
   */
  permanentToolFailures?: PermanentToolFailureRecord;
};

/** Input payload for start agent runtime fork with host tools. */
export type StartAgentRuntimeForkWithHostToolsInput<
  TAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
> =
  & Omit<
    StartAgentRuntimeForkInput,
    "forkToolNames" | "model" | "runtimeTools"
  >
  & {
    provider: string;
    forkModel: string;
    /** Whether the fork model runs through Veryfront Cloud. */
    hostedModel?: boolean;
    forkTools: HostToolSet;
    forkToolNames?: readonly string[];
    traceTools?: TraceHostToolsOptions<TAttributes>;
  };

/** Starts agent runtime fork with host tools. */
export function startAgentRuntimeForkWithHostTools<
  TAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input: StartAgentRuntimeForkWithHostToolsInput<TAttributes>,
): {
  streamResult: ForkRuntimeStreamResult;
  forkToolNames: string[];
} {
  const canonicalTools = canonicalPlatformHostTools(input.forkTools);
  const forkTools = input.traceTools
    ? traceHostTools(canonicalTools, input.traceTools)
    : canonicalTools;
  const runtimeTools = createToolsFromHostDefinitions(forkTools);
  const requestedForkToolNames = input.forkToolNames
    ? [
      ...new Set(input.forkToolNames.map((name) =>
        !name.includes("__") && hasTrustedHostToolProvenance(input.forkTools[name])
          ? `veryfront__${name}`
          : name
      )),
    ]
    : getForkRuntimeAllowedToolNames({
      provider: input.provider,
      forkModel: input.forkModel,
      forkTools,
    });
  // Reserved platform names need trusted provenance even without a connector policy.
  const sourcePolicy = input.sourceIntegrationPolicy ??
    { schemaVersion: 1, mode: "unrestricted" } as const;
  const forkToolNames = requestedForkToolNames.filter((name) => {
    const tool = runtimeTools[name];
    return isToolAllowedBySourcePolicy(
      name,
      sourcePolicy,
      typeof tool === "object" ? tool : undefined,
    );
  });
  const providerNativeToolNames = new Set(
    getProviderNativeToolNames({
      provider: input.provider,
      model: input.forkModel,
      hosted: input.hostedModel,
    }),
  );
  const providerToolNames = forkToolNames.filter((toolName) =>
    providerNativeToolNames.has(toolName)
  );

  return {
    streamResult: startAgentRuntimeFork(inheritForkExecutionAuthority({
      createModelRuntimeResolver: input.createModelRuntimeResolver,
      apiUrl: input.apiUrl,
      authToken: input.authToken,
      projectId: input.projectId,
      model: input.forkModel,
      temperature: input.temperature,
      ...(input.parallelToolCalls === undefined
        ? {}
        : { parallelToolCalls: input.parallelToolCalls }),
      ...(input.security === undefined ? {} : { security: input.security }),
      ...(input.bootstrapSkill === undefined ? {} : { bootstrapSkill: input.bootstrapSkill }),
      maxSteps: input.maxSteps,
      prompt: input.prompt,
      maxContinuationSteps: input.maxContinuationSteps,
      abortSignal: input.abortSignal,
      forkToolNames,
      providerToolNames,
      runtimeTools,
      sourceIntegrationPolicy: input.sourceIntegrationPolicy,
      providerOptions: input.providerOptions,
      reasoning: input.reasoning,
      buildInstructions: input.buildInstructions,
      onBeforeStop: input.onBeforeStop,
      initialMessages: input.initialMessages,
      responseTimeoutMs: input.responseTimeoutMs,
      logger: input.logger,
      prepareStep: input.prepareStep,
      runStep: input.runStep,
    }, input)),
    forkToolNames,
  };
}

function createForkRuntimeDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  // These deferreds are side-channel results for consumers that need final
  // steps/usage. The fork stream itself may fail before callers await them; keep
  // their original rejection semantics while marking the rejection as observed.
  promise.catch(() => {});

  return { promise, resolve, reject };
}

async function prepareForkRuntimeStep(input: {
  prepareStep?: ForkRuntimeStepPreparer;
  messages: AgentMessage[];
  buildInstructions: () => AgentSystem;
  forkToolNames: string[];
}): Promise<ForkRuntimeStepPreparation> {
  if (input.prepareStep) {
    return input.prepareStep({
      messages: input.messages,
      buildInstructions: input.buildInstructions,
      forkToolNames: input.forkToolNames,
    });
  }

  return {
    messages: input.messages,
    system: input.buildInstructions(),
  };
}

/** Input payload for run agent runtime fork step. */
export type RunAgentRuntimeForkStepInput = {
  /** @internal Exact-run inference resolver supplied by the trusted hosted runtime. */
  resolveModelRuntime?: AgentModelRuntimeResolver;
  apiUrl: string;
  authToken: string;
  projectId: string | null;
  model: string;
  temperature?: number;
  parallelToolCalls?: boolean;
  /** Protections authored on the target agent. */
  security?: AgentSecurityConfig;
  /** Canonical startup skill configured by the target agent. */
  bootstrapSkill?: string;
  messages: AgentMessage[];
  system: AgentSystem;
  abortSignal?: AbortSignal;
  forkToolNames: string[];
  providerToolNames?: string[];
  runtimeTools: Record<string, Tool | boolean>;
  sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
  /** @internal The fork's permanent tool failure record, shared by all of its steps. */
  permanentToolFailures?: PermanentToolFailureRecord;
  /**
   * @internal The last step the fork's step budget allows: the model may call
   * no tool, so the fork ends with an answer.
   */
  finalAnswerStep?: boolean;
};

/** Input payload for run framework fork step. */
export type RunFrameworkForkStepInput = Omit<RunAgentRuntimeForkStepInput, "runtimeTools"> & {
  frameworkTools: Record<string, Tool | boolean>;
};

function getForkRuntimeAuthorizationToolNames(
  toolNames: readonly string[],
  runtimeTools: Record<string, Tool | boolean>,
): string[] {
  return toolNames.map((toolName) => {
    const runtimeTool = runtimeTools[toolName];
    return runtimeTool && typeof runtimeTool === "object"
      ? getRemoteToolProvenance(runtimeTool) ?? toolName
      : toolName;
  });
}

function createForkRuntimeConfig(
  input: RunAgentRuntimeForkStepInput,
  validateStartupBudget: RuntimeStateResolver,
) {
  return {
    model: input.model,
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.parallelToolCalls === undefined
      ? {}
      : { parallelToolCalls: input.parallelToolCalls }),
    ...(input.security === undefined ? {} : { security: input.security }),
    system: input.system,
    ...(input.bootstrapSkill === undefined ? {} : {
      bootstrapSkill: input.bootstrapSkill,
      // Runtime state is resolved again after startup loading and before inference.
      resolveRuntimeState: validateStartupBudget,
    }),
    tools: input.runtimeTools,
    providerTools: input.providerToolNames ?? [],
    maxSteps: 1,
    ...(input.providerOptions || input.reasoning
      ? {
        resolveModelTransport: () => ({
          providerOptions: input.providerOptions,
          reasoning: input.reasoning,
        }),
      }
      : {}),
    __vfAllowedRemoteTools: getForkRuntimeAuthorizationToolNames(
      input.forkToolNames,
      input.runtimeTools,
    ),
    ...(input.sourceIntegrationPolicy
      ? { __vfSourceIntegrationPolicy: input.sourceIntegrationPolicy }
      : {}),
  };
}

function resolveForkToolContext(
  input: RunAgentRuntimeForkStepInput,
  dependencyContext: ReturnType<typeof hostedPlatformDependencyRuntimeContext>,
  taskInput: ReturnType<typeof readHostedTaskInputAuthority>,
) {
  if (taskInput) {
    return {
      ...dependencyContext,
      projectId: taskInput.projectId,
      runId: taskInput.runId,
      rootRunId: taskInput.rootRunId,
      taskInput,
    };
  }
  if (dependencyContext !== null && dependencyContext !== undefined) return dependencyContext;
  return input.projectId ? { projectId: input.projectId } : undefined;
}

/** Run agent runtime fork step. */
export async function runAgentRuntimeForkStep(input: RunAgentRuntimeForkStepInput): Promise<{
  stream: ReadableStream<Uint8Array>;
  responsePromise: Promise<AgentResponse>;
}> {
  // The shared deferred marks rejection observed even when Stop prevents the caller awaiting it.
  const {
    promise: responsePromise,
    resolve: resolveResponsePromise,
    reject: rejectResponsePromise,
  } = createForkRuntimeDeferred<AgentResponse>();
  const abortHandler = (): Error => {
    const error = createAgentRuntimeForkAbortError(input.abortSignal);
    rejectResponsePromise(error);
    return error;
  };

  if (input.abortSignal) {
    if (input.abortSignal.aborted) {
      const error = abortHandler();
      return {
        stream: new IntrinsicReadableStream<Uint8Array>({
          start(controller) {
            controller.error(error);
          },
        }),
        responsePromise,
      };
    }
  }

  let stream: ReadableStream<Uint8Array>;
  try {
    input.abortSignal?.addEventListener("abort", abortHandler, { once: true });
    const validateStartupBudget: RuntimeStateResolver = ({ messages, system }) => {
      type ConvertibleMessage = Parameters<
        typeof convertAgentRuntimeMessagesToProviderMessages
      >[0][number];
      assertPreparedMessageBudget(
        convertAgentRuntimeMessagesToProviderMessages(messages as readonly ConvertibleMessage[]),
        estimateOverhead(system, input.forkToolNames.length),
      );
      return undefined;
    };
    const runtimeConfig = createForkRuntimeConfig(input, validateStartupBudget);
    const resolveModelRuntime = input.resolveModelRuntime ??
      createHostedChildInferenceModelResolver(input);
    const dependencyContext = hostedPlatformDependencyRuntimeContext(input, input.projectId);
    // Host-owned model stream budgets apply to delegated child model calls too.
    const modelStreamTimeouts = readHostedChildModelStreamTimeouts(input);
    const streamIdleTimeoutMs = readHostedChildStreamIdleTimeoutMs(input);
    const runtime = new AgentRuntime(
      dependencyContext?.agentId ?? "invoke-agent-child-runtime",
      runtimeConfig,
      resolveModelRuntime || modelStreamTimeouts || streamIdleTimeoutMs !== undefined ||
        input.permanentToolFailures ||
        input.finalAnswerStep === true
        ? {
          ...(resolveModelRuntime ? { resolveModelRuntime } : {}),
          ...(modelStreamTimeouts ? { modelStreamTimeouts } : {}),
          ...(streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs }),
          ...(input.permanentToolFailures
            ? { permanentToolFailures: input.permanentToolFailures }
            : {}),
          ...(input.finalAnswerStep === true ? { finalAnswerStep: true } : {}),
        }
        : undefined,
    );

    const taskInput = readHostedTaskInputAuthority(input, input.projectId);
    const requestToolApproval = accountRulesOnlyGate(input);
    const forkContext = resolveForkToolContext(input, dependencyContext, taskInput);
    const toolContext = requestToolApproval ? { ...forkContext, requestToolApproval } : forkContext;
    stream = await runWithVeryfrontCloudContextAsync(
      {
        apiBaseUrl: input.apiUrl,
        apiToken: input.authToken,
        serviceLayer: "cloud",
      },
      () =>
        runtime.stream(
          input.messages,
          toolContext,
          {
            onFinish: (response) => {
              input.abortSignal?.removeEventListener("abort", abortHandler);
              resolveResponsePromise(response);
            },
          },
          input.model,
          undefined,
          input.abortSignal,
        ),
    );
  } catch (error) {
    // Setup or stream() failed before onFinish ran; drop the abort listener so it does
    // not leak on the signal for the lifetime of the request.
    input.abortSignal?.removeEventListener("abort", abortHandler);
    rejectResponsePromise(error);
    throw error;
  }

  return {
    stream,
    responsePromise,
  };
}

/** Handles run framework fork step.
 * @deprecated Use runAgentRuntimeForkStep with runtimeTools.
 */
export function runFrameworkForkStep(input: RunFrameworkForkStepInput): Promise<{
  stream: ReadableStream<Uint8Array>;
  responsePromise: Promise<AgentResponse>;
}> {
  return runAgentRuntimeForkStep(inheritForkExecutionAuthority({
    ...(input.resolveModelRuntime ? { resolveModelRuntime: input.resolveModelRuntime } : {}),
    apiUrl: input.apiUrl,
    authToken: input.authToken,
    projectId: input.projectId,
    model: input.model,
    messages: input.messages,
    system: input.system,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    forkToolNames: input.forkToolNames,
    ...(input.providerToolNames ? { providerToolNames: input.providerToolNames } : {}),
    runtimeTools: input.frameworkTools,
    ...(input.bootstrapSkill === undefined ? {} : { bootstrapSkill: input.bootstrapSkill }),
    ...(input.sourceIntegrationPolicy
      ? { sourceIntegrationPolicy: input.sourceIntegrationPolicy }
      : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    ...(input.permanentToolFailures ? { permanentToolFailures: input.permanentToolFailures } : {}),
  }, input));
}

/** Public API contract for fork runtime continuation prompt resolver. */
export type ForkRuntimeContinuationPromptResolver = (input: {
  step: ForkRuntimeStep;
  stepIndex: number;
}) => Promise<string | null> | string | null;

/** Message shape for create fork runtime user. */
export function createForkRuntimeUserMessage(input: {
  text: string;
  id?: string;
  timestamp?: number;
}): AgentMessage {
  return {
    id: input.id ?? crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: input.text }],
    timestamp: input.timestamp ?? Date.now(),
  };
}

/** Create initial fork runtime messages. */
export function createInitialForkRuntimeMessages(input: {
  initialMessages?: readonly AgentMessage[];
  prompt?: string;
}): AgentMessage[] {
  const currentMessages = input.initialMessages?.map((message) => ({
    ...message,
    parts: [...message.parts],
  })) ?? [];

  if (typeof input.prompt !== "string") {
    return currentMessages;
  }

  return [...currentMessages, createForkRuntimeUserMessage({ text: input.prompt })];
}

/** Return max fork runtime step count. */
export function getMaxForkRuntimeStepCount(input: {
  maxSteps: number;
  maxContinuationSteps?: number;
}): number {
  return input.maxSteps + (input.maxContinuationSteps ?? 0);
}

/** State for resolve fork runtime continuation. */
export async function resolveForkRuntimeContinuationState(input: {
  continuationStepsRemaining: number;
  onBeforeStop?: ForkRuntimeContinuationPromptResolver;
  step: ForkRuntimeStep;
  currentMessages: AgentMessage[];
  stepIndex: number;
}): Promise<{ continuationStepsRemaining: number; currentMessages: AgentMessage[] } | null> {
  if (input.continuationStepsRemaining <= 0 || !input.onBeforeStop) {
    return null;
  }

  const continuationPrompt = await input.onBeforeStop({
    step: input.step,
    stepIndex: input.stepIndex,
  });
  if (typeof continuationPrompt !== "string" || continuationPrompt.trim().length === 0) {
    return null;
  }

  return {
    continuationStepsRemaining: input.continuationStepsRemaining - 1,
    currentMessages: [
      ...input.currentMessages,
      createForkRuntimeUserMessage({ text: continuationPrompt }),
    ],
  };
}

type ForkStartupSkillState = { toolCallId: string; toolName: string; result: string };

/** Keep the original authenticated startup identity/body, never a serialized claim. */
function requireForkStartupSkillState(
  messages: readonly AgentMessage[],
  skillId: string,
  expected?: ForkStartupSkillState,
): ForkStartupSkillState {
  const load = snapshotTrustedSkillLoadResults(messages).find((result) =>
    extractSkillId(result.result) === skillId &&
    (expected === undefined || result.toolCallId === expected.toolCallId)
  );
  if (!load) {
    throw AGENT_ERROR.create({ detail: "Startup skill history is missing or changed" });
  }
  const result = getSkillActivationResult(load.result);
  validateRuntimeSkillBootstrapResult(result, skillId);
  const state = {
    toolCallId: load.toolCallId,
    toolName: load.toolName,
    result: privateJsonStringify(result),
  };
  if (expected && (state.toolName !== expected.toolName || state.result !== expected.result)) {
    throw AGENT_ERROR.create({ detail: "Startup skill history is missing or changed" });
  }
  return state;
}

function validateRetainedForkStartupSkill(
  input: StartAgentRuntimeForkInput,
  expected: ForkStartupSkillState | undefined,
  readMessages: () => readonly AgentMessage[],
): void {
  if (expected && input.bootstrapSkill !== undefined) {
    requireForkStartupSkillState(readMessages(), input.bootstrapSkill, expected);
  }
}

function updateForkStartupSkillState(
  input: StartAgentRuntimeForkInput,
  expected: ForkStartupSkillState | undefined,
  readMessages: () => readonly AgentMessage[],
): ForkStartupSkillState | undefined {
  if (input.bootstrapSkill !== undefined) {
    return requireForkStartupSkillState(readMessages(), input.bootstrapSkill, expected);
  }
  return expected;
}

function createForkRuntimeStepInput(
  input: StartAgentRuntimeForkInput,
  prepared: ForkRuntimeStepPreparation,
  stepCount: number,
  effectiveForkToolNames: string[],
  permanentToolFailures: PermanentToolFailureRecord,
  hostRequestedStep: boolean,
): RunAgentRuntimeForkStepInput {
  return inheritForkExecutionAuthority({
    apiUrl: input.apiUrl,
    authToken: input.authToken,
    projectId: input.projectId,
    model: input.model,
    resolveModelRuntime: input.createModelRuntimeResolver?.(),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.parallelToolCalls === undefined
      ? {}
      : { parallelToolCalls: input.parallelToolCalls }),
    ...(input.security === undefined ? {} : { security: input.security }),
    // Later steps hydrate activation from the real loader result in currentMessages.
    ...(input.bootstrapSkill !== undefined && stepCount === 0
      ? { bootstrapSkill: input.bootstrapSkill }
      : {}),
    messages: prepared.messages,
    system: prepared.system,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    forkToolNames: effectiveForkToolNames,
    ...(input.providerToolNames ? { providerToolNames: input.providerToolNames } : {}),
    runtimeTools: input.runtimeTools,
    ...(input.sourceIntegrationPolicy
      ? { sourceIntegrationPolicy: input.sourceIntegrationPolicy }
      : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    permanentToolFailures,
    ...(!hostRequestedStep && isLastForkRuntimeStep(input, stepCount)
      ? { finalAnswerStep: true }
      : {}),
  }, input);
}

/**
 * Whether the step at `stepCount` is the last one the fork's budget allows. A
 * fork allowed one step keeps its tools, as a run allowed one step does, and
 * so does a step `onBeforeStop` asked for.
 */
function isLastForkRuntimeStep(input: StartAgentRuntimeForkInput, stepCount: number): boolean {
  const maxStepCount = getMaxForkRuntimeStepCount(input);
  return maxStepCount > 1 && stepCount + 1 >= maxStepCount;
}

function assertForkRuntimePrompt(input: StartAgentRuntimeForkInput): void {
  if (!input.initialMessages?.length && typeof input.prompt !== "string") {
    throw INVALID_ARGUMENT.create({
      detail: "startAgentRuntimeFork requires a prompt when no initialMessages are provided.",
    });
  }
}

function createForkStepResponseInput(
  input: StartAgentRuntimeForkInput,
  responsePromise: Promise<AgentResponse>,
  progress: ReturnType<typeof createForkRuntimeProgress>,
  streamedStepState: ReturnType<typeof createStreamedStepState>,
): Parameters<typeof resolveForkStepResponse>[0] {
  return {
    responsePromise,
    responseTimeoutMs: input.responseTimeoutMs ?? DEFAULT_FORK_RESPONSE_PROMISE_TIMEOUT_MS,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    currentMessages: progress.currentMessages,
    streamedStepState,
  };
}

/** Starts agent runtime fork. */
export function startAgentRuntimeFork(input: StartAgentRuntimeForkInput): ForkRuntimeStreamResult {
  const stepsDeferred = createForkRuntimeDeferred<readonly ForkRuntimeStep[]>();
  const totalUsageDeferred = createForkRuntimeDeferred<
    | {
      inputTokens?: number;
      outputTokens?: number;
    }
    | undefined
  >();
  const runStep = input.runStep ?? runAgentRuntimeForkStep;
  // Every step runs in a new runtime; they share the fork's failure record.
  const permanentToolFailures = input.permanentToolFailures ?? new PermanentToolFailureRecord();

  return {
    fullStream: (async function* (): AsyncGenerator<ForkPart> {
      assertForkRuntimePrompt(input);

      const progress = createForkRuntimeProgress(createInitialForkRuntimeMessages({
        initialMessages: input.initialMessages,
        prompt: input.prompt,
      }));
      let continuationStepsRemaining = input.maxContinuationSteps ?? 0;
      // The step onBeforeStop asked for keeps its tools: the host asked for it.
      let hostRequestedStep = false;
      let startupSkillState: ForkStartupSkillState | undefined;

      try {
        while (progress.steps.length < getMaxForkRuntimeStepCount(input)) {
          validateRetainedForkStartupSkill(
            input,
            startupSkillState,
            () => progress.currentMessages,
          );
          const prepared = await prepareForkRuntimeStep({
            prepareStep: input.prepareStep,
            messages: progress.currentMessages,
            buildInstructions: input.buildInstructions,
            forkToolNames: input.forkToolNames,
          });
          validateRetainedForkStartupSkill(input, startupSkillState, () => prepared.messages);
          const state = createForkRuntimeStreamMappingState({ logger: input.logger });
          const streamedStepState = createStreamedStepState();
          // If the step preparer returned a live forkToolNames (pinned ∪ activated),
          // use it for this step so newly activated tool schemas reach the provider.
          // Spread into a mutable array: RunAgentRuntimeForkStepInput.forkToolNames
          // is typed as string[] (mutable) while prepared.forkToolNames is readonly.
          const effectiveForkToolNames: string[] = [
            ...(prepared.forkToolNames ?? input.forkToolNames),
          ];
          const { stream, responsePromise } = await runStep(
            createForkRuntimeStepInput(
              input,
              prepared,
              progress.steps.length,
              effectiveForkToolNames,
              permanentToolFailures,
              hostRequestedStep,
            ),
          );
          hostRequestedStep = false;

          for await (const event of streamDataStreamEvents(stream)) {
            const parts = mapAgUiRuntimeEventToForkParts(event, state);
            for (const part of parts) {
              applyPartToStreamedStepState(streamedStepState, part);
              yield part;
            }
          }

          const response = await resolveForkStepResponse(
            createForkStepResponseInput(input, responsePromise, progress, streamedStepState),
          );
          const step = commitForkRuntimeStep(progress, response);
          startupSkillState = updateForkStartupSkillState(
            input,
            startupSkillState,
            () => progress.currentMessages,
          );
          for (const recoveredPart of buildRecoveredStepParts(step, state)) {
            yield recoveredPart;
          }

          if (!shouldContinueForkRuntimeStep(step, response)) {
            const followUpState = await resolveForkRuntimeContinuationState({
              continuationStepsRemaining,
              onBeforeStop: input.onBeforeStop,
              step,
              currentMessages: progress.currentMessages,
              stepIndex: progress.steps.length - 1,
            });
            if (followUpState) {
              continuationStepsRemaining = followUpState.continuationStepsRemaining;
              progress.currentMessages = followUpState.currentMessages;
              hostRequestedStep = true;
              continue;
            }
            break;
          }
        }

        stepsDeferred.resolve(progress.steps);
        totalUsageDeferred.resolve(getForkRuntimeProgressUsage(progress));
      } catch (error) {
        stepsDeferred.reject(error);
        totalUsageDeferred.reject(error);
        throw error;
      }
    })(),
    steps: stepsDeferred.promise,
    totalUsage: totalUsageDeferred.promise,
  };
}

function inheritForkExecutionAuthority<T extends HostedInferenceAuthorityOwner>(
  target: T,
  source: HostedInferenceAuthorityOwner,
): T {
  inheritHostedChildInferenceAuthority(target, source);
  inheritHostedTaskInputAuthority(target, source);
  inheritHostedPlatformDependencyRuntime(target, source);
  inheritAccountApprovalRules(target, source);
  return target;
}
