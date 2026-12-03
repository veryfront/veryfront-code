import { claimManagedBrokerAdmission } from "#veryfront/agent/service/managed-broker-admission.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";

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
  signal: AbortSignal;
  claim?: ClaimRunAdmission;
}): Promise<void> {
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
  await (input.claim ?? claimManagedBrokerAdmission)({
    apiUrl: input.apiUrl,
    authToken: input.authToken,
    terminalAuthToken: input.terminalToken,
    projectId: input.projectId,
    runId: input.runId,
    canonicalRunId: input.persistence.canonicalRunId,
    latestEventId: input.persistence.latestEventId,
    latestExternalEventSequence: input.persistence.latestExternalEventSequence,
    signal: input.signal,
  });
}
