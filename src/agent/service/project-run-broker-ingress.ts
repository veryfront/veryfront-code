import { InternalAgentRequestBodyTooLargeError } from "#veryfront/internal-agents/request-body.ts";
import { requiresProjectRunSchemaCapture } from "../runtime/project-run-schema-capture.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { snapshotRuntimeConfigurationReference } from "../runtime/runtime-configuration-reference.ts";
import {
  consumeControlPlaneExecuteIngress,
  ControlPlaneRequestError,
  prepareControlPlaneExecuteIngress,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import type { HandlerContext } from "#veryfront/types";
import { BrokerIngressError } from "./broker-ingress.ts";

const getSelection = defineSchema((v) =>
  v.object({
    runId: v.string().min(1).max(256),
    canonicalRunId: v.string().uuid(),
    executionAttemptId: v.string().uuid(),
    projectId: v.string().uuid(),
    kind: v.enum(["task", "workflow", "tool"]),
    target: v.string().min(1).max(512),
    runtimeTargetKind: v.literal("environment"),
    runtimeTargetEnvironmentId: v.string().uuid(),
    runtimeTargetBranchId: v.null().optional(),
    schema_snapshot_protocol: v.literal(1).optional(),
  })
);
const consumed = new WeakSet<Request>();

/** Host-only selection before any project load. Does not consume API admission or allocate. */
export async function prepareProjectRunBrokerIngress(
  request: Request,
  context: Pick<HandlerContext, "adapter" | "projectSlug" | "projectId">,
  options: { signal?: AbortSignal; readTimeoutMs?: number } = {},
) {
  if (consumed.has(request)) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  // Reserve synchronously before signature IO: concurrent callers cannot read/consume twice.
  consumed.add(request);
  const match = /^\/api\/control-plane\/runs\/([^/]+)\/execute$/.exec(
    new URL(request.url).pathname,
  );
  if (request.method !== "POST" || !match?.[1]) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  let verified = consumeControlPlaneExecuteIngress(request, context, match[1]);
  if (!verified) {
    try {
      await prepareControlPlaneExecuteIngress(request, context, options);
      verified = consumeControlPlaneExecuteIngress(request, context, match[1]);
    } catch (error) {
      if (error instanceof InternalAgentRequestBodyTooLargeError) {
        throw new BrokerIngressError(413, "BROKER_INGRESS_BODY_TOO_LARGE");
      }
      if (error instanceof ControlPlaneRequestError) {
        if (error.status === 400) throw new BrokerIngressError(400, "BROKER_INGRESS_INVALID_BODY");
        if (error.status === 401 || error.status === 403) {
          throw new BrokerIngressError(error.status, "BROKER_INGRESS_AUTH_INVALID");
        }
      }
      throw error;
    }
  }
  if (!verified) throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  let decoded: ReturnType<typeof privateJsonParse>;
  try {
    decoded = privateJsonParse(verified.rawBody);
  } catch {
    throw new BrokerIngressError(400, "BROKER_INGRESS_INVALID_BODY");
  }
  const parsed = getSelection().safeParse(decoded);
  if (!parsed.success) throw new BrokerIngressError(400, "BROKER_INGRESS_INVALID_BODY");
  const selection = parsed.data;
  let reference: ReturnType<typeof snapshotRuntimeConfigurationReference>;
  try {
    reference = snapshotRuntimeConfigurationReference(decoded.runtimeConfiguration);
  } catch {
    throw new BrokerIngressError(400, "BROKER_INGRESS_INVALID_BODY");
  }
  if (
    selection.runId !== verified.runId || selection.projectId !== verified.projectId ||
    selection.projectId !== reference.projectId ||
    selection.runtimeTargetEnvironmentId !== reference.environmentId ||
    !selection.target.startsWith(`${selection.kind}:`) ||
    (requiresProjectRunSchemaCapture(selection.kind, selection.target) &&
      selection.schema_snapshot_protocol !== 1) ||
    (!requiresProjectRunSchemaCapture(selection.kind, selection.target) &&
      selection.schema_snapshot_protocol !== undefined)
  ) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const requestSha256 = await computeHash(verified.rawBody);
  request.signal.throwIfAborted();
  options.signal?.throwIfAborted();
  if (verified.claims.exp <= Date.now() / 1000) {
    throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  }
  return Object.freeze({
    ...selection,
    runtimeConfiguration: reference,
    requestSha256,
    rawBody: verified.rawBody,
    projectSlug: verified.projectSlug,
    signatureExpiresAtMs: verified.claims.exp * 1000,
  });
}
