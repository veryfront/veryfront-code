import {
  type BoundConversationAgentRunFinalizer,
  ControlPlaneResponseError,
  type ConversationAgentRunUsage,
  type ConversationRunProjection,
  FINALIZE_CANONICAL_RUN_OPERATION,
  requireBoundConversationAgentRunFinalizer,
} from "./durable.ts";
import { AppendConversationRunEventsError, toSafeProblemType } from "./durable-append-errors.ts";
import type { HostedLifecycleTerminalState } from "../hosted/lifecycle.ts";
import { resolveKnownProviderTerminalError } from "#veryfront/agent/streaming/stream-outcome.ts";
import { ExecutorAgentError } from "#veryfront/agent/hosted/executor-agent-schema.ts";
import { AGENT_CONTEXT_WINDOW_EXCEEDED } from "#veryfront/errors";

/** Input payload for conversation hosted terminal state. */
export interface ConversationHostedTerminalStateInput {
  status: HostedLifecycleTerminalState["status"];
  output?: unknown;
  metadata?: HostedLifecycleTerminalState["metadata"];
  terminalErrorCode?: string | null;
  terminalErrorMessage?: string | null;
}

/** Shared conversation hosted stream error terminal error code value. */
export const CONVERSATION_HOSTED_STREAM_ERROR_TERMINAL_ERROR_CODE = "STREAM_ERROR";
/** Shared conversation hosted aborted terminal error code value. */
export const CONVERSATION_HOSTED_ABORTED_TERMINAL_ERROR_CODE = "ABORTED";
/** Shared conversation hosted incomplete tool calls terminal error code value. */
export const CONVERSATION_HOSTED_INCOMPLETE_TOOL_CALLS_TERMINAL_ERROR_CODE =
  "INCOMPLETE_TOOL_CALLS";

const DEFAULT_CONVERSATION_HOSTED_ABORTED_TERMINAL_ERROR_MESSAGE = "Chat stream aborted";
const DEFAULT_CONVERSATION_HOSTED_INCOMPLETE_TOOL_CALLS_TERMINAL_ERROR_MESSAGE =
  "Assistant completed before tool execution completed";
const EMPTY_RESPONSE_TERMINAL_ERROR_CODE = "EMPTY_RESPONSE";
const EMPTY_RESPONSE_TERMINAL_ERROR_MESSAGE = "Assistant completed without producing a response";

/**
 * Fixed user-facing errors for rejected control-plane requests. The response
 * body can carry problem detail meant for the runtime, never for users.
 */
function resolveControlPlaneTerminalError(
  error: unknown,
): { code: string; message: string } | null {
  if (error instanceof AppendConversationRunEventsError) {
    return {
      code: "RUN_EVENTS_APPEND_FAILED",
      message: "The run's progress could not be saved. Try again.",
    };
  }
  if (!(error instanceof ControlPlaneResponseError)) return null;
  return error.operation === FINALIZE_CANONICAL_RUN_OPERATION
    ? { code: "RUN_FINALIZE_FAILED", message: "The run could not be saved. Try again." }
    : {
      code: "CONTROL_PLANE_REQUEST_FAILED",
      message: "The run could not be completed. Try again.",
    };
}

/** Log-safe description of a rejected control-plane request. */
export interface ControlPlaneRejection {
  operation: string;
  status: number;
  problemType: string | null;
}

/**
 * Describes a rejected control-plane request for logs. The response body and
 * its problem detail are left out: they can carry text meant for neither users
 * nor logs.
 */
export function describeControlPlaneRejection(error: unknown): ControlPlaneRejection | null {
  if (error instanceof ControlPlaneResponseError) {
    return {
      operation: error.operation,
      status: error.responseStatus,
      problemType: error.problemType,
    };
  }
  if (error instanceof AppendConversationRunEventsError) {
    return {
      operation: "Append conversation run events",
      status: error.status,
      problemType: toSafeProblemType(error.slug),
    };
  }
  return null;
}

function isExecutorEmptyResponseError(error: unknown): boolean {
  try {
    return error instanceof ExecutorAgentError && error.code === EMPTY_RESPONSE_TERMINAL_ERROR_CODE;
  } catch {
    return false;
  }
}

/** Input payload for resolve conversation hosted terminal state. */
export interface ResolveConversationHostedTerminalStateInput {
  isAborted: boolean;
  hasIncompleteToolParts: boolean;
  abortedTerminalErrorMessage?: string;
  incompleteToolCallsTerminalErrorMessage?: string;
}

/** Public API contract for conversation hosted terminal state resolution. */
export type ConversationHostedTerminalStateResolution = Pick<
  ConversationHostedTerminalStateInput,
  "status" | "terminalErrorCode" | "terminalErrorMessage"
>;

/** State for resolve conversation hosted terminal. */
export function resolveConversationHostedTerminalState(
  input: ResolveConversationHostedTerminalStateInput,
): ConversationHostedTerminalStateResolution {
  if (input.isAborted) {
    return {
      status: "cancelled",
      terminalErrorCode: CONVERSATION_HOSTED_ABORTED_TERMINAL_ERROR_CODE,
      terminalErrorMessage: input.abortedTerminalErrorMessage ??
        DEFAULT_CONVERSATION_HOSTED_ABORTED_TERMINAL_ERROR_MESSAGE,
    };
  }

  if (input.hasIncompleteToolParts) {
    return {
      status: "failed",
      terminalErrorCode: CONVERSATION_HOSTED_INCOMPLETE_TOOL_CALLS_TERMINAL_ERROR_CODE,
      terminalErrorMessage: input.incompleteToolCallsTerminalErrorMessage ??
        DEFAULT_CONVERSATION_HOSTED_INCOMPLETE_TOOL_CALLS_TERMINAL_ERROR_MESSAGE,
    };
  }

  return { status: "completed" };
}

/** State for resolve conversation hosted stream error. */
export function resolveConversationHostedStreamErrorState(
  error: unknown,
): ConversationHostedTerminalStateResolution {
  if (isExecutorEmptyResponseError(error)) {
    return {
      status: "failed",
      terminalErrorCode: EMPTY_RESPONSE_TERMINAL_ERROR_CODE,
      terminalErrorMessage: EMPTY_RESPONSE_TERMINAL_ERROR_MESSAGE,
    };
  }
  if (error instanceof ExecutorAgentError && error.code === "AGENT_CONTEXT_WINDOW_EXCEEDED") {
    return {
      status: "failed",
      terminalErrorCode: "AGENT_CONTEXT_WINDOW_EXCEEDED",
      terminalErrorMessage: AGENT_CONTEXT_WINDOW_EXCEEDED.title,
    };
  }
  const controlPlaneError = resolveControlPlaneTerminalError(error);
  if (controlPlaneError) {
    return {
      status: "failed",
      terminalErrorCode: controlPlaneError.code,
      terminalErrorMessage: controlPlaneError.message,
    };
  }
  const knownProviderError = resolveKnownProviderTerminalError(error);
  return {
    status: "failed",
    terminalErrorCode: knownProviderError?.code ??
      CONVERSATION_HOSTED_STREAM_ERROR_TERMINAL_ERROR_CODE,
    terminalErrorMessage: knownProviderError?.message ??
      (error instanceof Error ? error.message : String(error)),
  };
}

/** Public API contract for conversation hosted terminal runtime adapter. */
export interface ConversationHostedTerminalRuntimeAdapter {
  terminal: Pick<
    ConversationHostedTerminalAdapter,
    "toTerminalState" | "finalizeRun" | "cancelRun" | "onTerminalState"
  >;
}

/** Options accepted by conversation hosted terminal state dispatch. */
export interface DispatchConversationHostedTerminalStateOptions {
  /**
   * Skip the durable run completion call while still reporting the terminal state
   * locally. Set only when the run is already known to be terminal server-side, so
   * completing it could never succeed.
   */
  skipDurableRunFinalization?: boolean;
}

/** State for dispatch conversation hosted terminal. */
export async function dispatchConversationHostedTerminalState(
  adapter: ConversationHostedTerminalRuntimeAdapter,
  state: ConversationHostedTerminalStateInput,
  options?: DispatchConversationHostedTerminalStateOptions,
): Promise<HostedLifecycleTerminalState> {
  const terminalState = adapter.terminal.toTerminalState(state);
  if (!options?.skipDurableRunFinalization) {
    if (terminalState.status === "cancelled") {
      await adapter.terminal.cancelRun(terminalState);
    } else {
      await adapter.terminal.finalizeRun(terminalState);
    }
  }
  await adapter.terminal.onTerminalState(terminalState);
  return terminalState;
}

/** State for dispatch conversation hosted stream error. */
export async function dispatchConversationHostedStreamErrorState(
  adapter: ConversationHostedTerminalRuntimeAdapter,
  error: unknown,
  options?: DispatchConversationHostedTerminalStateOptions,
): Promise<HostedLifecycleTerminalState> {
  return dispatchConversationHostedTerminalState(
    adapter,
    resolveConversationHostedStreamErrorState(error),
    options,
  );
}

/** Options accepted by create conversation hosted terminal adapter. */
export interface CreateConversationHostedTerminalAdapterOptions {
  /** Trusted exact-run finalizer that retains API terminal authority privately. */
  finalize?: BoundConversationAgentRunFinalizer;
  authToken: string;
  apiUrl: string;
  run: ConversationRunProjection | null;
  fallbackModelId: string;
  resolveProvider: (modelId: string) => string;
  onTerminalState?: (terminalState: HostedLifecycleTerminalState) => Promise<void> | void;
  /** Explicit trusted-host transport for durable terminal persistence. */
  fetch?: typeof globalThis.fetch;
}

/** Public API contract for conversation hosted terminal adapter. */
export interface ConversationHostedTerminalAdapter {
  toTerminalState: (state: ConversationHostedTerminalStateInput) => HostedLifecycleTerminalState;
  finalizeRun: (terminalState: HostedLifecycleTerminalState) => Promise<void>;
  cancelRun: (terminalState: HostedLifecycleTerminalState) => Promise<void>;
  onTerminalState: (terminalState: HostedLifecycleTerminalState) => Promise<void>;
  dispatch: (state: ConversationHostedTerminalStateInput) => Promise<HostedLifecycleTerminalState>;
}

type HostedLifecycleUsage = NonNullable<HostedLifecycleTerminalState["metadata"]>["usage"];

function buildConversationHostedLifecycleUsage(
  usage: HostedLifecycleUsage | undefined,
): HostedLifecycleUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.cacheCreation1hInputTokens !== undefined
      ? { cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens }
      : {}),
  };
}

function buildConversationAgentRunUsage(
  usage: HostedLifecycleUsage | undefined,
  usageCaptureStatus: NonNullable<HostedLifecycleTerminalState["metadata"]>["usageCaptureStatus"],
): ConversationAgentRunUsage | undefined {
  if (!usage && usageCaptureStatus === undefined) {
    return undefined;
  }

  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(usageCaptureStatus !== undefined ? { usageCaptureStatus } : {}),
  };
}

type HostedTerminalMetadata = NonNullable<HostedLifecycleTerminalState["metadata"]>;

/**
 * Billing fields carried through the terminal projection.
 *
 * They sit beside `usage` rather than inside it, matching the `ChatMessageMetadata`
 * the hosted finalizer passes in. This projection is a whitelist by design, so they
 * have to be named here to survive it -- and they have to survive it because the
 * hosted agent run span is finalized from the projected state
 * (src/agent/hosted/agent-run-lifecycle.ts). While they were dropped here, that span
 * could report tokens but never spend, no matter what the span's own types allowed.
 *
 * `usageCaptureStatus` is deliberately absent: it is projected separately below,
 * because it also gates whether a metadata block is emitted at all.
 */
const HOSTED_TERMINAL_BILLING_KEYS = [
  "billableInputTokens",
  "billableOutputTokens",
  "costUsd",
  "providerInputCostUsd",
  "providerOutputCostUsd",
  "providerCostUsd",
  "veryfrontInputChargeUsd",
  "veryfrontOutputChargeUsd",
  "veryfrontChargeUsd",
  "veryfrontBilledUsd",
  "costCredits",
  "costSource",
  "billingMode",
] as const satisfies readonly (keyof HostedTerminalMetadata)[];

type HostedTerminalBillingMetadata = Pick<
  HostedTerminalMetadata,
  typeof HOSTED_TERMINAL_BILLING_KEYS[number]
>;

function buildConversationHostedBillingMetadata(
  metadata: HostedLifecycleTerminalState["metadata"],
): HostedTerminalBillingMetadata {
  const billing: Record<string, unknown> = {};
  if (metadata) {
    for (const key of HOSTED_TERMINAL_BILLING_KEYS) {
      const value = metadata[key];
      if (value !== undefined) {
        billing[key] = value;
      }
    }
  }

  return billing as HostedTerminalBillingMetadata;
}

/** State for to conversation hosted terminal. */
export function toConversationHostedTerminalState(input: {
  fallbackModelId: string;
  state: ConversationHostedTerminalStateInput;
}): HostedLifecycleTerminalState {
  const modelId = input.state.metadata?.modelId ?? input.fallbackModelId;
  const usage = buildConversationHostedLifecycleUsage(input.state.metadata?.usage);
  const usageCaptureStatus = input.state.metadata?.usageCaptureStatus;
  const billing = buildConversationHostedBillingMetadata(input.state.metadata);
  const hasBilling = Object.keys(billing).length > 0;

  return {
    status: input.state.status,
    ...(input.state.output !== undefined ? { output: input.state.output } : {}),
    ...(modelId || usage || usageCaptureStatus || hasBilling
      ? {
        metadata: {
          ...(modelId ? { modelId } : {}),
          ...(usage ? { usage } : {}),
          ...billing,
          ...(usageCaptureStatus ? { usageCaptureStatus } : {}),
        },
      }
      : {}),
    ...(input.state.terminalErrorCode !== undefined
      ? { terminalErrorCode: input.state.terminalErrorCode }
      : {}),
    ...(input.state.terminalErrorMessage !== undefined
      ? { terminalErrorMessage: input.state.terminalErrorMessage }
      : {}),
  };
}

type HostedTerminalIdentityOptions = Omit<CreateConversationHostedTerminalAdapterOptions, "run"> & {
  run: Pick<ConversationRunProjection, "runId" | "conversationId"> | null;
};

/** Create conversation hosted terminal adapter. */
export function createConversationHostedTerminalAdapter(
  options: HostedTerminalIdentityOptions,
): ConversationHostedTerminalAdapter;
export function createConversationHostedTerminalAdapter(
  options: CreateConversationHostedTerminalAdapterOptions,
): ConversationHostedTerminalAdapter;
export function createConversationHostedTerminalAdapter(
  options: HostedTerminalIdentityOptions,
): ConversationHostedTerminalAdapter {
  let durableRunFinalized = false;

  const finalizeDurableRun = async (
    terminalState: HostedLifecycleTerminalState,
    status: HostedLifecycleTerminalState["status"],
  ): Promise<void> => {
    if (!options.run || durableRunFinalized) {
      return;
    }

    durableRunFinalized = true;
    const modelId = terminalState.metadata?.modelId ?? options.fallbackModelId;

    try {
      await requireBoundConversationAgentRunFinalizer(options.finalize)({
        authToken: options.authToken,
        apiUrl: options.apiUrl,
        conversationId: options.run.conversationId,
        runId: options.run.runId,
        status,
        output: terminalState.output,
        model: modelId,
        provider: options.resolveProvider(modelId),
        usage: buildConversationAgentRunUsage(
          terminalState.metadata?.usage,
          terminalState.metadata?.usageCaptureStatus,
        ),
        terminalErrorCode: terminalState.terminalErrorCode,
        terminalErrorMessage: terminalState.terminalErrorMessage,
        fetch: options.fetch,
      });
    } catch (error) {
      // Allow a later dispatch to retry; keeping the flag set on failure would
      // leave the durable run active forever with no way to complete it.
      durableRunFinalized = false;
      throw error;
    }
  };

  return {
    toTerminalState: (state) =>
      toConversationHostedTerminalState({
        fallbackModelId: options.fallbackModelId,
        state,
      }),
    finalizeRun: (terminalState) => finalizeDurableRun(terminalState, terminalState.status),
    cancelRun: (terminalState) => finalizeDurableRun(terminalState, "cancelled"),
    onTerminalState: async (terminalState) => {
      await options.onTerminalState?.(terminalState);
    },
    dispatch: async (state) => {
      const terminalState = toConversationHostedTerminalState({
        fallbackModelId: options.fallbackModelId,
        state,
      });

      if (terminalState.status === "cancelled") {
        await finalizeDurableRun(terminalState, "cancelled");
      } else {
        await finalizeDurableRun(terminalState, terminalState.status);
      }
      await options.onTerminalState?.(terminalState);
      return terminalState;
    },
  };
}
