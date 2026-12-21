import {
  postRuntimeAdmission,
  type ReadBrokerCredential,
  runtimeAdmissionEndpoint,
} from "./runtime-admission-transport.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { terminalRoute } from "../conversation/terminal-route.ts";
import { BrokerIngressError } from "./broker-ingress.ts";

const getAdmissionReceipt = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    accepted: v.literal(true),
    identity: v.object({
      project_id: v.string().uuid(),
      canonical_run_id: v.string().uuid(),
      public_run_id: v.string().min(1).max(256),
    }).strict(),
    generation: v.object({
      worker_id: v.string().min(1).max(256),
      dispatch_nonce: v.string().uuid(),
      transport_recovery_attempt: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    }).strict(),
    lease_remaining_ms: v.number().int().min(1).max(300_000),
    acknowledged_event_id: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    acknowledged_external_sequence: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }).strict()
);

type ManagedBrokerRequest = {
  apiUrl: string;
  authToken: string;
  terminalAuthToken: string;
  runId: string;
  canonicalRunId: string;
  signal: AbortSignal;
  /** Remaining signed-run budget; the transport also retains its five-second ceiling. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
};

function pairedHeaders(authToken: string, terminalAuthToken: string) {
  return {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
    "X-Veryfront-Run-Terminal-Token": terminalAuthToken,
  };
}

/** Consume the dispatch in the API before any deployment callback can allocate or execute. */
export async function claimManagedBrokerAdmission(
  input: ManagedBrokerRequest & {
    readBrokerCredential?: ReadBrokerCredential;
    projectId: string;
    latestEventId: number;
    latestExternalEventSequence: number;
  },
): Promise<void> {
  const terminal = terminalRoute(input.terminalAuthToken, input.runId);
  if (terminal.id !== input.canonicalRunId) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const expected = {
    projectId: input.projectId,
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
  };
  await postRuntimeAdmission({
    url: runtimeAdmissionEndpoint(input.apiUrl, expected.canonicalRunId, "admission"),
    readBrokerCredential: input.readBrokerCredential,
    headers: pairedHeaders(input.authToken, input.terminalAuthToken),
    body: privateJsonStringify({
      latest_event_id: expected.latestEventId,
      latest_external_event_sequence: expected.latestExternalEventSequence,
    }),
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    fetch: input.fetch,
    validate(value) {
      const receipt = getAdmissionReceipt().parse(value);
      if (
        receipt.identity.project_id !== expected.projectId ||
        receipt.identity.canonical_run_id !== expected.canonicalRunId ||
        receipt.identity.public_run_id !== expected.runId ||
        receipt.generation.dispatch_nonce !== terminal.generation ||
        receipt.acknowledged_event_id !== expected.latestEventId ||
        receipt.acknowledged_external_sequence !== expected.latestExternalEventSequence
      ) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
    },
  });
}

const getSelectorChallenge = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    nonce: v.string().uuid(),
    binding_sha256: v.string().regex(/^[a-f0-9]{64}$/),
  }).strict()
);

/** Host only, after admission. The API binds the challenge to the live dispatch.
 * Neither the nonce nor the opaque digest is proof of selector authority.
 */
export async function requestManagedSelectorChallenge(
  input: ManagedBrokerRequest & { readBrokerCredential: ReadBrokerCredential },
): Promise<Readonly<{ nonce: string; bindingSha256: string }>> {
  const { readBrokerCredential, authToken, terminalAuthToken, canonicalRunId, runId } = input;
  const terminal = terminalRoute(terminalAuthToken, runId);
  if (
    typeof readBrokerCredential !== "function" || !authToken || !runId ||
    terminal.id !== canonicalRunId
  ) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  return await postRuntimeAdmission({
    url: runtimeAdmissionEndpoint(input.apiUrl, terminal.id, "selector-challenges"),
    readBrokerCredential,
    headers: pairedHeaders(authToken, terminalAuthToken),
    body: "{}",
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    fetch: input.fetch,
    validate(value) {
      const challenge = getSelectorChallenge().parse(value);
      if (challenge.nonce === terminal.generation) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
      return { nonce: challenge.nonce, bindingSha256: challenge.binding_sha256 };
    },
  });
}
