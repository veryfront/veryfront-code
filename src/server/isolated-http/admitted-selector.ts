import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import { requestManagedSelectorSourceChallenge } from "#veryfront/agent/service/managed-broker-admission.ts";
import {
  executorNodeClock,
  scheduleExecutorNodeDeadline,
} from "#veryfront/agent/hosted/executor-node-deadline.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import {
  createPinnedSelectorCheck,
  type InstalledSelectorPins,
} from "./selector-release-source.ts";

type Request = Parameters<typeof requestManagedSelectorSourceChallenge>[0];
type Challenge = Awaited<ReturnType<typeof requestManagedSelectorSourceChallenge>>;
type Check = ReturnType<ReturnType<typeof createPinnedSelectorCheck>>;
type Selection = Parameters<InstalledSelectorPins["resolvePins"]>[0];
type Selector = ReturnType<Awaited<ReturnType<Check>>>;

/** Deployment only. The host independently verifies the installed imports in
 * resolvePins and confirms API redemption of the signed observation in redeem.
 * Neither callback receives any run or broker credentials. */
export interface AdmittedSelectorEvidence extends InstalledSelectorPins {
  redeem(
    proof: { selection: Selection; challenge: Challenge; sdkRevision: string; selector: Selector },
    signal: AbortSignal,
  ): Promise<boolean>;
}

export function createAdmittedSelectorCheck(
  apiUrl: string,
  evidence: AdmittedSelectorEvidence,
  transport?: typeof fetch,
) {
  const { sdkRevision, resolvePins, redeem } = evidence;
  if (typeof redeem !== "function" || typeof resolvePins !== "function") {
    throw new TypeError("Invalid selector verifier");
  }
  return async (
    authority:
      & Pick<Request, "authToken" | "terminalAuthToken" | "canonicalRunId" | "readBrokerCredential">
      & { sourceAuthToken: string },
    input: Parameters<Check>[0],
  ) => {
    const clock = input.clock ?? executorNodeClock;
    let binding: { selection: Selection; challenge: Challenge } | undefined;
    const check = createPinnedSelectorCheck(apiUrl, {
      sdkRevision,
      async resolvePins(selection, signal) {
        const resolved = await resolvePins(selection, signal);
        // Verify and use one snapshot. A second property read could select another manifest.
        const pins = snapshotOwnDataRecords(resolved) as typeof resolved;
        signal.throwIfAborted();
        const challenge = await requestManagedSelectorSourceChallenge({
          apiUrl,
          authToken: authority.authToken,
          terminalAuthToken: authority.terminalAuthToken,
          canonicalRunId: authority.canonicalRunId,
          readBrokerCredential: authority.readBrokerCredential,
          runId: selection.runId,
          signal,
          fetch: transport,
          timeoutMs: Math.max(0, input.prepareDeadlineAt - clock.now()),
        });
        const source = challenge.sourceFingerprint;
        if (
          source.projectId !== selection.configuration.projectId ||
          source.releaseId !== selection.configuration.releaseId ||
          source.entrypoint !== selection.entrypoint || source.manifestHash !== pins.manifestHash ||
          source.entrypointHash !== pins.entrypointHash
        ) throw new TypeError("Selector dispatch mismatch");
        binding = { selection, challenge };
        return pins;
      },
    }, transport);
    const verify = await check(authority.sourceAuthToken)(input);
    return async (definition: unknown, executionSignal: AbortSignal = input.signal) => {
      const current = binding;
      binding = undefined;
      if (!current) throw new TypeError("Selector observation already consumed");
      const selector = verify(definition);
      const deadline = new AbortController();
      const signal = AbortSignal.any([input.signal, executionSignal, deadline.signal]);
      const cancel = scheduleExecutorNodeDeadline(
        clock,
        input.prepareDeadlineAt,
        () => deadline.abort(),
      );
      try {
        signal.throwIfAborted();
        const accepted = await awaitAbortable(
          redeem({ ...current, sdkRevision, selector }, signal),
          signal,
        );
        signal.throwIfAborted();
        const withinDeadline = clock.now() < input.prepareDeadlineAt;
        if (accepted !== true || !withinDeadline) {
          throw new TypeError("Selector observation rejected");
        }
      } finally {
        cancel();
      }
    };
  };
}
