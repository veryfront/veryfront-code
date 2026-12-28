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
  type ApprovedToolStarts,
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
  gate: ToolApprovalGate;
  /** The run's approvals and the calls they let start, when the platform confirms each start. */
  starts?: ApprovedToolStarts;
  lifetime?: AbortSignal;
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
    /** Whether approved calls run only once the platform confirmed their start; the host's setting by default. */
    confirmStarts?: boolean;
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
  const bound: ToolApprovalGate = (request, signal) => {
    const combined = lifetime && signal
      ? joinPrivateAbortSignals(lifetime, signal)
      : lifetime ?? signal;
    combined?.throwIfAborted();
    // The approval has its own deadline: the run's session stays open until it settles, so a wait longer than
    // the session's idle timeout is not cut short.
    const release = holdRun(input.runId);
    // An approved call's platform requests name the hash of the exact request that was approved.
    const ask = async () => {
      const decision = await gate(request, combined);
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
    return runInCallDispatch(request.toolCallId, ask).finally(release);
  };
  const starts = (input.confirmStarts ?? confirmsApprovedStarts())
    ? createApprovedToolStarts(confirmStartWithPlatform(approvalApi))
    : undefined;
  const asking = inheritAccountApprovalRules(bound, gate);
  capabilities.set(
    target,
    freeze({
      runId: input.runId,
      // Outside the dispatch `bound` may open: an approval belongs to the call that asked, which then starts.
      gate: starts ? starts.gate(asking) : asking,
      ...(starts ? { starts } : {}),
      ...(lifetime ? { lifetime } : {}),
    }),
  );
}

/** Run `operation` in the dispatch of the call it works for, opening one when that call has none here. */
function runInCallDispatch<T>(toolCallId: string | undefined, operation: () => T): T {
  if (!toolCallId || getCurrentToolCallOccurrenceIdentity()?.toolCallId === toolCallId) {
    return operation();
  }
  // Metadata-only channel dispatch may have no local engine scope. A call the platform admitted
  // is asked under its admitted occurrence, the one its platform requests name; any other gets a
  // fresh host occurrence. Either way a reused provider id cannot replay a previous approval.
  const call = { id: toolCallId };
  const admitted = getCurrentToolCallAdmissionReceipt();
  return runWithToolCallOccurrences(() => {
    if (admitted && admitted.toolCallId === toolCallId) {
      bindToolCallStartOccurrence(call, admitted.occurrenceId);
    } else {
      introduceToolCallOccurrence(call);
    }
    return runWithToolCallOccurrenceDispatch(call, operation);
  });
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
    wrap ? freeze({ ...capability, gate: wrap(capability.gate) }) : capability,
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

/**
 * As {@link getHostedToolApprovalCapability}, for tools that run in the project's executor. Such a tool runs as soon
 * as it has the answer, so the start is confirmed before this gate says yes. `hold` covers the wait for a person
 * only: once somebody approved, the end of that wait no longer turns the answer into "nobody approved".
 */
export function getHostedProjectToolApprovalCapability(
  target: ToolApprovalCarrier,
  runId: string | undefined,
  hold: (gate: ToolApprovalGate) => ToolApprovalGate,
): ToolApprovalGate | undefined {
  const capability = capabilities.get(target);
  if (!capability || capability.runId !== runId) return undefined;
  const { starts, lifetime } = capability;
  const gate = hold(capability.gate);
  if (!starts) return gate;
  const confirming: ToolApprovalGate = (request, signal) =>
    // The executor asks over a channel, outside the scopes of the attempt and the call it belongs to.
    runInCallDispatch(request.toolCallId, () =>
      starts.run(async () => {
        const decision = await gate(request, signal);
        if (decision.approved) {
          const startSignal = lifetime && signal
            ? joinPrivateAbortSignals(lifetime, signal)
            : lifetime ?? signal;
          await confirmApprovedToolStart({
            toolName: request.toolName,
            approved: true,
            gated: true,
            context: {
              ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
              ...(startSignal === undefined ? {} : { signal: startSignal }),
            },
          });
        }
        return decision;
      }));
  return inheritAccountApprovalRules(confirming, gate);
}

/** Run one attempt of the run `target` may ask approvals for, so that its approved calls can confirm their start. */
export function runHostedToolApprovalAttempt<T>(
  target: ToolApprovalCarrier,
  runId: string | undefined,
  operation: () => T,
): T {
  const capability = capabilities.get(target);
  return capability?.starts && capability.runId === runId
    ? capability.starts.run(operation)
    : operation();
}
