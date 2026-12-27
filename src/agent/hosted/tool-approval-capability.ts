import type { TrustedRuntimePreparationOptions } from "./trusted-runtime-prepare.ts";
import type {
  ManagedExecutorRuntime,
  ManagedExecutorStartInput,
} from "./managed-executor-broker.ts";
import type { TrustedManagedRuntimeOptions } from "./trusted-managed-runtime-contract.ts";
import type { RuntimePreparationSource } from "./runtime-preparation-core.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { holdRun } from "#veryfront/agent/runtime/run-hold.ts";
import { getCurrentToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import {
  bindToolCallStartOccurrence,
  getCurrentToolCallOccurrenceIdentity,
  introduceToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  createInputRequestApprovalGate,
  toolCallRequestSha256,
} from "#veryfront/tool/approval-input-request-gate.ts";
import { recordApprovedToolCallArguments } from "#veryfront/runtime/tool-call-approval-hash.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import {
  confirmApprovedToolStart,
  createApprovedToolStarts,
} from "#veryfront/tool/approval-start-gate.ts";
import {
  confirmsApprovedStarts,
  confirmStartWithPlatform,
} from "#veryfront/tool/platform-start-confirmation.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";

type ToolApprovalCarrier =
  | { projectId?: string | null; runId?: string }
  | ManagedExecutorStartInput
  | ManagedExecutorRuntime
  | TrustedManagedRuntimeOptions
  | RuntimePreparationSource
  | TrustedRuntimePreparationOptions;

type ToolApprovalCapability = Readonly<{
  runId: string;
  /** Asks for a call whose tool runs in this process, which confirms its start itself. */
  gate: ToolApprovalGate;
  /** Asks for a tool that runs in the project's executor, and confirms the start before it says yes. */
  projectToolGate: ToolApprovalGate;
  /** Runs an attempt of the run, so that its approved calls can confirm their start. */
  runAttempt: <T>(operation: () => T) => T;
}>;

const capabilities = createPrivateWeakStore<ToolApprovalCarrier, ToolApprovalCapability>();
const freeze = Object.freeze;

/** Host-only construction after canonical admission. Nothing is added to the carrier's public fields. */
export function registerHostedToolApprovalCapability(
  target: ToolApprovalCarrier,
  input: {
    runId: string;
    /** Verified canonical API target when the execution context uses a legacy routing alias. */
    approvalRunId?: string;
    apiUrl: string;
    authToken: string;
    signal?: AbortSignal;
    fetch?: typeof fetch;
  },
): void {
  const apiUrl = requireHostPrivateApiHttps(input.apiUrl);
  const lifetime = input.signal;
  const approvalApi = freeze({
    apiUrl,
    runId: input.approvalRunId ?? input.runId,
    authToken: input.authToken,
    fetch: input.fetch ?? createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
  });
  const gate = createInputRequestApprovalGate(approvalApi);
  // An approved call's platform requests name the hash of the exact request that was approved.
  const recorded: ToolApprovalGate = async (request, signal) => {
    const decision = await gate(request, signal);
    const approvedOccurrence = getCurrentToolCallOccurrenceIdentity();
    if (
      decision.approved && decision.outcome === "approved" && approvedOccurrence &&
      approvedOccurrence.toolCallId === request.toolCallId
    ) {
      recordApprovedToolCallArguments(
        approvedOccurrence.occurrenceId,
        await toolCallRequestSha256(request.toolName, request.input),
      );
    }
    return decision;
  };
  const starts = confirmsApprovedStarts()
    ? createApprovedToolStarts(confirmStartWithPlatform(approvalApi))
    : undefined;
  const runAttempt = <T>(operation: () => T): T => starts ? starts.run(operation) : operation();
  const tracked = starts ? starts.gate(inheritAccountApprovalRules(recorded, gate)) : recorded;
  const bind = (runsInExecutor: boolean): ToolApprovalGate => (request, signal) => {
    const combined = lifetime && signal
      ? joinPrivateAbortSignals(lifetime, signal)
      : lifetime ?? signal;
    combined?.throwIfAborted();
    // The approval has its own deadline: the run's session stays open until it settles, so a wait longer than
    // the session's idle timeout is not cut short.
    const release = holdRun(input.runId);
    const occurrence = getCurrentToolCallOccurrenceIdentity();
    // An executor may ask over a channel, outside the scope of the attempt it belongs to.
    const ask = () =>
      runAttempt(async () => {
        const decision = await tracked(request, combined);
        // The tool runs as soon as the executor has this answer, so its start is confirmed first.
        if (starts && runsInExecutor && decision.approved) {
          await confirmApprovedToolStart({
            toolName: request.toolName,
            approved: true,
            gated: true,
            context: {
              ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
              ...(combined === undefined ? {} : { abortSignal: combined }),
            },
          });
        }
        return decision;
      });
    if (!request.toolCallId || occurrence?.toolCallId === request.toolCallId) {
      return ask().finally(release);
    }
    // Metadata-only channel dispatch may have no local engine scope. A call the platform admitted
    // is asked under its admitted occurrence, the one its platform requests name; any other gets a
    // fresh host occurrence. Either way a reused provider id cannot replay a previous approval.
    const call = { id: request.toolCallId };
    const admitted = getCurrentToolCallAdmissionReceipt();
    return runWithToolCallOccurrences(() => {
      if (admitted && admitted.toolCallId === request.toolCallId) {
        bindToolCallStartOccurrence(call, admitted.occurrenceId);
      } else {
        introduceToolCallOccurrence(call);
      }
      return runWithToolCallOccurrenceDispatch(call, ask);
    }).finally(release);
  };
  capabilities.set(
    target,
    freeze({
      runId: input.runId,
      gate: inheritAccountApprovalRules(bind(false), gate),
      projectToolGate: inheritAccountApprovalRules(bind(true), gate),
      runAttempt,
    }),
  );
}

/**
 * Carry only the already-admitted host capability across framework-owned copies. `wrap`, from the
 * host only, gives the copy the gate as one session runs it (its run budget's approval hold).
 */
export function inheritHostedToolApprovalCapability(
  target: ToolApprovalCarrier,
  source: ToolApprovalCarrier,
  wrap?: (gate: ToolApprovalGate) => ToolApprovalGate,
): void {
  const capability = capabilities.get(source);
  if (!capability) return;
  capabilities.set(
    target,
    wrap
      ? freeze({
        ...capability,
        gate: wrap(capability.gate),
        projectToolGate: wrap(capability.projectToolGate),
      })
      : capability,
  );
}

/** Public run identifiers alone cannot create an approval channel. */
export function getHostedToolApprovalCapability(
  target: ToolApprovalCarrier,
  runId: string | undefined,
): ToolApprovalGate | undefined {
  const capability = capabilities.get(target);
  return capability?.runId === runId ? capability?.gate : undefined;
}

/** As {@link getHostedToolApprovalCapability}, for tools that run in the project's executor. */
export function getHostedProjectToolApprovalCapability(
  target: ToolApprovalCarrier,
  runId: string | undefined,
): ToolApprovalGate | undefined {
  const capability = capabilities.get(target);
  return capability?.runId === runId ? capability?.projectToolGate : undefined;
}

/** Run one attempt of the run `target` may ask approvals for. Without that capability, only `operation` runs. */
export function runHostedToolApprovalAttempt<T>(
  target: ToolApprovalCarrier,
  runId: string | undefined,
  operation: () => T,
): T {
  const capability = capabilities.get(target);
  return capability?.runId === runId && capability ? capability.runAttempt(operation) : operation();
}
