import {
  type HostedKnowledgeLookup,
  prepareHostedKnowledgeLookup,
  type VerifiedIntegrationHelper,
  verifyIntegrationHelperCredential,
} from "#veryfront/knowledge/hosted-runtime-lookup.ts";
import { isHostedConfigRequestCancellation } from "#veryfront/config/request-cancellation.ts";
import type { HostedServiceRunEventAppendTokenResult } from "#veryfront/agent/service/auth.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import {
  type ControlPlaneClaims,
  ControlPlaneProjectMetadataRequestSchema,
  type ControlPlaneSurface,
  verifyControlPlaneJws,
} from "#veryfront/channels/control-plane.ts";
import { getHostBootEnv, getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  INGRESS_HELPER_TOKEN_HEADER,
  INGRESS_SOURCE_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import {
  readPlatformToolDependencies,
  type VerifiedPlatformToolDependencies,
} from "#veryfront/agent/service/platform-tool-dependency-claims.ts";
import {
  INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "./request-body.ts";
import type { HandlerContext } from "#veryfront/types";
import { serverLogger } from "#veryfront/utils";
import { HTTP_INTERNAL_SERVER_ERROR } from "#veryfront/utils/constants/index.ts";

import { getRecoveryAdmissionSchema, type RecoveryAdmission } from "./recovery-admission-schema.ts";

const CONTROL_PLANE_JWS_HEADER = "x-veryfront-control-plane-jws";
const MAX_CONTROL_PLANE_SIGNATURE_AGE_SECONDS = 60;
const CONTROL_PLANE_SIGNING_KEY_ENV = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
const logger = serverLogger.component("internal-agents-auth");

/** Authenticate host metadata against the exact body, operation, subject and source project. */
export async function authenticateControlPlaneProjectMetadataRequest(
  req: Request,
  ctx: HandlerContext,
  rawBody: string,
) {
  const payload = ControlPlaneProjectMetadataRequestSchema.parse(JsonParse(rawBody));
  const claims = await verifyControlPlaneRequest(req, ctx, rawBody, {
    expectedSubject: payload.requestId,
    expectedSurface: payload.surface as ControlPlaneSurface,
  });
  if (
    payload.projectId !== claims.project_id ||
    (ctx.projectId !== undefined && payload.projectId !== ctx.projectId)
  ) {
    throw new ControlPlaneRequestError(401, "Invalid control-plane signature");
  }
  return payload;
}
const IntrinsicReflectApply = Reflect.apply;
const JsonParse = JSON.parse;
const DateNow = Date.now;
const ObjectFreeze = Object.freeze;
const ObjectHasOwn = Object.hasOwn;
const ArrayIsArray = Array.isArray;
const verifiedPlatformGrants = createPrivateWeakStore<
  object,
  Readonly<
    {
      projectId: string;
      runId: string;
      agentId: string;
      expiresAt: number;
      dependencies: VerifiedPlatformToolDependencies;
    }
  >
>();

const verifiedRecoveryGrants = createPrivateWeakStore<object, RecoveryAdmission>();

/** Only an exact-body signature from the operator boot key can carry recovery authority. */
export function getVerifiedControlPlaneRecoveryAdmission(
  claims: VerifiedControlPlaneRequestClaims,
): RecoveryAdmission | undefined {
  const grant = verifiedRecoveryGrants.get(claims);
  if (grant && grant.expiresAt <= DateNow() / 1000) {
    throw new Error("Managed recovery admission expired");
  }
  return grant;
}

/** Read a private exact-body operator grant. Compatibility adapter signatures cannot mint it. */
export function getVerifiedControlPlanePlatformDependencies(
  claims: VerifiedControlPlaneRequestClaims | HostedServiceRunEventAppendTokenResult,
  scope: { projectId: string; runId: string; agentId: string },
): VerifiedPlatformToolDependencies | undefined {
  const grant = verifiedPlatformGrants.get(claims);
  return grant && grant.expiresAt > DateNow() / 1000 && grant.projectId === scope.projectId &&
      grant.runId === scope.runId && grant.agentId === scope.agentId
    ? grant.dependencies
    : undefined;
}

declare const verifiedControlPlaneRequestBrand: unique symbol;

export type VerifiedControlPlaneRequestClaims = ControlPlaneClaims & {
  readonly [verifiedControlPlaneRequestBrand]: true;
};

export interface VerifiedControlPlaneCacheCredential {
  readonly token: string;
  readonly projectId: string;
  readonly projectSlug: string;
}

interface VerifiedControlPlaneCacheCredentialGrant {
  readonly credential: VerifiedControlPlaneCacheCredential | null;
  readonly expiresAt: number;
}

const verifiedCacheCredentials = new WeakMap<
  VerifiedControlPlaneRequestClaims,
  VerifiedControlPlaneCacheCredentialGrant
>();

/**
 * The shared-source read credential, from its ingress header only. A body
 * that carries `credentials.sourceAuthToken` grants nothing; the invocation
 * parse rejects that request (veryfront-issue-inbox#4594).
 */
function sourceCacheToken(
  credentials: Record<string, unknown>,
  headerSourceToken: string | null,
): unknown {
  if (ObjectHasOwn(credentials, "sourceAuthToken")) return undefined;
  return headerSourceToken ?? undefined;
}

function extractVerifiedCacheCredential(
  rawBody: string,
  claims: ControlPlaneClaims,
  headerSourceToken: string | null,
): VerifiedControlPlaneCacheCredential | null {
  try {
    const body = IntrinsicReflectApply(JsonParse, JSON, [rawBody]) as Record<string, unknown>;
    const credentials = body.credentials;
    if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) {
      return null;
    }

    const token = body.sourceProject
      ? sourceCacheToken(credentials as Record<string, unknown>, headerSourceToken)
      : (credentials as Record<string, unknown>).authToken;
    if (typeof token !== "string" || token.length === 0) return null;

    return Object.freeze({
      token,
      projectId: claims.project_id,
      projectSlug: claims.aud,
    });
  } catch {
    return null;
  }
}

export function consumeVerifiedControlPlaneCacheCredential(
  claims: VerifiedControlPlaneRequestClaims,
): VerifiedControlPlaneCacheCredential | null {
  const grant = verifiedCacheCredentials.get(claims);
  verifiedCacheCredentials.delete(claims);
  if (!grant || grant.expiresAt <= Math.floor(Date.now() / 1000)) return null;
  return grant.credential;
}

const verifiedKnowledgeLookups = createPrivateWeakStore<
  VerifiedControlPlaneRequestClaims,
  { readonly lookup: HostedKnowledgeLookup | null; readonly expiresAt: number } | null
>();

/** Consume the host-only exact-body native invocation capability once. */
export function consumeVerifiedControlPlaneKnowledgeLookup(
  claims: VerifiedControlPlaneRequestClaims,
): HostedKnowledgeLookup | null {
  const grant = verifiedKnowledgeLookups.get(claims);
  verifiedKnowledgeLookups.set(claims, null);
  return grant && grant.expiresAt > DateNow() / 1000 ? grant.lookup : null;
}

const verifiedIntegrationHelpers = createPrivateWeakStore<
  VerifiedControlPlaneRequestClaims,
  VerifiedIntegrationHelper | null
>();

/** Consume the host-only scoped integration helper of this exact signed request once. */
export function consumeVerifiedControlPlaneIntegrationHelper(
  claims: VerifiedControlPlaneRequestClaims,
): VerifiedIntegrationHelper | null {
  const helper = verifiedIntegrationHelpers.get(claims);
  verifiedIntegrationHelpers.set(claims, null);
  return helper && helper.expiresAt > DateNow() / 1000 ? helper : null;
}

export class ControlPlaneRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ControlPlaneRequestError";
  }
}

export function getControlPlaneVerificationPublicKey(
  ctx: Pick<HandlerContext, "adapter">,
): string | undefined {
  // Project env overlays intentionally hide host secrets from request-scoped reads.
  // Control-plane verification is framework-owned config, so it must fall back to
  // the host environment when the runtime adapter env is overlay-aware.
  return ctx.adapter.env.get(CONTROL_PLANE_SIGNING_KEY_ENV) ??
    getHostEnv(CONTROL_PLANE_SIGNING_KEY_ENV);
}

function readControlPlaneBody(rawBody: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = IntrinsicReflectApply(JsonParse, JSON, [rawBody]);
    if (parsed !== null && typeof parsed === "object" && !ArrayIsArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A valid signature can cover a plain cancel or malformed resume body.
    // The handler owns payload validation; no dependency grant is minted.
  }
  return undefined;
}

function readPlatformDependencyScope(
  body: Record<string, unknown>,
  claims: ControlPlaneClaims,
): { projectId: string; runId: string; agentId: string } {
  const run = readOwnDataProperty(body, "run", "Platform dependency scope");
  const project = readOwnDataProperty(run, "project", "Platform dependency scope");
  const runId = readOwnDataProperty(run, "runId", "Platform dependency scope");
  const agentId = readOwnDataProperty(run, "agentId", "Platform dependency scope");
  const projectId = readOwnDataProperty(project, "projectId", "Platform dependency scope");
  let authenticatedProjectId = projectId;
  if (ObjectHasOwn(body, "sourceProject") || ObjectHasOwn(body, "executionProject")) {
    const sourceProject = readOwnDataProperty(
      body,
      "sourceProject",
      "Platform dependency scope",
    );
    const executionProject = readOwnDataProperty(
      body,
      "executionProject",
      "Platform dependency scope",
    );
    authenticatedProjectId = readOwnDataProperty(
      sourceProject,
      "projectId",
      "Platform dependency scope",
    );
    const executionProjectId = readOwnDataProperty(
      executionProject,
      "projectId",
      "Platform dependency scope",
    );
    if (executionProjectId !== projectId) {
      throw new Error("Platform dependency scope is invalid");
    }
  }
  if (
    typeof runId !== "string" || runId !== claims.sub ||
    typeof agentId !== "string" || typeof projectId !== "string" ||
    authenticatedProjectId !== claims.project_id
  ) throw new Error("Platform dependency scope is invalid");
  return { projectId, runId, agentId };
}

function readControlPlaneRequestContext(req: Request, ctx: Pick<HandlerContext, "projectSlug">) {
  const projectSlug = ctx.projectSlug;
  if (!projectSlug) {
    throw new ControlPlaneRequestError(400, "Project context is unavailable");
  }

  const controlPlaneJws = req.headers.get(CONTROL_PLANE_JWS_HEADER);
  if (!controlPlaneJws) {
    throw new ControlPlaneRequestError(401, "Missing control-plane signature");
  }

  return { projectSlug, controlPlaneJws };
}

function requirePinnedRecoveryKey(pinnedKey: string | undefined): asserts pinnedKey is string {
  if (!pinnedKey) throw new Error("Managed recovery requires the pinned operator signing key");
}

function retainRecoveryAdmission(
  admission: RecoveryAdmission,
  claims: ControlPlaneClaims,
  verifiedClaims: VerifiedControlPlaneRequestClaims,
): void {
  if (
    admission.identity.publicRunId !== claims.sub ||
    admission.sourceBinding.projectId !== claims.project_id ||
    admission.expiresAt > claims.exp || admission.expiresAt <= DateNow() / 1000
  ) throw new Error("Managed recovery admission scope is invalid");
  ObjectFreeze(admission.identity);
  ObjectFreeze(admission.generation);
  ObjectFreeze(admission.sourceBinding);
  verifiedRecoveryGrants.set(verifiedClaims, ObjectFreeze(admission));
}

async function verifyOperatorSignature(
  signature: string,
  rawBody: string,
  verificationOptions: Parameters<typeof verifyControlPlaneJws>[2],
  publicKeyPem: string,
): Promise<boolean> {
  try {
    await verifyControlPlaneJws(signature, rawBody, { ...verificationOptions, publicKeyPem });
    return true;
  } catch {
    // Adapter compatibility never grants platform dependencies.
    return false;
  }
}

export async function verifyControlPlaneRequest(
  req: Request,
  ctx: Pick<HandlerContext, "adapter" | "projectSlug" | "projectId">,
  rawBody: string,
  options: {
    expectedSubject?: string;
    expectedSurface?: ControlPlaneSurface;
  } = {},
): Promise<VerifiedControlPlaneRequestClaims> {
  const hostPublicKeyPem = getHostEnv(CONTROL_PLANE_SIGNING_KEY_ENV);
  const publicKeyPem = getControlPlaneVerificationPublicKey(ctx);
  if (!publicKeyPem) {
    throw new ControlPlaneRequestError(
      HTTP_INTERNAL_SERVER_ERROR,
      "Control-plane verification is not configured",
    );
  }

  const { projectSlug, controlPlaneJws } = readControlPlaneRequestContext(req, ctx);
  const headerSourceToken = readIngressCredential(req, INGRESS_SOURCE_TOKEN_HEADER);

  try {
    const requestMethod = req.method;
    const requestPath = new URL(req.url).pathname;
    const verificationOptions = Object.freeze({
      audience: projectSlug,
      expectedProjectId: ctx.projectId,
      expectedSubject: options.expectedSubject,
      expectedSurface: options.expectedSurface,
      publicKeyPem,
      maxAgeSeconds: MAX_CONTROL_PLANE_SIGNATURE_AGE_SECONDS,
      requestMethod,
      requestPath,
    });
    const claims = await verifyControlPlaneJws(
      controlPlaneJws,
      rawBody,
      verificationOptions,
    );
    const verifiedClaims = claims as VerifiedControlPlaneRequestClaims;
    // This new authority uses the operator's value captured before tenant env
    // loading. Legacy transport/cache compatibility deliberately stays separate.
    const pinnedKey = getHostBootEnv("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
    const body = readControlPlaneBody(rawBody);
    if (body && ObjectHasOwn(body, "managedRecoveryAdmission")) {
      // A recovery request may never fall back to ordinary execution authority.
      requirePinnedRecoveryKey(pinnedKey);
      // Adapter compatibility keys are not operator recovery authority.
      await verifyControlPlaneJws(controlPlaneJws, rawBody, {
        ...verificationOptions,
        publicKeyPem: pinnedKey,
      });
      const admission = getRecoveryAdmissionSchema().parse(
        readOwnDataProperty(body, "managedRecoveryAdmission", "Managed recovery admission"),
      );
      retainRecoveryAdmission(admission, claims, verifiedClaims);
    }

    if (body && ObjectHasOwn(body, "platformToolDependencies")) {
      const dependencies = readPlatformToolDependencies(
        readOwnDataProperty(body, "platformToolDependencies", "Platform dependencies"),
      );
      if (
        pinnedKey && (pinnedKey === publicKeyPem || await verifyOperatorSignature(
          controlPlaneJws,
          rawBody,
          verificationOptions,
          pinnedKey,
        ))
      ) {
        const { projectId, runId, agentId } = readPlatformDependencyScope(body, claims);
        verifiedPlatformGrants.set(
          verifiedClaims,
          ObjectFreeze({
            projectId,
            runId,
            agentId,
            expiresAt: claims.exp,
            dependencies,
          }),
        );
      }
    }
    let hostVerified = hostPublicKeyPem === publicKeyPem && Boolean(hostPublicKeyPem);
    if (hostPublicKeyPem && !hostVerified) {
      try {
        await verifyControlPlaneJws(controlPlaneJws, rawBody, {
          ...verificationOptions,
          publicKeyPem: hostPublicKeyPem,
        });
        hostVerified = true;
      } catch {
        // Compatibility verification can still succeed through the adapter,
        // but only the host key may mint the cache credential capability.
      }
    }
    verifiedCacheCredentials.set(
      verifiedClaims,
      Object.freeze({
        credential: hostVerified
          ? extractVerifiedCacheCredential(rawBody, claims, headerSourceToken)
          : null,
        expiresAt: claims.exp,
      }),
    );
    const operatorSigned = pinnedKey
      ? pinnedKey === publicKeyPem ||
        await verifyOperatorSignature(controlPlaneJws, rawBody, verificationOptions, pinnedKey)
      : false;
    const ingressApiToken = readIngressCredential(req, INGRESS_API_TOKEN_HEADER);
    const ingressHelperToken = readIngressCredential(req, INGRESS_HELPER_TOKEN_HEADER);
    verifiedKnowledgeLookups.set(
      verifiedClaims,
      ObjectFreeze({
        lookup: operatorSigned
          ? await prepareHostedKnowledgeLookup(
            rawBody,
            {
              projectId: claims.project_id,
              projectReference: claims.aud,
              runId: claims.sub,
            },
            ingressApiToken,
            headerSourceToken,
            ingressHelperToken,
          )
          : null,
        expiresAt: claims.exp,
      }),
    );
    verifiedIntegrationHelpers.set(
      verifiedClaims,
      operatorSigned
        ? await verifyIntegrationHelperCredential(
          rawBody,
          { projectId: claims.project_id, runId: claims.sub },
          ingressApiToken,
          ingressHelperToken,
        )
        : null,
    );
    return verifiedClaims;
  } catch (error) {
    // verifyControlPlaneJws performs only crypto and claim validation with no
    // external I/O — any error it throws means the signature is invalid.
    // Mapping all errors to 401 is the safe-fail path: it avoids leaking
    // internal error detail and doesn't depend on message-string matching
    // that breaks when upstream wording changes.
    logger.warn("Invalid control-plane signature", {
      error,
      projectSlug,
      expectedSubject: options.expectedSubject,
      expectedSurface: options.expectedSurface,
    });
    throw new ControlPlaneRequestError(401, "Invalid control-plane signature");
  }
}

interface ExecuteIngressReceipt {
  readonly rawBody: string;
  readonly claims: VerifiedControlPlaneRequestClaims;
  readonly projectSlug: string;
  readonly projectId: string;
  readonly runId: string;
}
const executeIngressReceipts = createPrivateWeakStore<Request, ExecuteIngressReceipt | null>();

/** Authenticate before any tenant filesystem/configuration work. No client-visible receipt. */
export async function prepareControlPlaneExecuteIngress(
  req: Request,
  ctx: Pick<HandlerContext, "adapter" | "projectSlug" | "projectId">,
  options: { signal?: AbortSignal; readTimeoutMs?: number } = {},
): Promise<void> {
  const path = new URL(req.url).pathname;
  const match = /^\/api\/control-plane\/runs\/([^/]+)\/execute$/.exec(path);
  if (req.method !== "POST" || !match || !match[1]) return;
  if (executeIngressReceipts.get(req) !== undefined) {
    throw new ControlPlaneRequestError(401, "Control-plane request already admitted");
  }
  if (!ctx.projectSlug || !ctx.projectId) {
    throw new ControlPlaneRequestError(401, "Control-plane project context is unavailable");
  }
  const runId = match[1];
  const timeoutMs = options.readTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30000) {
    throw new TypeError("Invalid project run ingress body timeout");
  }
  const readSignal = AbortSignal.any([
    req.signal,
    AbortSignal.timeout(timeoutMs),
    ...(options.signal ? [options.signal] : []),
  ]);
  let rawBody: string;
  try {
    rawBody = await readInternalAgentRequestBody(req, INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES, {
      signal: readSignal,
    });
  } catch (error) {
    if (
      error instanceof InternalAgentRequestBodyTooLargeError ||
      isHostedConfigRequestCancellation(error)
    ) throw error;
    // Match the execute handler's opaque client error for malformed/cancelled reads.
    throw new ControlPlaneRequestError(400, "Invalid project run execute request");
  }
  const claims = await verifyControlPlaneRequest(req, ctx, rawBody, {
    expectedSubject: runId,
    expectedSurface: "studio",
  });
  const body = readControlPlaneBody(rawBody);
  if (body) {
    const protocol = readOwnDataProperty(
      body,
      "schema_snapshot_protocol",
      "Schema snapshot protocol",
      false,
    );
    if (protocol !== undefined && protocol !== 1) {
      throw new ControlPlaneRequestError(400, "Unsupported schema snapshot protocol");
    }
  }
  if (
    !body || readOwnDataProperty(body, "projectId", "Project", false) !== ctx.projectId ||
    readOwnDataProperty(body, "runId", "Run", false) !== runId
  ) {
    throw new ControlPlaneRequestError(401, "Invalid control-plane signature");
  }
  executeIngressReceipts.set(
    req,
    ObjectFreeze({
      rawBody,
      claims,
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      runId,
    }),
  );
}

/** Consume once on the identical Request and routed identity; never refresh signature time. */
export function consumeControlPlaneExecuteIngress(
  req: Request,
  ctx: Pick<HandlerContext, "projectSlug" | "projectId">,
  runId: string,
): ExecuteIngressReceipt | undefined {
  const receipt = executeIngressReceipts.get(req);
  if (receipt === undefined) return undefined;
  executeIngressReceipts.set(req, null);
  if (
    !receipt || receipt.projectSlug !== ctx.projectSlug || receipt.projectId !== ctx.projectId ||
    receipt.runId !== runId || receipt.claims.exp <= DateNow() / 1000
  ) {
    throw new ControlPlaneRequestError(401, "Invalid control-plane ingress receipt");
  }
  return receipt;
}
