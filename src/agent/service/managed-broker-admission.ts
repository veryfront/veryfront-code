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

/** Consume the dispatch in the API before any deployment callback can allocate or execute. */
export async function claimManagedBrokerAdmission(input: {
  apiUrl: string;
  readBrokerCredential?: ReadBrokerCredential;
  authToken: string;
  terminalAuthToken: string;
  projectId: string;
  runId: string;
  canonicalRunId: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  signal: AbortSignal;
  /** Remaining signed-run budget; the transport also retains its five-second ceiling. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}): Promise<void> {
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
    headers: {
      authorization: `Bearer ${input.authToken}`,
      "content-type": "application/json",
      "X-Veryfront-Run-Terminal-Token": input.terminalAuthToken,
    },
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
