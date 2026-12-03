import { claimManagedBrokerAdmission } from "#veryfront/agent/service/managed-broker-admission.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";

// Captured when the host loads this module, before any project code runs, so
// project modules that replace these globals cannot see the run's credentials
// or move its deadline.
const hostApply = Reflect.apply;
const hostFetch = globalThis.fetch;
const hostDateNow = Date.now;
const hostDateParse = Date.parse;
const hostIsFinite = Number.isFinite;

function hostTransport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return hostApply(hostFetch, globalThis, [input, init]) as Promise<Response>;
}

function hostNow(): number {
  return hostApply(hostDateNow, Date, []) as number;
}

/**
 * Account-agent publication protocol this runtime implements.
 *
 * Version 2 adds single-use dispatch admission. A dedicated single-project
 * runtime claims it before running a published agent, so it reports version 2.
 * Shared runtimes keep version 1, and runtimes that may not execute project
 * code report nothing (see the capabilities handler).
 *
 * The capabilities report and the stream handler's claim both use this
 * predicate, so a runtime never reports version 2 without claiming.
 */
export function servesAccountAgentProtocolV2(ctx: unknown): boolean {
  return !isSharedProjectRuntime(ctx);
}

export type ClaimRunAdmission = typeof claimManagedBrokerAdmission;

/**
 * Consume the dispatch's single-use admission before discovery, tools or
 * inference run. Every missing input or failed claim refuses the run.
 *
 * Returns a check that refuses the run once its signed deadline has passed.
 * The caller runs it at each startup step until execution begins.
 */
export async function claimAccountAgentDispatchAdmission(input: {
  apiUrl: string;
  authToken: string;
  terminalToken: string | null;
  projectId: string | undefined;
  runId: string;
  sourceIsBranch: boolean;
  crossProjectWithoutInference: boolean;
  persistence:
    | { canonicalRunId: string; latestEventId: number; latestExternalEventSequence: number }
    | undefined;
  /** The run's signed deadline. An expired dispatch never consumes its admission. */
  deadlineAt: string | undefined;
  signal: AbortSignal;
  claim?: ClaimRunAdmission;
  now?: () => number;
}): Promise<() => void> {
  const now = input.now ?? hostNow;
  const deadline = input.deadlineAt === undefined
    ? undefined
    : hostApply(hostDateParse, Date, [input.deadlineAt]) as number;
  const remainingMs = () => {
    if (deadline === undefined) return undefined;
    const remaining = hostIsFinite(deadline) ? deadline - now() : 0;
    if (remaining <= 0) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
    return remaining;
  };
  const assertBeforeDeadline = () => {
    remainingMs();
  };
  if (
    !input.persistence || !input.terminalToken || !input.authToken || !input.projectId ||
    input.sourceIsBranch
  ) {
    throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
  }
  // A published agent from another project cannot borrow this runtime's model access.
  if (input.crossProjectWithoutInference) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const timeoutMs = remainingMs();
  try {
    await (input.claim ?? claimManagedBrokerAdmission)({
      apiUrl: input.apiUrl,
      authToken: input.authToken,
      terminalAuthToken: input.terminalToken,
      projectId: input.projectId,
      runId: input.runId,
      canonicalRunId: input.persistence.canonicalRunId,
      latestEventId: input.persistence.latestEventId,
      latestExternalEventSequence: input.persistence.latestExternalEventSequence,
      timeoutMs,
      signal: input.signal,
      fetch: hostTransport,
    });
  } catch (error) {
    // A claim cut off by the deadline reports the run as no longer active.
    assertBeforeDeadline();
    throw error;
  }
  // A claim that outlived the deadline must not start execution.
  assertBeforeDeadline();
  return assertBeforeDeadline;
}
