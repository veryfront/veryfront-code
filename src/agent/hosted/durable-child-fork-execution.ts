import { ProjectChildObservationError } from "./project-child-run.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  getActiveHostedRunEventWriterCapability,
  hostedAcceptedChildEvidenceFromCapability,
  type HostedAcceptedTaskInputReceipt,
  HostedChildRunEventWriterTokenExchangeError,
  hostedRunCanResolveAcceptedChildInput,
  type HostedRunEventWriterCapability,
  persistHostedAcceptedTaskInput,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import {
  getHostedChildTaskInputResolver,
  withHostedChildTaskInputResolver,
} from "./accepted-child-input-scope.ts";
import { ACCEPTED_TASK_INPUT_EVENT_TYPE } from "./accepted-task-input.ts";
import {
  revokeHostedPlatformDependencies,
  runWithHostedPlatformDependencies,
} from "./platform-dependency-credential.ts";
import { boundChildResultTelemetry } from "../child-run/result-telemetry.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  hostedInheritedEventWriter,
  hostedInheritedTerminalReceipt,
  hostedTerminalRunFinalizer,
  transferHostedTerminalAuthority,
  withHostedInheritedLease,
} from "./terminal-credential.ts";
import type {
  ChildRunExecutionResult,
  ChildRunExecutionSnapshot,
} from "../child-run/execution-snapshot.ts";
import { defineSchema } from "#veryfront/schemas";
import { resolveKnownProviderTerminalError } from "../streaming/stream-outcome.ts";
import {
  buildChildRunResultSummary,
  type ChildRunResultMode,
  type ChildRunResultSummary,
} from "../child-run/result-summary.ts";
import {
  type ConversationRunTargets,
  resolveConversationRunTargets,
} from "../conversation/durable.ts";
import { type AgentTraceAttributes, buildInvokeAgentTraceAttributes } from "./trace-attributes.ts";
import { createConversationChildLifecycleAdapter } from "../conversation/hosted-lifecycle.ts";
import type { InvokeAgentChildRunProgressEvent } from "../child-run/invoke-agent-child-runs.ts";
import { bootstrapHostedChildRun } from "./child-bootstrap.ts";
import {
  runHostedChildExecutionLifecycle,
  shouldSkipHostedChildTerminalPersistence,
} from "./child-lifecycle.ts";
import {
  type HostedChildRunIdentifiers,
  HostedChildTerminalStateError,
  type HostedChildTerminalStatus,
} from "./child-status.ts";
import {
  buildHostedChildForkEffectivePrompt,
  type HostedChildForkToolInput,
  type HostedChildInvocationContext,
  withHostedChildInvocationContext,
} from "./child-tool-input.ts";
import { isChildRunAbortError, throwIfChildRunAborted } from "../child-run/execution-support.ts";
import {
  type HostedProjectReferenceResolver,
  requireConfirmedHostedProjectReference,
  resolveHostedProjectReference,
} from "./project-reference-resolver.ts";

const CHILD_RUN_FINALIZATION_ERROR = "Unable to finalize durable child run after setup failure";

/** Sanitized failure raised when setup-failure finalization itself cannot be persisted. */
export class HostedChildRunFinalizationError extends Error {
  constructor() {
    super(CHILD_RUN_FINALIZATION_ERROR);
    this.name = "HostedChildRunFinalizationError";
  }
}

/** Options accepted by hosted durable child execution. */
export type HostedDurableChildExecutionOptions = {
  abortSignal?: AbortSignal;
  durableChildRun?: HostedChildRunIdentifiers;
};

/** Result returned from hosted durable child invoke. */
export type HostedDurableChildInvokeResult = {
  ok: boolean;
  status: "completed" | "failed";
  text?: string;
  error?: string;
  summary?: ChildRunResultSummary;
  steps?: number;
  toolCalls?: ChildRunExecutionSnapshot["toolCalls"];
  toolResults?: ChildRunExecutionSnapshot["toolResults"];
  toolTelemetryOmitted?: ChildRunExecutionSnapshot["toolTelemetryOmitted"];
  usage?: ChildRunExecutionSnapshot["usage"];
  durationMs?: ChildRunExecutionSnapshot["durationMs"];
  childConversationId?: string | null;
  childRunId?: string | null;
  /** Canonical Run UUID used by the Runs REST API, when provided by admission. */
  childCanonicalRunId?: string | null;
  childMessageId?: string | null;
  sourceTargetKind?: ConversationRunTargets["sourceTargetKind"];
  runtimeTargetKind?: ConversationRunTargets["runtimeTargetKind"];
  terminalErrorCode: string | null;
  terminalErrorMessage: string | null;
};

/**
 * Published contract for the `invoke_agent` tool result this module writes.
 *
 * Split by status rather than flattened: a `completed` envelope must carry the
 * child identifiers, because a consumer reading it back has no other way to
 * locate the child run. A terminal envelope may omit them, since a setup failure
 * can happen before the child exists. Flattening the two would let a completed
 * result lose an identifier while conformance tests stayed green.
 *
 * Deliberately permissive about extra run telemetry it does not name: this pins
 * the fields consumers depend on, and closing the shape would make any additive
 * change here a cross-repo deploy-order problem.
 */
export const getHostedDurableChildInvokeResultSchema = defineSchema((v) => {
  const base = v.object({
    ok: v.boolean(),
    text: v.string().optional(),
    error: v.string().optional(),
    summary: v.object({ text: v.string() }).passthrough().optional(),
    steps: v.number().optional(),
    toolCalls: v.array(v.unknown()).optional(),
    toolResults: v.array(v.unknown()).optional(),
    toolTelemetryOmitted: v.object({ calls: v.number(), results: v.number() }).optional(),
    usage: v.record(v.string(), v.unknown()).optional(),
    durationMs: v.number().optional(),
    childCanonicalRunId: v.string().uuid().nullable().optional(),
    sourceTargetKind: v.string().nullable().optional(),
    runtimeTargetKind: v.string().nullable().optional(),
    terminalErrorCode: v.string().nullable(),
    terminalErrorMessage: v.string().nullable(),
  });

  return v.discriminatedUnion("status", [
    base.extend({
      status: v.literal("completed"),
      childConversationId: v.string(),
      childRunId: v.string(),
      childMessageId: v.string(),
    }).passthrough(),
    base.extend({
      status: v.literal("failed"),
      childConversationId: v.string().nullable().optional(),
      childRunId: v.string().nullable().optional(),
      childMessageId: v.string().nullable().optional(),
    }).passthrough(),
  ]);
});

/** Input payload for build hosted durable child invoke failure result. */
export type BuildHostedDurableChildInvokeFailureResultInput = {
  terminalErrorCode: string;
  terminalErrorMessage: string;
  targets?: ConversationRunTargets;
  childConversationId?: string | null;
  childRunId?: string | null;
  /** Canonical Run UUID used by the Runs REST API, when provided by admission. */
  childCanonicalRunId?: string | null;
  childMessageId?: string | null;
};

/** Public API contract for hosted durable child success. */
export type HostedDurableChildSuccess<TLocalResult extends ChildRunExecutionResult> = {
  result: TLocalResult;
  snapshot: ChildRunExecutionSnapshot;
  identifiers: HostedChildRunIdentifiers;
  targets: ConversationRunTargets;
};

/** Options accepted when building hosted durable child invoke success results. */
export type HostedDurableChildInvokeSuccessResultOptions = {
  resultMode?: ChildRunResultMode;
};

/** Public API contract for hosted durable child terminal failure. */
export type HostedDurableChildTerminalFailure = {
  status: HostedChildTerminalStatus;
  identifiers: HostedChildRunIdentifiers;
  targets: ConversationRunTargets;
  terminalErrorCode: string;
  terminalErrorMessage: string;
};

/** Public API contract for hosted durable child setup failure. */
export type HostedDurableChildSetupFailure = {
  childCanonicalRunId?: string | null;
  targets: ConversationRunTargets;
  childConversationId: string | null;
  childRunId: string | null;
  childMessageId: string | null;
  terminalErrorCode: string;
  terminalErrorMessage: string;
};

/** Input payload for hosted durable child invoke trace. */
export type HostedDurableChildInvokeTraceInput = Parameters<
  typeof buildInvokeAgentTraceAttributes
>[0];

/** Public API contract for hosted durable child invoke trace base. */
export type HostedDurableChildInvokeTraceBase = Pick<
  HostedDurableChildInvokeTraceInput,
  "conversationId" | "projectId" | "runId" | "toolCallId" | "childAgentId"
>;

/** Public API contract for hosted durable child invoke trace overrides. */
export type HostedDurableChildInvokeTraceOverrides = Partial<
  Omit<HostedDurableChildInvokeTraceInput, keyof HostedDurableChildInvokeTraceBase>
>;

/** Public API contract for hosted durable child invoke trace recorder. */
export type HostedDurableChildInvokeTraceRecorder = ReturnType<
  typeof createHostedDurableChildInvokeTraceRecorder
>;

/** Public API contract for hosted local child invoke trace recorder. */
export type HostedLocalChildInvokeTraceRecorder = {
  recordLocalResult<TLocalResult extends ChildRunExecutionResult>(
    result: TLocalResult,
  ): TLocalResult;
  recordLocalFailure(errorMessage: string): void;
};

/** Input payload for execute hosted local child invoke. */
export type ExecuteHostedLocalChildInvokeInput = {
  forkInput: Pick<HostedChildForkToolInput, "description">;
  abortSignal?: AbortSignal;
  traceRecorder: HostedLocalChildInvokeTraceRecorder;
  execute: () => Promise<ChildRunExecutionResult> | ChildRunExecutionResult;
  getExecutionSnapshot?: () => ChildRunExecutionSnapshot | null;
  resultMode?: ChildRunResultMode;
  filterErrorMessage?: (message: string) => string;
  isAbortError?: (error: unknown) => boolean;
};

function buildHostedChildResultSummaryForMode(input: {
  result: ChildRunExecutionResult;
  snapshot: ChildRunExecutionSnapshot | null;
  resultMode?: ChildRunResultMode;
}): ChildRunResultSummary {
  if (input.snapshot?.fullResultText !== null && input.snapshot?.fullResultText !== undefined) {
    return buildChildRunResultSummary(input.snapshot.fullResultText, {
      mode: input.resultMode,
    });
  }

  return input.result.success
    ? input.result.summary
    : buildChildRunResultSummary(input.result.error);
}

/** Result returned from build hosted durable child invoke failure. */
export function buildHostedDurableChildInvokeFailureResult(
  input: BuildHostedDurableChildInvokeFailureResultInput,
): HostedDurableChildInvokeResult {
  const failureText = `invoke_agent failed: ${input.terminalErrorMessage}`;

  return {
    ok: false,
    status: "failed",
    text: failureText,
    summary: buildChildRunResultSummary(failureText),
    ...(input.childConversationId ? { childConversationId: input.childConversationId } : {}),
    ...(input.childRunId ? { childRunId: input.childRunId } : {}),
    ...(input.childCanonicalRunId ? { childCanonicalRunId: input.childCanonicalRunId } : {}),
    ...(input.childMessageId ? { childMessageId: input.childMessageId } : {}),
    ...(input.targets
      ? {
        sourceTargetKind: input.targets.sourceTargetKind,
        runtimeTargetKind: input.targets.runtimeTargetKind,
      }
      : {}),
    terminalErrorCode: input.terminalErrorCode,
    terminalErrorMessage: input.terminalErrorMessage,
  };
}

/** Result returned from build hosted durable child invoke terminal failure. */
export function buildHostedDurableChildInvokeTerminalFailureResult(
  input: HostedDurableChildTerminalFailure,
): HostedDurableChildInvokeResult {
  return buildHostedDurableChildInvokeFailureResult({
    terminalErrorCode: input.terminalErrorCode,
    terminalErrorMessage: input.terminalErrorMessage,
    targets: input.targets,
    childConversationId: input.identifiers.childConversationId,
    childRunId: input.identifiers.childRunId,
    ...(input.identifiers.childCanonicalRunId
      ? { childCanonicalRunId: input.identifiers.childCanonicalRunId }
      : {}),
    childMessageId: input.identifiers.childMessageId,
  });
}

/** Result returned from build hosted durable child invoke success. */
export function buildHostedDurableChildInvokeSuccessResult<
  TLocalResult extends ChildRunExecutionResult,
>(
  input: HostedDurableChildSuccess<TLocalResult>,
  options: HostedDurableChildInvokeSuccessResultOptions = {},
): HostedDurableChildInvokeResult {
  const summary = buildHostedChildResultSummaryForMode({
    result: input.result,
    snapshot: input.snapshot,
    resultMode: options.resultMode,
  });
  const terminalError = input.snapshot.success || input.snapshot.terminalErrorCode !== undefined
    ? null
    : resolveKnownProviderTerminalError(input.snapshot.error);

  return boundChildResultTelemetry({
    ok: input.snapshot.success,
    status: input.snapshot.success ? "completed" as const : "failed" as const,
    ...(summary
      ? {
        text: summary.text,
        summary,
      }
      : {}),
    ...(input.snapshot.success ? {} : { error: input.snapshot.error ?? "invoke_agent failed" }),
    steps: input.snapshot.steps,
    toolCalls: input.snapshot.toolCalls,
    toolResults: input.snapshot.toolResults,
    ...(input.snapshot.toolTelemetryOmitted
      ? { toolTelemetryOmitted: input.snapshot.toolTelemetryOmitted }
      : {}),
    ...(input.snapshot.usage === undefined ? {} : { usage: input.snapshot.usage }),
    durationMs: input.snapshot.durationMs,
    childConversationId: input.identifiers.childConversationId,
    childRunId: input.identifiers.childRunId,
    ...(input.identifiers.childCanonicalRunId
      ? { childCanonicalRunId: input.identifiers.childCanonicalRunId }
      : {}),
    childMessageId: input.identifiers.childMessageId,
    sourceTargetKind: input.targets.sourceTargetKind,
    runtimeTargetKind: input.targets.runtimeTargetKind,
    terminalErrorCode: input.snapshot.success
      ? null
      : input.snapshot.terminalErrorCode ?? terminalError?.code ?? "INVOKE_AGENT_FAILED",
    terminalErrorMessage: input.snapshot.success
      ? null
      : terminalError?.message ?? input.snapshot.error,
  });
}

/** Create hosted durable child invoke trace recorder. */
export function createHostedDurableChildInvokeTraceRecorder(input: {
  traceBase: HostedDurableChildInvokeTraceBase;
  setTraceAttributes: (attributes: AgentTraceAttributes) => void;
  executionFailedCode: string;
}) {
  function annotate(overrides: HostedDurableChildInvokeTraceOverrides = {}): void {
    input.setTraceAttributes(
      buildInvokeAgentTraceAttributes({
        ...input.traceBase,
        ...overrides,
      }),
    );
  }

  return {
    annotate,
    recordLocalResult<TLocalResult extends ChildRunExecutionResult>(
      result: TLocalResult,
    ): TLocalResult {
      annotate({
        status: result.success ? "completed" : "failed",
        usage: result.usage,
        terminalErrorCode: result.success
          ? null
          : result.terminalErrorCode ?? input.executionFailedCode,
        terminalErrorMessage: result.success ? null : result.error,
      });

      return result;
    },
    recordLocalFailure(errorMessage: string): void {
      annotate({
        status: "failed",
        terminalErrorCode: input.executionFailedCode,
        terminalErrorMessage: errorMessage,
      });
    },
    recordSetupFailure(
      failure: HostedDurableChildSetupFailure,
    ): HostedDurableChildInvokeResult {
      annotate({
        childConversationId: failure.childConversationId,
        childRunId: failure.childRunId,
        childMessageId: failure.childMessageId,
        sourceTargetKind: failure.targets.sourceTargetKind,
        runtimeTargetKind: failure.targets.runtimeTargetKind,
        targetEnvironmentId: failure.targets.targetEnvironmentId,
        targetBranchId: failure.targets.targetBranchId,
        status: "failed",
        terminalErrorCode: failure.terminalErrorCode,
        terminalErrorMessage: failure.terminalErrorMessage,
      });

      return buildHostedDurableChildInvokeFailureResult({
        terminalErrorCode: failure.terminalErrorCode,
        terminalErrorMessage: failure.terminalErrorMessage,
        targets: failure.targets,
        childConversationId: failure.childConversationId,
        childRunId: failure.childRunId,
        ...(failure.childCanonicalRunId
          ? { childCanonicalRunId: failure.childCanonicalRunId }
          : {}),
        childMessageId: failure.childMessageId,
      });
    },
    recordTerminalFailure(
      failure: HostedDurableChildTerminalFailure,
    ): HostedDurableChildInvokeResult {
      annotate({
        childConversationId: failure.identifiers.childConversationId,
        childRunId: failure.identifiers.childRunId,
        childMessageId: failure.identifiers.childMessageId,
        sourceTargetKind: failure.targets.sourceTargetKind,
        runtimeTargetKind: failure.targets.runtimeTargetKind,
        targetEnvironmentId: failure.targets.targetEnvironmentId,
        targetBranchId: failure.targets.targetBranchId,
        status: "failed",
        terminalErrorCode: failure.terminalErrorCode,
        terminalErrorMessage: failure.terminalErrorMessage,
      });

      return buildHostedDurableChildInvokeTerminalFailureResult(failure);
    },
    recordSuccess<TLocalResult extends ChildRunExecutionResult>(
      success: HostedDurableChildSuccess<TLocalResult>,
      options: HostedDurableChildInvokeSuccessResultOptions = {},
    ): HostedDurableChildInvokeResult {
      annotate({
        childConversationId: success.identifiers.childConversationId,
        childRunId: success.identifiers.childRunId,
        childMessageId: success.identifiers.childMessageId,
        sourceTargetKind: success.targets.sourceTargetKind,
        runtimeTargetKind: success.targets.runtimeTargetKind,
        targetEnvironmentId: success.targets.targetEnvironmentId,
        targetBranchId: success.targets.targetBranchId,
        status: success.snapshot.success ? "completed" : "failed",
        usage: success.snapshot.usage,
        terminalErrorCode: success.snapshot.success
          ? null
          : success.snapshot.terminalErrorCode ?? input.executionFailedCode,
        terminalErrorMessage: success.snapshot.success ? null : success.snapshot.error,
      });

      return buildHostedDurableChildInvokeSuccessResult(success, options);
    },
  };
}

/** Execute hosted local child invoke. */
export async function executeHostedLocalChildInvoke(
  input: ExecuteHostedLocalChildInvokeInput,
): Promise<ChildRunExecutionResult> {
  try {
    const result = await input.execute();
    const recordedResult = input.traceRecorder.recordLocalResult(
      !result.success && input.filterErrorMessage
        ? { ...result, error: input.filterErrorMessage(result.error) }
        : result,
    );

    if (input.resultMode !== "full" || !recordedResult.success) {
      return recordedResult;
    }

    return {
      ...recordedResult,
      summary: buildHostedChildResultSummaryForMode({
        result: recordedResult,
        snapshot: input.getExecutionSnapshot?.() ?? null,
        resultMode: input.resultMode,
      }),
    };
  } catch (error) {
    const isAbortError = input.isAbortError ?? isChildRunAbortError;
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (isAbortError(error) && (input.abortSignal?.aborted || errorMessage === "Aborted")) {
      throw error;
    }

    const message = input.filterErrorMessage?.(errorMessage) ?? errorMessage;
    input.traceRecorder.recordLocalFailure(message);

    return {
      success: false,
      description: input.forkInput.description,
      error: message,
      steps: 0,
      toolCalls: [],
      toolResults: [],
      durationMs: 0,
    };
  }
}

/** Context for hosted durable child bootstrap. */
export type HostedDurableChildBootstrapContext = {
  parentConversationId: string;
  parentRunId: string;
  parentMessageId: string;
  targets: ConversationRunTargets;
  resolvedModel: string;
  provider: string;
};

/** Public API contract for hosted durable child bootstrap callbacks. */
export type HostedDurableChildBootstrapCallbacks = {
  runBootstrap?: <T>(operation: () => Promise<T>) => Promise<T>;
  onBootstrapStart?: (input: HostedDurableChildBootstrapContext) => Promise<void> | void;
  onBootstrapComplete?: (
    input: HostedDurableChildBootstrapContext & { identifiers: HostedChildRunIdentifiers },
  ) => Promise<void> | void;
  onBootstrapError?: (input: {
    error: unknown;
    parentConversationId: string;
    toolCallId: string;
  }) => Promise<void> | void;
};

/** Public API contract for hosted durable child runtime dependencies. */
export type HostedDurableChildRuntimeDependencies = {
  bootstrapChildRun?: typeof bootstrapHostedChildRun;
  createLifecycleAdapter?: typeof createConversationChildLifecycleAdapter;
  runLifecycle?: typeof runHostedChildExecutionLifecycle;
  shouldSkipTerminalPersistence?: typeof shouldSkipHostedChildTerminalPersistence;
};

/**
 * Input for bootstrapping and executing a hosted durable child fork.
 * `runEventWriterCapability` carries exact-parent authority; this helper mints
 * the exact-child capability only after the child run is persisted.
 */
export type ExecuteHostedDurableChildForkInput<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
> = {
  authToken: string;
  apiUrl: string;
  /** Opaque exact-parent authority used only to mint this invocation's child writer. */
  runEventWriterCapability?: HostedRunEventWriterCapability;
  acceptedTaskInputReceipt?: HostedAcceptedTaskInputReceipt;
  rootRunId?: string;
  forkInput: HostedChildForkToolInput;
  executionOptions: {
    toolCallId: string;
    abortSignal?: AbortSignal;
  };
  childAgentId: string;
  runProjectId?: string | null;
  parentConversationId?: string;
  parentRunId?: string;
  parentMessageId?: string;
  trustedInvocationContext?: HostedChildInvocationContext;
  getProjectId: () => string | null | undefined;
  getRuntimeTargetKind?: () => ConversationRunTargets["runtimeTargetKind"] | undefined;
  getRuntimeTargetEnvironmentId?: () => string | null | undefined;
  getBranchId?: () => string | null | undefined;
  getContextModel?: () => string | undefined;
  resolveProjectReference?: HostedProjectReferenceResolver;
  defaultModel: string;
  resolveModelId: (model: string) => string;
  resolveProvider: (modelId: string) => string;
  onRequestedProjectId?: (projectId: string, projectSlug?: string) => Promise<void> | void;
  publishParentRunEvents?: (events: InvokeAgentChildRunProgressEvent[]) => Promise<void> | void;
  contextUnavailableMessage: string;
  setupFailedCode: string;
  executionFailedCode: string;
  executeLocal: (
    options?: HostedDurableChildExecutionOptions,
  ) => Promise<TLocalResult> | TLocalResult;
  getExecutionSnapshot: () => ChildRunExecutionSnapshot | null;
  getErrorMessageFilters?: () => {
    filterPersistedErrorMessage?: (message: string) => string;
    filterReportedErrorMessage?: (message: string) => string;
  };
  /**
   * Resolves mutable execution inputs (such as a saved agent definition) only
   * after admission found no terminal outcome to replay, so a retry of a
   * finished child replays its receipt even if that definition changed since.
   * A rejection finalizes the admitted child as failed with the given code.
   */
  prepareAdmittedExecution?: () => Promise<HostedDurableChildAdmittedPreparation>;
  buildContextUnavailableResult: (message: string) => TResult;
  buildSetupFailureResult: (failure: HostedDurableChildSetupFailure) => TResult;
  buildTerminalFailureResult: (failure: HostedDurableChildTerminalFailure) => TResult;
  buildReplayedFailureResult?: (failure: HostedDurableChildTerminalFailure) => TResult;
  buildSuccessResult: (success: HostedDurableChildSuccess<TLocalResult>) => TResult;
  buildReplayedSuccessResult?: (
    success: HostedDurableChildSuccess<ChildRunExecutionResult>,
  ) => TResult;
  onLifecycleError?: (error: unknown) => Promise<void> | void;
  onLifecycleFinalized?: (input: {
    identifiers: HostedChildRunIdentifiers;
    status: "completed";
  }) => Promise<void> | void;
  bootstrap?: HostedDurableChildBootstrapCallbacks;
  runtime?: HostedDurableChildRuntimeDependencies;
};

/** Outcome of resolving execution inputs for an admitted, non-terminal child. */
export type HostedDurableChildAdmittedPreparation =
  | { forkInput: HostedChildForkToolInput }
  | { terminalErrorCode: string; terminalErrorMessage: string };

function getBranchId(input: {
  getBranchId?: () => string | null | undefined;
}): string | null | undefined {
  return input.getBranchId?.();
}

function getRuntimeTargetKind(input: {
  getRuntimeTargetKind?: () => ConversationRunTargets["runtimeTargetKind"] | undefined;
}): ConversationRunTargets["runtimeTargetKind"] | undefined {
  return input.getRuntimeTargetKind?.();
}

function getRuntimeTargetEnvironmentId(input: {
  getRuntimeTargetEnvironmentId?: () => string | null | undefined;
}): string | null | undefined {
  return input.getRuntimeTargetEnvironmentId?.();
}

function resolveContextModel(input: {
  forkInput: HostedChildForkToolInput;
  getContextModel?: () => string | undefined;
  defaultModel: string;
}): string {
  return input.forkInput.model || input.getContextModel?.() || input.defaultModel;
}

async function defaultRunBootstrap<T>(operation: () => Promise<T>): Promise<T> {
  return operation();
}

function getRequestedProjectReference(forkInput: HostedChildForkToolInput): string | null {
  return forkInput.project_reference ?? null;
}

function getChildRunProjectId(input: {
  forkInput: HostedChildForkToolInput;
  runProjectId?: string | null;
  getProjectId: () => string | null | undefined;
}): string | null | undefined {
  if (getRequestedProjectReference(input.forkInput)) return input.getProjectId() ?? undefined;
  if (input.runProjectId !== undefined) return input.runProjectId;
  return input.getProjectId() ?? undefined;
}

async function prepareHostedDurableChildBootstrapContext<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult> & {
    parentConversationId: string;
    parentRunId: string;
    parentMessageId: string;
  },
): Promise<HostedDurableChildBootstrapContext> {
  const requestedProjectReference = getRequestedProjectReference(input.forkInput);
  if (requestedProjectReference) {
    const resolver = input.resolveProjectReference ?? resolveHostedProjectReference;
    const resolution = await resolver({
      projectReference: requestedProjectReference,
      authToken: input.authToken,
      apiUrl: input.apiUrl,
      abortSignal: input.executionOptions.abortSignal,
    });
    const resolvedProject = requireConfirmedHostedProjectReference(
      resolution,
      requestedProjectReference,
    );
    await input.onRequestedProjectId?.(
      resolvedProject.projectId,
      resolvedProject.projectSlug,
    );
  }

  const targets = resolveConversationRunTargets({
    projectId: input.getProjectId() ?? null,
    runtimeTargetKind: getRuntimeTargetKind(input) ?? null,
    environmentId: getRuntimeTargetEnvironmentId(input) ?? null,
    branchId: getBranchId(input) ?? null,
  });
  const resolvedModel = input.resolveModelId(resolveContextModel(input));

  return {
    parentConversationId: input.parentConversationId,
    parentRunId: input.parentRunId,
    parentMessageId: input.parentMessageId,
    targets,
    resolvedModel,
    provider: input.resolveProvider(resolvedModel),
  };
}

async function bootstrapHostedDurableChildFork<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult> & {
    bootstrapContext: HostedDurableChildBootstrapContext;
  },
): Promise<HostedChildRunIdentifiers> {
  const runBootstrap = input.bootstrap?.runBootstrap ?? defaultRunBootstrap;

  return runBootstrap(async () => {
    await input.bootstrap?.onBootstrapStart?.(input.bootstrapContext);
    const forkInput = withHostedChildInvocationContext(input.forkInput, {
      parentConversationId: input.bootstrapContext.parentConversationId,
      conversationId: input.bootstrapContext.parentConversationId,
      parentRunId: input.bootstrapContext.parentRunId,
      parentMessageId: input.bootstrapContext.parentMessageId,
      toolCallId: input.executionOptions.toolCallId,
      trustedInvocationContext: input.trustedInvocationContext,
    });

    const bootstrapChildRun = input.runtime?.bootstrapChildRun ?? bootstrapHostedChildRun;
    const run = await bootstrapChildRun({
      runEventWriterCapability: input.runEventWriterCapability,
      acceptedTaskInputReceipt: input.acceptedTaskInputReceipt,
      authToken: input.authToken,
      apiUrl: input.apiUrl,
      ensureProjectId: input.getProjectId() ?? undefined,
      runProjectId: getChildRunProjectId(input),
      parentConversationId: input.bootstrapContext.parentConversationId,
      parentRunId: input.bootstrapContext.parentRunId,
      parentMessageId: input.bootstrapContext.parentMessageId,
      spawnedFromToolCallId: input.executionOptions.toolCallId,
      description: forkInput.description,
      prompt: buildHostedChildForkEffectivePrompt({
        description: forkInput.description,
        prompt: forkInput.prompt,
        context: forkInput.context,
        runId: input.executionOptions.toolCallId,
      }),
      agentId: input.childAgentId,
      runtimeTargetKind: getRuntimeTargetKind(input),
      runtimeTargetEnvironmentId: getRuntimeTargetEnvironmentId(input),
      branchId: getBranchId(input),
    });
    const identifiers: HostedChildRunIdentifiers = {
      ...(run.childCanonicalRunId ? { childCanonicalRunId: run.childCanonicalRunId } : {}),
      ...(run.status === "completed" || run.status === "failed" || run.status === "cancelled"
        ? { status: run.status }
        : {}),
      childConversationId: run.childConversationId,
      childRunId: run.childRunId,
      childMessageId: run.childMessageId,
      latestEventId: run.latestEventId,
      latestExternalEventSequence: run.latestExternalEventSequence,
    };

    transferHostedTerminalAuthority(run, identifiers);
    await input.bootstrap?.onBootstrapComplete?.({
      ...input.bootstrapContext,
      identifiers,
    });

    return identifiers;
  });
}

async function executeHostedDurableChildLifecycle<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult> & {
    bootstrapContext: HostedDurableChildBootstrapContext;
    identifiers: HostedChildRunIdentifiers;
    childRunEventWriterCapability: HostedRunEventWriterCapability;
  },
): Promise<TResult> {
  const { bootstrapContext, identifiers } = input;
  const { targets } = bootstrapContext;
  const lifecycleAdapter = createDurableChildLifecycleAdapter(input);

  const runLifecycle = input.runtime?.runLifecycle ?? runHostedChildExecutionLifecycle;
  const skipTerminalPersistence = input.runtime?.shouldSkipTerminalPersistence ??
    shouldSkipHostedChildTerminalPersistence;
  const lifecycleResult = await runLifecycle({
    adapter: lifecycleAdapter,
    executionFailedCode: input.executionFailedCode,
    abortSignal: input.executionOptions.abortSignal,
    execute: () =>
      runWithHostedRunEventWriterCapability(
        input.childRunEventWriterCapability,
        () =>
          withHostedInheritedLease(
            identifiers,
            async (abortSignal) => {
              const onAbort = () => revokeHostedPlatformDependencies(identifiers);
              abortSignal?.addEventListener("abort", onAbort, { once: true });
              try {
                abortSignal?.throwIfAborted();
                return await runWithHostedPlatformDependencies(
                  identifiers,
                  async () =>
                    await input.executeLocal({ durableChildRun: identifiers, abortSignal }),
                );
              } finally {
                revokeHostedPlatformDependencies(identifiers);
                abortSignal?.removeEventListener("abort", onAbort);
              }
            },
            input.executionOptions.abortSignal,
          ),
      ),
    getExecutionSnapshot: input.getExecutionSnapshot,
    onLifecycleError: input.onLifecycleError,
    skipTerminalPersistence,
    ...input.getErrorMessageFilters?.(),
  });

  if (lifecycleResult.status !== "completed") {
    if (
      lifecycleResult.status === "cancelled" &&
      !(lifecycleResult.error instanceof HostedChildTerminalStateError)
    ) {
      throw lifecycleResult.error;
    }

    return input.buildTerminalFailureResult({
      status: lifecycleResult.terminalState.status,
      identifiers,
      targets,
      terminalErrorCode: lifecycleResult.terminalState.terminalErrorCode ??
        input.executionFailedCode,
      terminalErrorMessage: lifecycleResult.terminalState.terminalErrorMessage ?? "Unknown error",
    });
  }

  await input.onLifecycleFinalized?.({
    identifiers,
    status: lifecycleResult.status,
  });

  return input.buildSuccessResult({
    result: lifecycleResult.result,
    snapshot: lifecycleResult.snapshot,
    identifiers,
    targets,
  });
}

function createDurableChildLifecycleAdapter<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult> & {
    bootstrapContext: HostedDurableChildBootstrapContext;
    identifiers: HostedChildRunIdentifiers;
  },
) {
  const { bootstrapContext, identifiers } = input;
  const { targets } = bootstrapContext;
  const createLifecycleAdapter = input.runtime?.createLifecycleAdapter ??
    createConversationChildLifecycleAdapter;

  const terminalDescriptor = { runId: identifiers.childRunId };
  transferHostedTerminalAuthority(identifiers, terminalDescriptor);
  return createLifecycleAdapter({
    finalize: hostedTerminalRunFinalizer(terminalDescriptor),
    authToken: input.authToken,
    apiUrl: input.apiUrl,
    parentConversationId: bootstrapContext.parentConversationId,
    parentRunId: bootstrapContext.parentRunId,
    projectId: input.getProjectId(),
    publishParentRunEvents: input.publishParentRunEvents,
    progress: {
      toolCallId: input.executionOptions.toolCallId,
      childAgentId: input.childAgentId,
      childConversationId: identifiers.childConversationId,
      childRunId: identifiers.childRunId,
      ...(identifiers.childCanonicalRunId !== undefined
        ? { childCanonicalRunId: identifiers.childCanonicalRunId }
        : {}),
      childMessageId: identifiers.childMessageId,
      description: input.forkInput.description,
      sourceTargetKind: targets.sourceTargetKind,
      runtimeTargetKind: targets.runtimeTargetKind,
      targetEnvironmentId: targets.targetEnvironmentId,
      targetBranchId: targets.targetBranchId,
    },
    model: bootstrapContext.resolvedModel,
    provider: bootstrapContext.provider,
  });
}

/** Report an observability callback failure without changing durable setup control flow. */
async function notifyBootstrapError(
  callbacks: {
    onBootstrapError?: HostedDurableChildBootstrapCallbacks["onBootstrapError"];
    onCallbackError?: (error: unknown) => Promise<void> | void;
  },
  payload: { error: unknown; parentConversationId: string; toolCallId: string },
): Promise<void> {
  try {
    await callbacks.onBootstrapError?.(payload);
  } catch (callbackError) {
    try {
      await callbacks.onCallbackError?.(callbackError);
    } catch {
      // Observability must not alter durable setup or terminal persistence.
    }
  }
}

const inheritedExecutions = createPrivateWeakStore<object, Map<string, Promise<unknown>>>();

type AcceptedInvocationInput = {
  projectId: string;
  rootRunId: string | undefined;
  parentRunId: string;
  targetAgentId: string;
  receipt: Promise<HostedAcceptedTaskInputReceipt>;
};
const acceptedInvocationInputs = createPrivateWeakStore<
  object,
  Map<string, AcceptedInvocationInput>
>();
const freezeInputScope = Object.freeze;

function matchesAcceptedInvocationScope<TResult, TLocalResult extends ChildRunExecutionResult>(
  retained: AcceptedInvocationInput,
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  projectId: string,
): boolean {
  return retained.projectId === projectId && retained.parentRunId === input.parentRunId &&
    retained.rootRunId === input.rootRunId && retained.targetAgentId === input.childAgentId;
}

function replayedChildOutputText(output: unknown): string | null {
  if (typeof output === "string") return output;
  if (output === null) return null;
  return JSON.stringify(output);
}

function childWriterSetupFailureClassification<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  error: unknown,
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
) {
  if (error instanceof HostedChildRunEventWriterTokenExchangeError) return error.classification;
  return input.executionOptions.abortSignal?.aborted ? "aborted" : "failed";
}

function assertAcceptedInvocationScope<TResult, TLocalResult extends ChildRunExecutionResult>(
  retained: AcceptedInvocationInput,
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  projectId: string,
): void {
  if (!matchesAcceptedInvocationScope(retained, input, projectId)) {
    throw new Error("Accepted child input invocation scope changed");
  }
}

function assertAcceptedInvocationReceipt<TResult, TLocalResult extends ChildRunExecutionResult>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  receipt: HostedAcceptedTaskInputReceipt,
): void {
  if (input.acceptedTaskInputReceipt !== undefined && input.acceptedTaskInputReceipt !== receipt) {
    throw new Error("Accepted child input invocation scope changed");
  }
}

async function prepareAcceptedInvocationInput<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  capability: HostedRunEventWriterCapability | undefined,
  key: string,
  resolver: ReturnType<typeof getHostedChildTaskInputResolver>,
): Promise<ExecuteHostedDurableChildForkInput<TResult, TLocalResult>> {
  const retained = capability ? acceptedInvocationInputs.get(capability)?.get(key) : undefined;
  if (retained === undefined && (!resolver || input.acceptedTaskInputReceipt !== undefined)) {
    return input;
  }
  const projectId = getChildRunProjectId(input);
  if (!projectId || !input.parentRunId) {
    if (retained !== undefined) throw new Error("Accepted child input invocation scope changed");
    return input;
  }
  if (retained !== undefined) {
    assertAcceptedInvocationScope(retained, input, projectId);
    const receipt = await retained.receipt;
    assertAcceptedInvocationReceipt(input, receipt);
    return { ...input, acceptedTaskInputReceipt: receipt };
  }
  if (!hostedRunCanResolveAcceptedChildInput(capability, input.parentRunId, projectId)) {
    return input;
  }
  const accepted = await resolver!(freezeInputScope({
    projectId,
    rootRunId: input.rootRunId,
    parentRunId: input.parentRunId,
    targetAgentId: input.childAgentId,
    toolCallId: input.executionOptions.toolCallId,
    evidence: hostedAcceptedChildEvidenceFromCapability(
      capability,
      input.parentRunId,
      projectId,
      input.executionOptions.abortSignal,
    ),
  }));
  throwIfChildRunAborted(input.executionOptions.abortSignal);
  if (!accepted) return input;
  // Retain the append promise before awaiting its response. A failed response
  // may follow a committed event, so retry must not blindly append it again.
  const receipt = persistHostedAcceptedTaskInput({
    capability,
    parentRunId: input.parentRunId,
    toolCallId: input.executionOptions.toolCallId,
    event: {
      ...accepted,
      type: ACCEPTED_TASK_INPUT_EVENT_TYPE,
      version: 1,
      targetAgentId: input.childAgentId,
    },
    abortSignal: input.executionOptions.abortSignal,
  });
  if (capability) {
    let inputs = acceptedInvocationInputs.get(capability);
    if (!inputs) {
      inputs = createPrivateMap();
      acceptedInvocationInputs.set(capability, inputs);
    }
    inputs.set(key, {
      projectId,
      rootRunId: input.rootRunId,
      parentRunId: input.parentRunId,
      targetAgentId: input.childAgentId,
      receipt,
    });
  }
  return { ...input, acceptedTaskInputReceipt: await receipt };
}

/** Execute hosted durable child fork. */
export async function executeHostedDurableChildFork<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
): Promise<TResult> {
  const capability = input.runEventWriterCapability ?? getActiveHostedRunEventWriterCapability();
  const resolver = getHostedChildTaskInputResolver();
  const key = `${input.parentRunId}:${input.executionOptions.toolCallId}`;
  return runInheritedChildExecutionOnce(capability, key, async (onAdmitted) => {
    // Receipt reads and persistence belong to the same owner as execution.
    // Keep a durable receipt if admission fails, while allowing admission itself
    // to retry. Completed invocation replay performs neither operation again.
    return runWithHostedRunEventWriterCapability(
      undefined,
      () =>
        withHostedChildTaskInputResolver(
          undefined,
          () =>
            executeHostedDurableChildForkWithCapability(input, capability, onAdmitted, resolver),
        ),
    );
  });
}

/** Share the existing exact-parent single-flight owner across local inherited adapters. */
export async function runInheritedChildExecutionOnce<TResult>(
  capability: HostedRunEventWriterCapability | undefined,
  key: string,
  execute: (onAdmitted: () => void) => Promise<TResult>,
): Promise<TResult> {
  let admitted = false;
  const operation = () =>
    execute(() => {
      admitted = true;
    });
  if (!capability) return await operation();
  let executions = inheritedExecutions.get(capability);
  if (!executions) {
    executions = createPrivateMap();
    inheritedExecutions.set(capability, executions);
  }
  const existing = executions.get(key);
  if (existing) return await existing as TResult;
  const execution = Promise.resolve().then(operation).finally(() => {
    if (!admitted) executions!.delete(key);
  });
  executions.set(key, execution);
  return await execution;
}

function buildReplayedDurableChildResult<TResult, TLocalResult extends ChildRunExecutionResult>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  identifiers: HostedChildRunIdentifiers,
  targets: ConversationRunTargets,
): TResult {
  const receipt = hostedInheritedTerminalReceipt(identifiers);
  if (!receipt || receipt.status !== identifiers.status) {
    throw new Error("The admitted terminal child is missing its durable outcome");
  }
  if (receipt.status === "completed") {
    if (!input.buildReplayedSuccessResult) {
      throw new Error("A completed child replay renderer is required");
    }
    const text = replayedChildOutputText(receipt.output);
    // No local steps or tool calls execute during replay. Historical execution details
    // are not present in the canonical admission resource.
    const result: ChildRunExecutionResult = {
      success: true,
      description: input.forkInput.description,
      summary: buildChildRunResultSummary(text ?? ""),
      steps: 0,
      toolCalls: [],
      toolResults: [],
      durationMs: 0,
    };
    return input.buildReplayedSuccessResult({
      result,
      identifiers,
      targets,
      snapshot: { ...result, fullResultText: text, error: null },
    });
  }
  return (input.buildReplayedFailureResult ?? input.buildTerminalFailureResult)({
    status: receipt.status,
    identifiers,
    targets,
    terminalErrorCode: receipt.error?.code ??
      (receipt.status === "cancelled" ? "DURABLE_CHILD_CANCELLED" : input.executionFailedCode),
    terminalErrorMessage: receipt.error?.message ??
      (receipt.status === "cancelled" ? "Child run cancelled" : "Child run failed"),
  });
}

function isTerminalChildAdmission(identifiers: HostedChildRunIdentifiers): boolean {
  return identifiers.status === "completed" || identifiers.status === "failed" ||
    identifiers.status === "cancelled";
}

function resolveAdmittedForkConfiguration<TResult, TLocalResult extends ChildRunExecutionResult>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  bootstrapContext: HostedDurableChildBootstrapContext,
  preparation: HostedDurableChildAdmittedPreparation,
) {
  let admittedInput = input;
  let admittedBootstrapContext = bootstrapContext;
  if ("forkInput" in preparation) {
    admittedInput = { ...input, forkInput: preparation.forkInput };
    const resolvedModel = input.resolveModelId(resolveContextModel(admittedInput));
    admittedBootstrapContext = {
      ...bootstrapContext,
      resolvedModel,
      provider: input.resolveProvider(resolvedModel),
    };
  }
  return { admittedInput, admittedBootstrapContext };
}

function admittedPreparationFailureState<TResult, TLocalResult extends ChildRunExecutionResult>(
  error: unknown,
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
) {
  const cancelled = isChildRunAbortError(error) ||
    input.executionOptions.abortSignal?.aborted === true;
  return cancelled
    ? {
      status: "cancelled" as const,
      terminalErrorCode: "CANCELLED",
      terminalErrorMessage: "Child run cancelled",
    }
    : {
      status: "failed" as const,
      terminalErrorCode: input.setupFailedCode,
      terminalErrorMessage: error instanceof Error ? error.message : String(error),
    };
}

async function executeHostedDurableChildForkWithCapability<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  runEventWriterCapability: HostedRunEventWriterCapability | undefined,
  onAdmitted: () => void,
  resolver: ReturnType<typeof getHostedChildTaskInputResolver>,
): Promise<TResult> {
  throwIfChildRunAborted(input.executionOptions.abortSignal);

  if (!input.parentConversationId || !input.parentRunId || !input.parentMessageId) {
    return input.buildContextUnavailableResult(input.contextUnavailableMessage);
  }

  const bootstrapContext = await prepareHostedDurableChildBootstrapContext({
    ...input,
    parentConversationId: input.parentConversationId,
    parentRunId: input.parentRunId,
    parentMessageId: input.parentMessageId,
  });
  const { targets } = bootstrapContext;
  throwIfChildRunAborted(input.executionOptions.abortSignal);
  const prepared = await prepareAcceptedInvocationInput(
    input,
    runEventWriterCapability,
    `${input.parentRunId}:${input.executionOptions.toolCallId}`,
    resolver,
  );
  throwIfChildRunAborted(input.executionOptions.abortSignal);
  let identifiers: HostedChildRunIdentifiers;

  try {
    identifiers = await bootstrapHostedDurableChildFork({
      ...prepared,
      runEventWriterCapability,
      bootstrapContext,
    });
    onAdmitted();
  } catch (error) {
    await notifyBootstrapError(
      {
        onBootstrapError: input.bootstrap?.onBootstrapError,
        onCallbackError: input.onLifecycleError,
      },
      {
        error,
        parentConversationId: bootstrapContext.parentConversationId,
        toolCallId: input.executionOptions.toolCallId,
      },
    );

    if (error instanceof ProjectChildObservationError) {
      return input.buildSetupFailureResult({
        targets,
        ...error.identifiers,
        terminalErrorCode: "PROJECT_CHILD_OBSERVATION_FAILED",
        terminalErrorMessage: error.message,
      });
    }
    return input.buildSetupFailureResult({
      targets,
      childConversationId: null,
      childRunId: null,
      childMessageId: null,
      terminalErrorCode: input.setupFailedCode,
      terminalErrorMessage: error instanceof Error ? error.message : String(error),
    });
  }

  if (isTerminalChildAdmission(identifiers)) {
    return buildReplayedDurableChildResult(input, identifiers, targets);
  }

  let admittedInput = input;
  let admittedBootstrapContext = bootstrapContext;
  if (input.prepareAdmittedExecution) {
    let preparation: HostedDurableChildAdmittedPreparation;
    try {
      throwIfChildRunAborted(input.executionOptions.abortSignal);
      preparation = await input.prepareAdmittedExecution();
      ({ admittedInput, admittedBootstrapContext } = resolveAdmittedForkConfiguration(
        input,
        bootstrapContext,
        preparation,
      ));
    } catch (error) {
      await finalizeAdmittedChildBeforeExecution(
        input,
        bootstrapContext,
        identifiers,
        admittedPreparationFailureState(error, input),
      );
      throw error;
    }
    if ("terminalErrorCode" in preparation) {
      const terminalState = {
        status: "failed" as const,
        terminalErrorCode: preparation.terminalErrorCode,
        terminalErrorMessage: preparation.terminalErrorMessage,
      };
      await finalizeAdmittedChildBeforeExecution(
        input,
        bootstrapContext,
        identifiers,
        terminalState,
      );
      return input.buildTerminalFailureResult({ ...terminalState, identifiers, targets });
    }
  }

  const handleWriterSetupFailure = async (error: unknown): Promise<TResult> => {
    const setupError = new HostedChildRunEventWriterTokenExchangeError(
      childWriterSetupFailureClassification(error, input),
    );
    await notifyBootstrapError(
      {
        onBootstrapError: input.bootstrap?.onBootstrapError,
        onCallbackError: input.onLifecycleError,
      },
      {
        error: setupError,
        parentConversationId: bootstrapContext.parentConversationId,
        toolCallId: input.executionOptions.toolCallId,
      },
    );

    const cancelled = setupError.classification === "aborted";
    const terminalState = cancelled
      ? {
        status: "cancelled" as const,
        terminalErrorCode: "CANCELLED",
        terminalErrorMessage: "Child run cancelled",
      }
      : {
        status: "failed" as const,
        terminalErrorCode: input.setupFailedCode,
        terminalErrorMessage: setupError.message,
      };
    await finalizeAdmittedChildBeforeExecution(
      admittedInput,
      admittedBootstrapContext,
      identifiers,
      terminalState,
    );

    if (cancelled) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    const failure = {
      targets,
      childConversationId: identifiers.childConversationId,
      childRunId: identifiers.childRunId,
      ...(identifiers.childCanonicalRunId
        ? { childCanonicalRunId: identifiers.childCanonicalRunId }
        : {}),
      childMessageId: identifiers.childMessageId,
      terminalErrorCode: terminalState.terminalErrorCode,
      terminalErrorMessage: terminalState.terminalErrorMessage,
    };
    return input.buildSetupFailureResult(failure);
  };

  let childRunEventWriterCapability: HostedRunEventWriterCapability;
  try {
    if (!runEventWriterCapability) {
      throw new HostedChildRunEventWriterTokenExchangeError();
    }
    childRunEventWriterCapability = hostedInheritedEventWriter(identifiers) ??
      await runEventWriterCapability
        .mintChildRunEventWriterCapability(
          identifiers.childRunId,
          input.executionOptions.abortSignal,
          identifiers.childCanonicalRunId,
        );
  } catch (error) {
    return await handleWriterSetupFailure(error);
  }

  return executeHostedDurableChildLifecycle({
    ...admittedInput,
    bootstrapContext: admittedBootstrapContext,
    identifiers,
    childRunEventWriterCapability,
  });
}

/** Persist a terminal state for an admitted child that never started executing. */
async function finalizeAdmittedChildBeforeExecution<
  TResult,
  TLocalResult extends ChildRunExecutionResult,
>(
  input: ExecuteHostedDurableChildForkInput<TResult, TLocalResult>,
  bootstrapContext: HostedDurableChildBootstrapContext,
  identifiers: HostedChildRunIdentifiers,
  terminalState: {
    status: "failed" | "cancelled";
    terminalErrorCode: string;
    terminalErrorMessage: string;
  },
): Promise<void> {
  const filter = input.getErrorMessageFilters?.().filterPersistedErrorMessage;
  const persistedState = filter
    ? { ...terminalState, terminalErrorMessage: filter(terminalState.terminalErrorMessage) }
    : terminalState;
  try {
    const lifecycleAdapter = createDurableChildLifecycleAdapter({
      ...input,
      bootstrapContext,
      identifiers,
    });
    if (terminalState.status === "cancelled") {
      if (!lifecycleAdapter.cancelled) {
        throw new HostedChildRunFinalizationError();
      }
      await lifecycleAdapter.cancelled(persistedState);
    } else {
      if (!lifecycleAdapter.failed) {
        throw new HostedChildRunFinalizationError();
      }
      await lifecycleAdapter.failed(persistedState);
    }
  } catch {
    const finalizationError = new HostedChildRunFinalizationError();
    try {
      await input.onLifecycleError?.(finalizationError);
    } catch {
      // Terminal persistence failure remains authoritative and sanitized.
    }
    throw finalizationError;
  }
}
