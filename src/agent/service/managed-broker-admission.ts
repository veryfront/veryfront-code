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

const getSelectorSourceChallenge = defineSchema((v) =>
  v.object({
    version: v.literal(2),
    nonce: v.string().uuid(),
    binding_sha256: v.string().regex(/^[a-f0-9]{64}$/),
    source_fingerprint: v.object({
      project_id: v.string().uuid(),
      release_id: v.string().uuid(),
      entrypoint: v.string().min(1).max(1024),
      manifest_hash: v.string().regex(/^[a-f0-9]{64}$/),
      entrypoint_hash: v.string().regex(/^[a-f0-9]{64}$/),
    }).strict(),
  }).strict()
);

type SelectorRequest = ManagedBrokerRequest & { readBrokerCredential: ReadBrokerCredential };

/** Host only, after admission. The API binds the challenge to the live dispatch.
 * Neither the nonce nor the opaque digest is proof of selector authority.
 */
export async function requestManagedSelectorChallenge(
  input: SelectorRequest,
): Promise<Readonly<{ nonce: string; bindingSha256: string }>> {
  const challenge = await postSelectorChallenge(input, "{}", getSelectorChallenge());
  return { nonce: challenge.nonce, bindingSha256: challenge.binding_sha256 };
}

/** @internal Host only. Read the API's retained release pins before checking source.
 * A fingerprint alone never authorizes knowledge access.
 */
export async function requestManagedSelectorSourceChallenge(input: SelectorRequest) {
  const challenge = await postSelectorChallenge(
    input,
    privateJsonStringify({ include_source_fingerprint: true }),
    getSelectorSourceChallenge(),
  );
  const source = challenge.source_fingerprint;
  return {
    nonce: challenge.nonce,
    bindingSha256: challenge.binding_sha256,
    sourceFingerprint: {
      projectId: source.project_id,
      releaseId: source.release_id,
      entrypoint: source.entrypoint,
      manifestHash: source.manifest_hash,
      entrypointHash: source.entrypoint_hash,
    },
  } as const;
}

async function postSelectorChallenge<T extends { nonce: string }>(
  input: SelectorRequest,
  body: string,
  schema: { parse(value: unknown): T },
): Promise<T> {
  const { generation, ...transport } = selectorTransport(input, "selector-challenges");
  return await postRuntimeAdmission({
    ...transport,
    body,
    validate(value) {
      const challenge = schema.parse(value);
      if (challenge.nonce === generation) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
      return challenge;
    },
  });
}

function selectorTransport(
  input: SelectorRequest,
  operation: "selector-challenges" | "selector-receipts",
) {
  const { readBrokerCredential, authToken, terminalAuthToken, canonicalRunId, runId } = input;
  const terminal = terminalRoute(terminalAuthToken, runId);
  if (
    typeof readBrokerCredential !== "function" || !authToken || !runId ||
    terminal.id !== canonicalRunId
  ) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  return {
    generation: terminal.generation,
    url: runtimeAdmissionEndpoint(input.apiUrl, terminal.id, operation),
    readBrokerCredential,
    headers: pairedHeaders(authToken, terminalAuthToken),
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    fetch: input.fetch,
  };
}

const getSignedSelector = defineSchema((v) =>
  v.object({
    payload: v.string().min(1).max(16384),
    signature: v.string().regex(/^[A-Za-z0-9_-]{86}$/),
  }).strict()
);

const getRedeemedSelector = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    selector_sha256: v.string().regex(/^[a-f0-9]{64}$/),
  }).strict()
);

/** @internal Submit once with the host's paired credentials. The API independently
 * verifies the signer and consumes the challenge before returning the projection. */
export async function redeemManagedSelectorReceipt(
  input: SelectorRequest,
  signed: unknown,
  expected: string,
) {
  const receipt = getSignedSelector().safeParse(signed);
  if (!receipt.success) throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  await postRuntimeAdmission({
    ...selectorTransport(input, "selector-receipts"),
    body: privateJsonStringify(receipt.data),
    validate(value) {
      if (getRedeemedSelector().parse(value).selector_sha256 !== expected) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
    },
  });
}
