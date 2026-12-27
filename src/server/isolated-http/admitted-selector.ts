import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  redeemManagedSelectorReceipt,
  requestManagedSelectorSourceChallenge,
} from "#veryfront/agent/service/managed-broker-admission.ts";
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

/** @internal Hash the verified observation in the API's canonical key order.
 * An absent rule (null) and an explicit deny must never share a digest. */
export function selectorObservationDigest(selector: Selector): string {
  return privateSha256Hex(privateJsonStringify(
    selector === null ? null : {
      excludes: selector.excludes,
      includeAll: selector.includeAll,
      includes: selector.includes,
    },
  ));
}

/** Deployment only. The host independently verifies the installed imports in
 * resolvePins and signs the observation. Only the broker contacts the redemption endpoint.
 * Neither callback receives any run or broker credentials. */
export interface AdmittedSelectorEvidence extends InstalledSelectorPins {
  sign(
    proof: {
      selection: Selection;
      challenge: Challenge;
      sdkRevision: string;
      selector: Selector;
      selectorSha256: string;
    },
    signal: AbortSignal,
  ): Promise<{ payload: string; signature: string }>;
}

export function createAdmittedSelectorCheck(
  apiUrl: string,
  evidence: AdmittedSelectorEvidence,
  transport?: typeof fetch,
) {
  const { sdkRevision, resolvePins, sign } = evidence;
  if (typeof sign !== "function" || typeof resolvePins !== "function") {
    throw new TypeError("Invalid selector verifier");
  }
  return async (
    authority:
      & Pick<Request, "authToken" | "terminalAuthToken" | "canonicalRunId" | "readBrokerCredential">
      & { sourceAuthToken: string },
    input: Parameters<Check>[0],
  ) => {
    const clock = input.clock ?? executorNodeClock;
    const { authToken, terminalAuthToken, canonicalRunId, readBrokerCredential } = authority;
    const dispatch = {
      apiUrl,
      authToken,
      terminalAuthToken,
      canonicalRunId,
      readBrokerCredential,
      fetch: transport,
    };
    const remaining = () => Math.max(0, input.prepareDeadlineAt - clock.now());
    let binding: { selection: Selection; challenge: Challenge } | undefined;
    const check = createPinnedSelectorCheck(apiUrl, {
      sdkRevision,
      async resolvePins(selection, signal) {
        const resolved = await resolvePins(selection, signal);
        // Verify and use one snapshot. A second property read could select another manifest.
        const pins = snapshotOwnDataRecords(resolved) as typeof resolved;
        signal.throwIfAborted();
        const challenge = await requestManagedSelectorSourceChallenge({
          ...dispatch,
          runId: selection.runId,
          signal,
          timeoutMs: remaining(),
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
        const runId = current.selection.runId;
        const selectorSha256 = selectorObservationDigest(selector);
        let signed;
        try {
          signed = snapshotOwnDataRecords(
            await awaitAbortable(
              sign({ ...current, sdkRevision, selector, selectorSha256 }, signal),
              signal,
            ),
          );
        } catch {
          throw new TypeError("Selector signature unavailable");
        }
        signal.throwIfAborted();
        await redeemManagedSelectorReceipt(
          { ...dispatch, runId, signal, timeoutMs: remaining() },
          signed,
          selectorSha256,
        );
        signal.throwIfAborted();
        if (remaining() === 0) throw new TypeError("Selector observation rejected");
      } finally {
        cancel();
      }
    };
  };
}
