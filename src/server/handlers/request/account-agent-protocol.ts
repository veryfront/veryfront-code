import { claimManagedBrokerAdmission } from "#veryfront/agent/service/managed-broker-admission.ts";
import { runtimeAdmissionEndpoint } from "#veryfront/agent/service/runtime-admission-transport.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";

// Captured when the host loads this module, before any project code runs, so
// project modules that replace these globals or plant inherited properties
// cannot see the run's credentials, redirect them, or move its deadline.
const hostApply = Reflect.apply;
const hostFetch = globalThis.fetch;
const hostDateNow = Date.now;
const hostDateParse = Date.parse;
const hostIsFinite = Number.isFinite;
const hostSetTimeout = globalThis.setTimeout;
const hostClearTimeout = globalThis.clearTimeout;
const hostGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const MAX_TIMER_MS = 2_147_483_647;

function hostNow(): number {
  return hostApply(hostDateNow, Date, []) as number;
}

/**
 * Read an optional function only from an own data property. An inherited or
 * accessor value (for example one planted on Object.prototype) is ignored.
 */
export function ownFunction<T extends (...args: never[]) => unknown>(
  owner: unknown,
  key: PropertyKey,
): T | undefined {
  if (owner === null || (typeof owner !== "object" && typeof owner !== "function")) {
    return undefined;
  }
  const descriptor = hostApply(hostGetOwnPropertyDescriptor, Object, [owner, key]) as
    | PropertyDescriptor
    | undefined;
  if (!descriptor || !("value" in descriptor)) return undefined;
  return typeof descriptor.value === "function" ? descriptor.value as T : undefined;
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

/** The admitted dispatch's signed deadline, enforced until the run settles. */
export interface AdmittedDispatch {
  /** Refuse the run once its signed deadline has passed. */
  assertBeforeDeadline(): void;
  /**
   * Call `cancel` once the host clock reaches the signed deadline. The timer
   * re-arms against the absolute deadline, so long waits and clock corrections
   * never cancel early. Returns a function that disarms it.
   */
  cancelAtDeadline(cancel: () => void): () => void;
}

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
  /** Another project's agent with no credential to read its pinned source. */
  crossProjectWithoutSource: boolean;
  persistence:
    | { canonicalRunId: string; latestEventId: number; latestExternalEventSequence: number }
    | undefined;
  /** The run's signed deadline. An expired dispatch never consumes its admission. */
  deadlineAt: string | undefined;
  signal: AbortSignal;
  /** Test seam, honoured only as an own property. */
  claim?: ClaimRunAdmission;
  /** Test seam, honoured only as an own property. */
  now?: () => number;
}): Promise<AdmittedDispatch> {
  const now = ownFunction<() => number>(input, "now") ?? hostNow;
  const claim = ownFunction<ClaimRunAdmission>(input, "claim") ?? claimManagedBrokerAdmission;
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
  if (input.crossProjectWithoutInference || input.crossProjectWithoutSource) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  // The transport is bound to this one endpoint string, so no URL object the
  // claim builds from a replaceable global can redirect the credentials.
  const endpoint = runtimeAdmissionEndpoint(
    input.apiUrl,
    input.persistence.canonicalRunId,
    "admission",
  );
  const transport = (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    hostApply(hostFetch, globalThis, [endpoint, init]) as Promise<Response>;
  const timeoutMs = remainingMs();
  try {
    await claim({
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
      fetch: transport,
    });
  } catch (error) {
    // A claim cut off by the deadline reports the run as no longer active.
    assertBeforeDeadline();
    throw error;
  }
  // A claim that outlived the deadline must not start execution.
  assertBeforeDeadline();
  return {
    assertBeforeDeadline,
    cancelAtDeadline(cancel) {
      if (deadline === undefined) return () => {};
      let timer: unknown;
      let disarmed = false;
      const check = () => {
        if (disarmed) return;
        const remaining = hostIsFinite(deadline) ? deadline - now() : 0;
        if (remaining <= 0) {
          disarmed = true;
          cancel();
          return;
        }
        timer = hostApply(hostSetTimeout, globalThis, [
          check,
          remaining > MAX_TIMER_MS ? MAX_TIMER_MS : remaining,
        ]);
      };
      check();
      return () => {
        disarmed = true;
        if (timer !== undefined) hostApply(hostClearTimeout, globalThis, [timer]);
      };
    },
  };
}
