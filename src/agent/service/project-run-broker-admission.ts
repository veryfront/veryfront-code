import { defineSchema } from "#veryfront/schemas/index.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  getRuntimeConfigurationReferenceSchema,
  type RuntimeConfigurationReference,
  snapshotRuntimeConfigurationReference,
} from "../runtime/runtime-configuration-reference.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
import { postRuntimeAdmission, runtimeAdmissionEndpoint } from "./runtime-admission-transport.ts";

const getReceipt = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    accepted: v.literal(true),
    identity: v.object({
      project_id: v.string().uuid(),
      canonical_run_id: v.string().uuid(),
      public_run_id: v.string().min(1).max(256),
      kind: v.enum(["task", "workflow", "tool"]),
    }).strict(),
    attempt_id: v.string().uuid(),
    request_sha256: v.string().regex(/^[a-f0-9]{64}$/),
    runtime_configuration: getRuntimeConfigurationReferenceSchema(),
    expires_at: v.string().datetime(),
    execution_expires_at: v.string().datetime(),
  }).strict()
);
const getSelection = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    canonicalRunId: v.string().uuid(),
    runId: v.string().min(1).max(256),
    kind: v.enum(["task", "workflow", "tool"]),
    attemptId: v.string().uuid(),
    requestSha256: v.string().regex(/^[a-f0-9]{64}$/),
  }).strict()
);
const now = Date.now, parseDate = Date.parse;

/** Consume only paired run authority; never send a source credential or accept a replacement selection. */
async function readProjectRunAdmission(
  input: {
    apiUrl: string;
    authToken: string;
    eventToken: string;
    projectId: string;
    canonicalRunId: string;
    runId: string;
    kind: "task" | "workflow" | "tool";
    attemptId: string;
    requestSha256: string;
    runtimeConfiguration: RuntimeConfigurationReference;
    signal: AbortSignal;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
  },
  operation: "consume" | "observe",
): Promise<Readonly<{ expiresAtMs: number; executionExpiresAtMs: number }>> {
  const expected = getSelection().parse({
    projectId: input.projectId,
    canonicalRunId: input.canonicalRunId,
    runId: input.runId,
    kind: input.kind,
    attemptId: input.attemptId,
    requestSha256: input.requestSha256,
  });
  const reference = snapshotRuntimeConfigurationReference(input.runtimeConfiguration);
  if (reference.projectId !== expected.projectId) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const authToken = input.authToken, eventToken = input.eventToken;
  if (
    ![authToken, eventToken].every((token) =>
      typeof token === "string" && token.length > 0 && token.length <= 16384 &&
      /^[\x21-\x7e]+$/.test(token)
    )
  ) {
    throw new TypeError("Invalid paired run credential");
  }
  return postRuntimeAdmission({
    url: runtimeAdmissionEndpoint(
      input.apiUrl,
      expected.canonicalRunId,
      operation === "observe" ? "project-admission/observe" : "project-admission",
    ),
    headers: {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
      "x-veryfront-run-event-token": eventToken,
    },
    body: privateJsonStringify({
      request_sha256: expected.requestSha256,
      runtime_configuration: reference,
    }),
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    fetch: input.fetch,
    validate(value) {
      const receipt = getReceipt().parse(value);
      if (
        receipt.identity.project_id !== expected.projectId ||
        receipt.identity.canonical_run_id !== expected.canonicalRunId ||
        receipt.identity.public_run_id !== expected.runId ||
        receipt.identity.kind !== expected.kind ||
        receipt.attempt_id !== expected.attemptId ||
        receipt.request_sha256 !== expected.requestSha256 ||
        Object.keys(reference).some((key) =>
          receipt.runtime_configuration[key as keyof typeof reference] !==
            reference[key as keyof typeof reference]
        )
      ) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
      const expiresAtMs = parseDate(receipt.expires_at);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now()) {
        throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
      }
      const executionExpiresAtMs = parseDate(receipt.execution_expires_at);
      if (
        !Number.isSafeInteger(executionExpiresAtMs) || executionExpiresAtMs <= now() ||
        executionExpiresAtMs - now() > 86_400_000
      ) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
      return Object.freeze({ expiresAtMs, executionExpiresAtMs });
    },
  });
}

/** Consume the dispatch once before allocation. Never retry an ambiguous claim. */
export function claimProjectRunBrokerAdmission(
  input: Parameters<typeof readProjectRunAdmission>[0],
) {
  return readProjectRunAdmission(input, "consume");
}
/** Recheck existing ownership only; never consumes admission or renews a credential/lease. */
export function observeProjectRunBrokerAdmission(
  input: Parameters<typeof readProjectRunAdmission>[0],
) {
  return readProjectRunAdmission(input, "observe");
}
