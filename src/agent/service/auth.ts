import { LEGACY_SESSION, readPlatformCookie } from "#veryfront/security/http/project-cookies.ts";
import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { readIngressCredential } from "#veryfront/security/http/ingress-credentials.ts";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { Buffer as NativeBuffer } from "node:buffer";
import { filterPrivateArray, somePrivateArray } from "#veryfront/security/private-array.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import type { RuntimeRunAgentInput } from "#veryfront/internal-agents/schema.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import type { AuthProvider, TokenPayload } from "#veryfront/extensions/auth/index.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import { isSafeHostedJwtVerificationEnvironment } from "./jwt-verification-environment.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  readPlatformToolDependencies,
  type VerifiedPlatformToolDependencies,
} from "./platform-tool-dependency-claims.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  isAdmittedRequestToken,
  matchesTokenBinding,
  readTokenType,
  RUN_BINDING,
  RUN_CONTROL_BINDING,
  RUN_EVENTS_BINDING,
} from "./token-binding.ts";
import {
  getVerifiedControlPlanePlatformDependencies,
  type VerifiedControlPlaneRequestClaims,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import type { RemoteToolSource } from "#veryfront/tool/types.ts";
import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";

const PublicKey = createPublicKey;
const VerifySignature = verifySignature;
const BufferFrom = NativeBuffer.from;
const BufferToString = NativeBuffer.prototype.toString;
const ResponseJson = Response.prototype.json;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const DateNow = Date.now;
const NumberIsFinite = Number.isFinite;
const RequestHeadersGetter = resolveInheritedGetter(Request.prototype, "headers");
const HeadersGet = Headers.prototype.get;
const RegExpExec = RegExp.prototype.exec;
const StringStartsWith = String.prototype.startsWith;
const StringSlice = String.prototype.slice;
const ObjectFreeze = Object.freeze;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
const StringIndexOf = String.prototype.indexOf;
const NativeURL = URL;
const URLOrigin = Object.getOwnPropertyDescriptor(NativeURL.prototype, "origin")!.get!;
const AbortSignalTimeout = AbortSignal.timeout;
const ResponseOk = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;

type PlatformDependencyScope = Readonly<{ projectId: string; runId: string; agentId: string }>;
type HostedWriterScope = Readonly<{ projectId: string; runId: string; agentId?: string }>;
const verifiedHostedWriterScopes = createPrivateWeakStore<object, HostedWriterScope>();
const verifiedPlatformDependencies = createPrivateWeakStore<
  object,
  PlatformDependencyScope & { dependencies: VerifiedPlatformToolDependencies }
>();
const platformDependencyStorage = new AsyncLocalStorage<
  {
    active: boolean;
    scope: PlatformDependencyScope;
    dependencies: VerifiedPlatformToolDependencies;
    sources: readonly RemoteToolSource[];
  }
>();
const StorageRun = AsyncLocalStorage.prototype.run;
const StorageGet = AsyncLocalStorage.prototype.getStore;

/** Run host execution under an original verified grant; a cloned result cannot admit execution. */
export async function runWithVerifiedPlatformToolDependencies<T>(
  verification: HostedServiceRunEventAppendTokenResult | VerifiedControlPlaneRequestClaims,
  scope: PlatformDependencyScope,
  execute: () => Promise<T>,
): Promise<T> {
  const runner = createVerifiedPlatformToolDependencyRunner(verification, scope);
  try {
    return await runner.run(execute);
  } finally {
    runner.revoke();
  }
}

/** Private host lifetime adapter; never passed to tenant tool context or JSON transport. */
export function createVerifiedPlatformToolDependencyRunner(
  verification: HostedServiceRunEventAppendTokenResult | VerifiedControlPlaneRequestClaims,
  scope: PlatformDependencyScope,
): Readonly<
  {
    run<T>(execute: () => Promise<T>): Promise<T>;
    revoke(): void;
    captureSource(source: RemoteToolSource): void;
  }
> {
  const dependencies = getVerifiedPlatformToolDependencies(verification, scope);
  if (dependencies === undefined) throw new Error("Platform dependency authority is unavailable");
  const state = {
    active: true,
    scope: ObjectFreeze({ ...scope }),
    dependencies,
    sources: [] as readonly RemoteToolSource[],
  };
  return ObjectFreeze({
    run<T>(execute: () => Promise<T>): Promise<T> {
      if (!state.active) throw new Error("Platform dependency authority is no longer active");
      return ReflectApply(StorageRun, platformDependencyStorage, [state, execute]) as Promise<T>;
    },
    revoke() {
      state.active = false;
    },
    captureSource(source: RemoteToolSource) {
      if (!state.active || !hasTrustedPlatformSource(source)) {
        throw new Error("Untrusted platform dependency source");
      }
      state.sources = ObjectFreeze([...state.sources, source]);
    },
  });
}

type PlatformDependencyRunner = ReturnType<typeof createVerifiedPlatformToolDependencyRunner>;
const platformDependencyOwners = createPrivateWeakStore<
  RuntimeRunAgentInput,
  PlatformDependencyRunner
>();

/** Bind an actual host execution object; JSON clones and public context cannot acquire the grant. */
export function registerPlatformDependencyOwner(
  owner: RuntimeRunAgentInput,
  verification: HostedServiceRunEventAppendTokenResult | VerifiedControlPlaneRequestClaims,
  scope: PlatformDependencyScope,
): void {
  platformDependencyOwners.set(
    owner,
    createVerifiedPlatformToolDependencyRunner(verification, scope),
  );
}

export function capturePlatformDependencySource(
  owner: RuntimeRunAgentInput,
  source: RemoteToolSource,
): void {
  const runner = platformDependencyOwners.get(owner);
  if (!runner) throw new Error("Platform dependency owner is unavailable");
  runner.captureSource(source);
}

export function runWithPlatformDependencyOwner<T>(
  owner: RuntimeRunAgentInput,
  execute: () => Promise<T>,
): Promise<T> {
  const runner = platformDependencyOwners.get(owner);
  return runner ? runner.run(execute) : execute();
}

export function revokePlatformDependencyOwner(owner: RuntimeRunAgentInput): void {
  platformDependencyOwners.get(owner)?.revoke();
}

/** Private runtime-only source lookup; never placed in application configuration or context. */
export function getActivePlatformDependencySources(
  scope: { projectId?: string; runId?: string; agentId?: string },
): readonly RemoteToolSource[] {
  const state = ReflectApply(StorageGet, platformDependencyStorage, []) as ReturnType<
    typeof platformDependencyStorage.getStore
  >;
  return state?.active && state.scope.projectId === scope.projectId &&
      state.scope.runId === scope.runId && state.scope.agentId === scope.agentId
    ? state.sources
    : [];
}

/** Internal runtime lookup, bound to the current authenticated project, run and agent. */
export function getActivePlatformToolDependencies(
  scope: { projectId?: string; runId?: string; agentId?: string },
): VerifiedPlatformToolDependencies | undefined {
  const state = ReflectApply(StorageGet, platformDependencyStorage, []) as ReturnType<
    typeof platformDependencyStorage.getStore
  >;
  return state?.active && state.scope.projectId === scope.projectId &&
      state.scope.runId === scope.runId && state.scope.agentId === scope.agentId
    ? state.dependencies
    : undefined;
}

/** Check original verified writer provenance even when this run declares no dependencies. */
export function hasVerifiedHostedPlatformDependencyWriter(
  verification: HostedServiceRunEventAppendTokenResult,
  scope: HostedWriterScope,
): boolean {
  const verified = verifiedHostedWriterScopes.get(verification);
  return verified?.projectId === scope.projectId && verified.runId === scope.runId &&
    (scope.agentId === undefined || verified.agentId === scope.agentId);
}

/** Read host-owned grants only from the original signature-verification result and exact scope. */
export function getVerifiedPlatformToolDependencies(
  verification: HostedServiceRunEventAppendTokenResult | VerifiedControlPlaneRequestClaims,
  scope: PlatformDependencyScope,
): VerifiedPlatformToolDependencies | undefined {
  const bound = verifiedPlatformDependencies.get(verification);
  return bound?.projectId === scope.projectId && bound.runId === scope.runId &&
      bound.agentId === scope.agentId
    ? bound.dependencies
    : getVerifiedControlPlanePlatformDependencies(verification, scope);
}

function readRequestHeader(request: Request, name: string): string | null {
  if (!RequestHeadersGetter) return null;
  const headers = ReflectApply(RequestHeadersGetter, request, []) as Headers;
  return ReflectApply(HeadersGet, headers, [name]) as string | null;
}

/** Public API contract for hosted service auth error code. */
export type HostedServiceAuthErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "SERVER_ERROR";

/** Error shape for hosted service auth. */
export class HostedServiceAuthError extends Error {
  readonly statusCode: number;
  readonly errorCode: HostedServiceAuthErrorCode;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HostedServiceAuthError";
    this.statusCode = statusCode;
    this.errorCode = statusCode === 401 ? "UNAUTHENTICATED" : "FORBIDDEN";
  }
}

/** Error shape for is hosted service auth. */
export function isHostedServiceAuthError(
  error: unknown,
): error is HostedServiceAuthError {
  return error instanceof HostedServiceAuthError;
}

export const AgentServiceAuthError = HostedServiceAuthError;
export type AgentServiceAuthError = HostedServiceAuthError;

/** Request payload for hosted service authenticated. */
export type HostedServiceAuthenticatedRequest = {
  authToken: string;
  userId: string;
};

/** Claims that bind an internal run-event append token to one durable run. */
export type HostedServiceRunEventAppendTokenInput = {
  token: string;
  projectId: string;
  runId: string;
  agentId?: string;
};

/**
 * Outcome of verifying an internal run-event append token.
 *
 * `integrationTools` carries the server-resolved integration tool grant. It is
 * read from the signed token rather than the request body, so a caller cannot
 * widen its own grant by editing what it posts.
 */
export type HostedServiceRunEventAppendTokenResult = {
  verified: boolean;
  integrationTools?: readonly string[];
  /** SHA-256 of the exact checkpointed resume call, carried by the signed token. */
  resumeToolCallSha256?: string;
  /** SHA-256 of the run's latest tool exposure checkpoint, carried by the signed token. */
  toolExposureCheckpointSha256?: string;
  rootRunId?: string;
  taskInputSha256?: string;
  taskInputRootRunId?: string;
};

/**
 * Verifiers may return a bare boolean; the richer result is optional so existing
 * host implementations keep working unchanged.
 */
export type HostedServiceRunEventAppendTokenVerification =
  | boolean
  | HostedServiceRunEventAppendTokenResult;

/** Normalize either verifier shape into the richer result. */
export function toRunEventAppendTokenResult(
  verification: HostedServiceRunEventAppendTokenVerification,
): HostedServiceRunEventAppendTokenResult {
  return typeof verification === "boolean" ? { verified: verification } : verification;
}

/** Error shape for hosted service jwt. */
export type HostedServiceJwtError = {
  statusCode: number;
  errorCode: HostedServiceAuthErrorCode;
  message: string;
};

/** Result returned from hosted service jwt. */
export type HostedServiceJwtResult =
  | {
    success: true;
    userId: string;
    email: string;
    token: string;
    /** The bearer names a service account as its own actor, not a person. */
    serviceAccount?: true;
  }
  | { success: false; error: HostedServiceJwtError };

/** Error shape for hosted service project access. */
export type HostedServiceProjectAccessError = {
  statusCode: number;
  errorCode: HostedServiceAuthErrorCode;
  message: string;
};

/** Result returned from hosted service project access. */
export type HostedServiceProjectAccessResult =
  | { success: true; projectId: string; projectSlug?: string }
  | { success: false; error: HostedServiceProjectAccessError };

/** Configuration used by hosted service auth. */
export type HostedServiceAuthConfig = {
  OAUTH_PUBLIC_KEY?: string | null;
  SERVICE_ACCOUNT_VERYFRONT_SERVER_ID?: string | null;
  NODE_ENV?: string | null;
  /**
   * Local development only: accept service JWTs without signature verification when no public key is
   * configured. Ignored when `NODE_ENV` is `production`. Unset, a missing public key refuses every token.
   */
  VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT?: boolean | null;
  VERYFRONT_API_URL: string;
};

/** Public API contract for hosted service auth logger. */
export type HostedServiceAuthLogger = {
  info?: (message: string, metadata?: Record<string, unknown>) => void;
  debug?: (message: string, metadata?: Record<string, unknown>) => void;
  error?: (message: string, metadata?: Record<string, unknown>) => void;
};

/** Public API contract for hosted service auth trace. */
export type HostedServiceAuthTrace = <TResult>(
  operationName: string,
  operation: () => Promise<TResult>,
) => Promise<TResult>;

/** Public API contract for hosted service auth fetch. */
export type HostedServiceAuthFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type HostedServiceJwtVerifier = Pick<AuthProvider, "verifyWithPublicKey">;

type AuthJwtExtensionModule = {
  createAuthProvider: (options?: Record<string, unknown>) => HostedServiceJwtVerifier;
};

const RUN_EVENT_WRITER_TOKEN_USE = "run_event_writer";
// Remove V1 only after API, Framework, and Agent all
// emit and accept the V2 `scopes` contract in every deployed environment.
const RUN_EVENT_WRITER_V1_SCOPES = ["projects:read", "runs:write"] as const;
const RUN_EVENT_WRITER_V2_SCOPES = ["agent-runs:events:append"] as const;

// Cross-repo claim contract for `mintRuntimeCancellationAuthToken`
// (veryfront-api `src/usecases/agent-execution/runtime-auth-token.ts`). Pinned
// by `tests/fixtures/contracts/api-run-cancellation-jwt-payload.json`, which
// carries payloads captured from that producer: changing any constant below
// without the API fails the contract tests instead of silently 403ing every
// Stop while the API finalizes the run cancelled locally.
//
// `mintProjectScopedServiceToken` stamps this use on every project-bound
// cancellation bearer (its `tokenUse` default, veryfront-api
// `src/usecases/auth/mint-project-scoped-service-token.ts`). Other uses —
// `run_event_writer`, the inference uses — are not cancellation authority.
const PROJECT_SCOPED_SERVICE_ACCOUNT_TOKEN_USE = "project_scoped_service_account";
// veryfront-api `RUNTIME_SCOPES.runsCancel`.
const PROJECT_CANCELLATION_SCOPES = ["projects:read"] as const;
// The narrow projectless bearer (veryfront-issue-inbox#4914), minted by
// veryfront-api `mintProjectlessRunCancellationToken` when the producer's
// `PROJECTLESS_RUN_CANCELLATION_TOKEN_MODE` is `cancellation_only`. It names
// the run and its requester and carries no scope. `verifyRunCancellationToken`
// accepts it for that one run, and the API refuses the use on every surface.
// The base authenticator (`verifyJwt`, `authenticateRequest`) refuses the use
// too (veryfront-issue-inbox#4962): it identifies nobody on any other route.
// Only the request the run cancellation route authenticates, registered with
// `admitRunCancellationBearer`, passes, and `verifyRunCancellationToken` then
// decides. It is the only projectless cancellation bearer: the legacy shape, a
// plain user session (`mintAuthenticatedUserToken`) with no `tokenUse`, is
// refused for cancellation because every producer mints this one
// (veryfront-api#8824).
const PROJECTLESS_RUN_CANCELLATION_TOKEN_USE = "projectless_run_cancellation";
const PROJECTLESS_RUN_CANCELLATION_SCOPES: readonly string[] = [];

// Cross-repo claim contract for the resume bearer `resumeRuntimeAgentRun`
// signs (veryfront-api `src/usecases/agents/runtime-agent-run-client.ts`),
// pinned by `tests/fixtures/contracts/api-run-resume-jwt-payload.json`.
//
// Resume has no separate mint: the API signs it with the same run-bound
// service credentials as the stream, choosing the run-scoped shape when the
// run carries an actor service account and grant, and the project-scoped shape
// otherwise. `resumeRuntimeAgentRun` refuses a projectless run before minting,
// so a resume bearer always carries a project.
const RUN_SCOPED_SERVICE_ACCOUNT_TOKEN_USE = "run_scoped_service_account";
// veryfront-api `RUNTIME_SCOPES.runsResume`. The project-scoped mint sorts this
// set and the run-scoped mint does not, so the comparison is order insensitive.
const RUN_RESUME_SCOPES = [
  "projects:read",
  "files:read",
  "pages:read",
  "components:read",
  "cache:read",
  "cache:write",
  "conversations:read",
  "conversations:write",
  "runs:read",
] as const;

// The requests the run cancellation route is authenticating. Membership is the
// only way past the base authenticator's refusal of the cancellation-only
// bearer, so it is keyed by request identity and never by method or path: a
// route that does not register its request cannot admit the bearer by accident.
const runCancellationAuthenticationRequests = createPrivateWeakStore<Request, true>();

/**
 * Let the base authenticator admit the cancellation-only bearer on this one
 * request. Only the run cancellation route calls this, on the request it hands
 * to `authenticateRequest`. Admission is not authority: the route still decides
 * with `verifyRunCancellationToken`.
 */
export function admitRunCancellationBearer(request: Request): void {
  runCancellationAuthenticationRequests.set(request, true);
}

function refuseUnadmittedRequestToken(
  token: string,
  payload: Record<string, unknown>,
  admitRunCancellationUse: boolean,
): HostedServiceJwtError | undefined {
  const tokenUse = readOwnDataProperty(payload, "tokenUse", "Token claims", false);
  const admitted = isAdmittedRequestToken({
    tokenUse,
    audience: readOwnDataProperty(payload, "aud", "Token claims", false),
    type: readTokenType(token, decodeBase64Url),
  }, admitRunCancellationUse);
  if (admitted) return undefined;
  return makeUnauthenticatedError(
    tokenUse === PROJECTLESS_RUN_CANCELLATION_TOKEN_USE
      ? RUN_CANCELLATION_ONLY_MESSAGE
      : TOKEN_NOT_ACCEPTED_MESSAGE,
  );
}

const RUN_CANCELLATION_ONLY_MESSAGE = "Invalid token: valid for run cancellation only";
const TOKEN_NOT_ACCEPTED_MESSAGE = "Invalid token: not accepted by this service";

function hasExactScopes(scopes: unknown, expected: readonly string[]): boolean {
  return hasExactCancellationScopes(scopes, expected, "Token scopes");
}

function hasExactCancellationScopes(
  scopes: unknown,
  expected: readonly string[],
  label = "Cancellation scopes",
): boolean {
  if (!ArrayIsArray(scopes)) return false;
  if (readOwnDataProperty(scopes, "length", label) !== expected.length) {
    return false;
  }
  // JWT arrays must contain each required scope exactly once, in any order.
  // Reading descriptors avoids inherited entries, getters, iterators and
  // overridable array methods.
  for (let expectedIndex = 0; expectedIndex < expected.length; expectedIndex++) {
    let matches = 0;
    for (let index = 0; index < expected.length; index++) {
      if (readOwnDataProperty(scopes, index, label) === expected[expectedIndex]) {
        matches++;
      }
    }
    if (matches !== 1) return false;
  }
  return true;
}

function hasExactRunEventWriterScopes(payload: TokenPayload): boolean {
  const claims = payload as TokenPayload & { scope?: unknown; scopes?: unknown };
  const isLegacy = claims.scopes === undefined &&
    hasExactScopes(claims.scope, RUN_EVENT_WRITER_V1_SCOPES);
  const isCurrent = claims.scope === undefined &&
    hasExactScopes(claims.scopes, RUN_EVENT_WRITER_V2_SCOPES);
  return isLegacy || isCurrent;
}

/** Options accepted by hosted service auth. */
export type HostedServiceAuthOptions = {
  getConfig: () => HostedServiceAuthConfig;
  logger?: HostedServiceAuthLogger;
  trace?: HostedServiceAuthTrace;
  fetch?: HostedServiceAuthFetch;
  authProvider?: HostedServiceJwtVerifier;
  projectAccessTimeoutMs?: number;
};

/** Public API contract for hosted service auth. */
export type HostedServiceAuth = {
  /** Verify exact-run terminal identity without granting event append authority. */
  verifyRunTerminalToken?: (
    input: { token: string; projectId: string; runId: string },
  ) => Promise<boolean>;
  /** Verify the API's signed exact-run cancellation bearer; ordinary user tokens are insufficient. */
  verifyRunCancellationToken: (input: { token: string; runId: string }) => Promise<boolean>;
  /** Verify the API's signed exact-run resume bearer; ordinary user tokens are insufficient. */
  verifyRunResumeToken: (input: { token: string; runId: string }) => Promise<boolean>;
  authenticateRequest: (
    request: Request,
  ) => Promise<HostedServiceAuthenticatedRequest | Response>;
  getTokenFromRequest: typeof getHostedServiceTokenFromRequest;
  verifyJwt: (token: string) => Promise<HostedServiceJwtResult>;
  /**
   * Always reports the richer result. The permissive
   * {@link HostedServiceRunEventAppendTokenVerification} union is for callers
   * that accept a host-supplied verifier, not for this implementation's own
   * output — narrowing it here keeps `.verified` readable without a cast.
   */
  verifyRunEventAppendToken: (
    input: HostedServiceRunEventAppendTokenInput,
  ) => Promise<HostedServiceRunEventAppendTokenResult>;
  verifyProjectAccess: (
    projectId: string,
    token: string,
  ) => Promise<HostedServiceProjectAccessResult>;
};

export type {
  HostedServiceAuth as AgentServiceAuth,
  HostedServiceAuthConfig as AgentServiceAuthConfig,
  HostedServiceAuthenticatedRequest as AgentServiceAuthenticatedRequest,
  HostedServiceAuthErrorCode as AgentServiceAuthErrorCode,
  HostedServiceAuthFetch as AgentServiceAuthFetch,
  HostedServiceAuthLogger as AgentServiceAuthLogger,
  HostedServiceAuthOptions as AgentServiceAuthOptions,
  HostedServiceAuthTrace as AgentServiceAuthTrace,
  HostedServiceJwtError as AgentServiceJwtError,
  HostedServiceJwtResult as AgentServiceJwtResult,
  HostedServiceProjectAccessError as AgentServiceProjectAccessError,
  HostedServiceProjectAccessResult as AgentServiceProjectAccessResult,
};

function defaultTrace<TResult>(
  _operationName: string,
  operation: () => Promise<TResult>,
): Promise<TResult> {
  return operation();
}

function getFetch(options: HostedServiceAuthOptions): HostedServiceAuthFetch {
  return options.fetch ?? fetch;
}

function getProjectAccessTimeoutMs(options: HostedServiceAuthOptions): number {
  return options.projectAccessTimeoutMs ?? 15_000;
}

let defaultAuthProviderPromise: Promise<HostedServiceJwtVerifier> | undefined;

async function getDefaultAuthProvider(): Promise<HostedServiceJwtVerifier> {
  defaultAuthProviderPromise ??= importFirstPartyExtensionModule<AuthJwtExtensionModule>(
    "ext-auth-jwt",
    "@veryfront/ext-auth-jwt",
  ).then(({ createAuthProvider }) => createAuthProvider({}));
  return await defaultAuthProviderPromise;
}

/** Independently verify dependency authority against operator values captured before tenant loading. */
async function readOperatorWriterDependencies(input: HostedServiceRunEventAppendTokenInput) {
  const publicKey = getHostBootEnv("OAUTH_PUBLIC_KEY");
  const serviceAccountId = getHostBootEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID");
  if (!publicKey || !serviceAccountId) return undefined;
  try {
    const verifier = await getDefaultAuthProvider();
    const payload = await verifier.verifyWithPublicKey(input.token, publicKey, {
      algorithms: ["RS256"],
    });
    const read = (key: string) =>
      readOwnDataProperty(payload, key, "Operator writer claims", false);
    const scope = read("scope");
    const scopes = read("scopes");
    const exactScopes =
      (scopes === undefined && hasExactCancellationScopes(scope, RUN_EVENT_WRITER_V1_SCOPES)) ||
      (scope === undefined && hasExactCancellationScopes(scopes, RUN_EVENT_WRITER_V2_SCOPES));
    if (
      read("actorType") !== "service_account" || read("tokenUse") !== RUN_EVENT_WRITER_TOKEN_USE ||
      read("serviceAccountId") !== serviceAccountId || read("userId") !== serviceAccountId ||
      read("projectId") !== input.projectId || read("runId") !== input.runId ||
      (input.agentId !== undefined && read("agentId") !== input.agentId) || !exactScopes ||
      read("runEventWriterTokenPurpose") !== undefined ||
      !matchesTokenBinding(
        { audience: read("aud"), type: readTokenType(input.token, decodeBase64Url) },
        [RUN_EVENTS_BINDING],
      )
    ) return undefined;
    const lease = read("executorLeaseOwner") ?? read("detachedLeaseOwner");
    const claim = read("platformToolDependencies");
    const agentId = read("agentId");
    return {
      ...(typeof agentId === "string" && agentId.length > 0 ? { agentId } : {}),
      ...(read("workerGeneration") === undefined && typeof lease === "string" && lease.length > 0
        ? { leaseOnly: true }
        : {}),
      dependencies: claim === undefined ? undefined : readPlatformToolDependencies(claim),
    };
  } catch {
    return undefined;
  }
}

/** Only a verified legacy lease may omit worker-generation execution observations. */
export async function isOperatorLeaseOnlyWriter(input: HostedServiceRunEventAppendTokenInput) {
  const writer = await readOperatorWriterDependencies(input);
  return writer !== undefined &&
    readOwnDataProperty(writer, "leaseOnly", "Operator writer", false) === true;
}

async function getAuthProvider(
  options: HostedServiceAuthOptions,
): Promise<HostedServiceJwtVerifier | undefined> {
  return options.authProvider ??
    tryResolve<HostedServiceJwtVerifier>("AuthProvider") ??
    await getDefaultAuthProvider();
}

/** Request payload for get hosted service token from. */
export function getHostedServiceTokenFromRequest(request: Request): string | null {
  const cookies = readRequestHeader(request, "cookie") ?? "";
  // Two session cookies are ambiguous, so neither is used.
  const session = readPlatformCookie(cookies, LEGACY_SESSION);
  if (session) return session;

  const authHeader = readIngressCredential(request, "authorization");
  if (authHeader && ReflectApply(StringStartsWith, authHeader, ["Bearer "])) {
    return ReflectApply(StringSlice, authHeader, [7]) as string;
  }

  return null;
}

export const getAgentServiceTokenFromRequest = getHostedServiceTokenFromRequest;

function makeUnauthenticatedError(message: string): HostedServiceJwtError {
  return {
    statusCode: 401,
    errorCode: "UNAUTHENTICATED",
    message,
  };
}

function decodeBase64Url(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = `${normalized}${"=".repeat(paddingLength)}`;

  if (typeof atob !== "function") {
    throw NOT_SUPPORTED.create({ detail: "Base64URL decoding is not available in this runtime" });
  }

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new TextDecoder().decode(bytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readProjectSlugFromAccessResponse(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (!isRecord(body)) return undefined;
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    return slug || undefined;
  } catch {
    return undefined;
  }
}

function parseJsonObject(json: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(json);
  return isRecord(parsed) ? parsed : null;
}

function decodeHostedServiceJwtWithoutVerify(
  token: string,
  admitRunCancellationUse: boolean,
): HostedServiceJwtResult {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) {
      return {
        success: false,
        error: makeUnauthenticatedError("Invalid token format"),
      };
    }

    const payloadPart = parts[1];
    if (!payloadPart) {
      return {
        success: false,
        error: makeUnauthenticatedError("Invalid token format"),
      };
    }

    const payload = parseJsonObject(decodeBase64Url(payloadPart));
    if (!payload) {
      return {
        success: false,
        error: makeUnauthenticatedError("Invalid token"),
      };
    }

    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
      return {
        success: false,
        error: makeUnauthenticatedError("Token expired"),
      };
    }

    const userId = typeof payload.userId === "string" ? payload.userId : null;
    if (!userId) {
      return {
        success: false,
        error: makeUnauthenticatedError("Invalid token: missing userId"),
      };
    }

    const refusal = refuseUnadmittedRequestToken(token, payload, admitRunCancellationUse);
    if (refusal) return { success: false, error: refusal };

    return {
      success: true,
      userId,
      email: typeof payload.email === "string" ? payload.email : "",
      token,
      ...(namesServiceAccountActor(payload, userId) ? { serviceAccount: true } : {}),
    };
  } catch {
    return {
      success: false,
      error: makeUnauthenticatedError("Invalid token"),
    };
  }
}

function namesServiceAccountActor(payload: Record<string, unknown>, userId: string): boolean {
  return payload.actorType === "service_account" && payload.serviceAccountId === userId;
}

function isValidWriterDigest(value: unknown): value is string | undefined {
  return value === undefined ||
    (typeof value === "string" && ReflectApply(RegExpExec, /^[a-f0-9]{64}$/, [value]) !== null);
}

function hasValidRunEventWriterIdentity(
  payload: TokenPayload,
  config: HostedServiceAuthConfig,
  input: HostedServiceRunEventAppendTokenInput,
): boolean {
  return payload.actorType === "service_account" &&
    payload.tokenUse === RUN_EVENT_WRITER_TOKEN_USE &&
    typeof payload.serviceAccountId === "string" &&
    payload.userId === payload.serviceAccountId &&
    payload.serviceAccountId === config.SERVICE_ACCOUNT_VERYFRONT_SERVER_ID &&
    payload.projectId === input.projectId &&
    payload.runId === input.runId &&
    hasExactRunEventWriterScopes(payload);
}

function readWriterReplayDigests(payload: TokenPayload) {
  const resumeToolCallSha256 = readOwnDataProperty(
    payload,
    "resumeToolCallSha256",
    "Writer claims",
    false,
  );
  if (!isValidWriterDigest(resumeToolCallSha256)) {
    return undefined;
  }
  const toolExposureCheckpointSha256 = readOwnDataProperty(
    payload,
    "toolExposureCheckpointSha256",
    "Writer claims",
    false,
  );
  if (!isValidWriterDigest(toolExposureCheckpointSha256)) {
    return undefined;
  }
  return { resumeToolCallSha256, toolExposureCheckpointSha256 };
}

function readWriterTaskInputClaims(payload: TokenPayload) {
  const rootRunId = readOwnDataProperty(payload, "rootRunId", "Writer claims", false);
  if (
    rootRunId !== undefined &&
    (typeof rootRunId !== "string" ||
      ReflectApply(RegExpExec, /^[a-zA-Z0-9_-]{1,128}$/, [rootRunId]) === null)
  ) return undefined;
  const taskInputSha256 = readOwnDataProperty(
    payload,
    "taskInputSha256",
    "Writer claims",
    false,
  );
  const taskInputRootRunId = readOwnDataProperty(
    payload,
    "taskInputRootRunId",
    "Writer claims",
    false,
  );
  if (taskInputSha256 !== undefined || taskInputRootRunId !== undefined) {
    if (
      typeof taskInputSha256 !== "string" ||
      ReflectApply(RegExpExec, /^[a-f0-9]{64}$/, [taskInputSha256]) === null ||
      typeof taskInputRootRunId !== "string" ||
      ReflectApply(RegExpExec, /^[a-zA-Z0-9_-]{1,128}$/, [taskInputRootRunId]) === null
    ) return undefined;
  }
  return { rootRunId, taskInputSha256, taskInputRootRunId };
}

function hasValidWriterDependencyScope(
  dependencies: VerifiedPlatformToolDependencies | undefined,
  input: HostedServiceRunEventAppendTokenInput,
  payload: TokenPayload,
): boolean {
  return dependencies === undefined ||
    (!!input.agentId && payload.agentId === input.agentId &&
      readOwnDataProperty(payload, "runEventWriterTokenPurpose", "Writer claims", false) ===
        undefined);
}

function recordVerifiedWriterGrants(
  result: HostedServiceRunEventAppendTokenResult,
  input: HostedServiceRunEventAppendTokenInput,
  operatorWriter: Awaited<ReturnType<typeof readOperatorWriterDependencies>>,
): void {
  if (operatorWriter) {
    verifiedHostedWriterScopes.set(
      result,
      ObjectFreeze({
        projectId: input.projectId,
        runId: input.runId,
        ...(operatorWriter.agentId ? { agentId: operatorWriter.agentId } : {}),
      }),
    );
  }
  if (operatorWriter?.dependencies !== undefined && input.agentId) {
    verifiedPlatformDependencies.set(
      result,
      ObjectFreeze({
        projectId: input.projectId,
        runId: input.runId,
        agentId: input.agentId,
        dependencies: operatorWriter.dependencies,
      }),
    );
  }
}

/**
 * Class of a refused bearer (run control or request authentication). Logged, never
 * returned to the caller, and never paired with the token or a claim value.
 */
type RunControlDenialReason =
  | "malformed"
  | "config"
  | "signature"
  | "expired"
  | "claims"
  | "verifier"
  | "run_mismatch"
  | "binding"
  | "scope";

/**
 * Map a verifier error to a refusal class by its `jose` error code
 * (`ext-auth-jwt` verifies with `jose`). An expired token's message names the
 * `"exp"` claim, not the word "expired", so the message is not read.
 */
function classifyJwtVerificationError(error: unknown): RunControlDenialReason {
  let code: unknown;
  try {
    code = typeof error === "object" && error !== null
      ? readOwnDataProperty(error, "code", "JWT verification error", false)
      : undefined;
  } catch {
    return "malformed";
  }
  if (code === "ERR_JWT_EXPIRED") return "expired";
  if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") return "claims";
  if (code === "ERR_JWS_INVALID" || code === "ERR_JWT_INVALID") return "malformed";
  if (code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" || code === "ERR_JOSE_ALG_NOT_ALLOWED") {
    return "signature";
  }
  return "verifier";
}

/** Create hosted service auth. */
export function createHostedServiceAuth(
  options: HostedServiceAuthOptions,
): HostedServiceAuth {
  const trace = options.trace ?? defaultTrace;

  /** Best-effort refusal log: a throwing logger never turns a refusal into a rejection. */
  function logRefusal(
    message: string,
    metadata: { reason: RunControlDenialReason; operation?: "cancel" | "resume" },
  ): void {
    try {
      const logger = options.logger;
      if (logger?.info) logger.info(message, metadata);
      else logger?.debug?.(message, metadata);
    } catch {
      // Logging is diagnostics only.
    }
  }

  async function verifyJwt(token: string): Promise<HostedServiceJwtResult> {
    return await verifyBearer(token, false);
  }

  async function verifyBearer(
    token: string,
    admitRunCancellationUse: boolean,
  ): Promise<HostedServiceJwtResult> {
    return await trace("auth.verifyJwt", async () => {
      if (!token) {
        return {
          success: false,
          error: makeUnauthenticatedError("Authentication token required"),
        };
      }

      const config = options.getConfig();

      if (!config.OAUTH_PUBLIC_KEY) {
        if (
          config.NODE_ENV !== "production" &&
          config.VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT === true
        ) {
          return decodeHostedServiceJwtWithoutVerify(token, admitRunCancellationUse);
        }
        logRefusal("JWT refused", { reason: "config" });
        return {
          success: false,
          error: {
            statusCode: 500,
            errorCode: "SERVER_ERROR",
            message: "JWT public key not configured",
          },
        };
      }

      let authProvider: HostedServiceJwtVerifier | undefined;
      try {
        authProvider = await getAuthProvider(options);
      } catch {
        // A provider that fails to load is a configuration failure, not a bad
        // token. The caller still gets the same refusal as before.
        logRefusal("JWT refused", { reason: "config" });
        return { success: false, error: makeUnauthenticatedError("Invalid token") };
      }
      try {
        if (!authProvider) {
          logRefusal("JWT refused", { reason: "config" });
          return {
            success: false,
            error: {
              statusCode: 500,
              errorCode: "SERVER_ERROR",
              message: "JWT auth provider not configured",
            },
          };
        }

        const payload = await authProvider.verifyWithPublicKey(token, config.OAUTH_PUBLIC_KEY, {
          algorithms: ["RS256"],
        }) as TokenPayload;

        const userId = typeof payload.userId === "string" ? payload.userId : null;
        if (!userId) {
          logRefusal("JWT refused", { reason: "malformed" });
          return {
            success: false,
            error: makeUnauthenticatedError("Invalid token: missing userId"),
          };
        }

        const refusal = refuseUnadmittedRequestToken(
          token,
          payload as Record<string, unknown>,
          admitRunCancellationUse,
        );
        if (refusal) {
          logRefusal("JWT refused", { reason: "binding" });
          return { success: false, error: refusal };
        }

        return {
          success: true,
          userId,
          email: typeof payload.email === "string" ? payload.email : "",
          token,
          ...(namesServiceAccountActor(payload, userId) ? { serviceAccount: true } : {}),
        };
      } catch (error) {
        logRefusal("JWT refused", { reason: classifyJwtVerificationError(error) });

        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage.includes("expired")) {
          return {
            success: false,
            error: makeUnauthenticatedError("Token expired"),
          };
        }

        return {
          success: false,
          error: makeUnauthenticatedError("Invalid token"),
        };
      }
    });
  }

  async function authenticateRequest(
    request: Request,
  ): Promise<HostedServiceAuthenticatedRequest | Response> {
    const token = getHostedServiceTokenFromRequest(request);
    if (!token) {
      return Response.json({ errorCode: "UNAUTHENTICATED" }, { status: 401 });
    }

    const auth = await verifyBearer(
      token,
      runCancellationAuthenticationRequests.get(request) === true,
    );
    if (!auth.success) {
      return Response.json({ errorCode: auth.error.errorCode }, { status: 401 });
    }

    return {
      authToken: auth.token,
      userId: auth.userId,
    };
  }

  /**
   * Verify one run control bearer and expose its claims as own data reads.
   *
   * Cancel and resume share every step up to the per-operation claim rules:
   * the same thenable-inheritance guards, the same configured public key, the
   * same RS256-pinned verification, and the same exact-run binding that closes
   * the gap between verifying a token and acting on it. Returns the class of
   * refusal for any failure. The class is only logged; the caller still sees a
   * plain `false`, so it cannot distinguish a missing key from a bad signature.
   */
  async function readRunControlClaims(
    input: { token: string; runId: string },
    operationLabel: string,
  ): Promise<
    | RunControlDenialReason
    | {
      binding: { audience: unknown; type: unknown };
      serverId: unknown;
      userId: string;
      scope: unknown;
      tokenUse: unknown;
      actorType: unknown;
      serviceAccountId: unknown;
      projectId: unknown;
      read: (key: PropertyKey, required?: boolean) => unknown;
    }
  > {
    if (!isSafeHostedJwtVerificationEnvironment(input)) return "malformed";
    let config: HostedServiceAuthConfig;
    try {
      config = options.getConfig();
    } catch {
      return "config";
    }
    if (!isSafeHostedJwtVerificationEnvironment(config)) return "config";
    const token = readOwnDataProperty(input, "token", `${operationLabel} request`);
    const runId = readOwnDataProperty(input, "runId", `${operationLabel} request`);
    const publicKey = readOwnDataProperty(config, "OAUTH_PUBLIC_KEY", "Service config", false);
    if (typeof publicKey !== "string" || !publicKey) return "config";
    if (typeof token !== "string" || !token || typeof runId !== "string" || !runId) {
      return "malformed";
    }
    const serverId = readOwnDataProperty(
      config,
      "SERVICE_ACCOUNT_VERYFRONT_SERVER_ID",
      "Service config",
      false,
    );
    let authProvider: HostedServiceJwtVerifier | undefined;
    try {
      authProvider = await getAuthProvider(options);
    } catch {
      return "config";
    }
    if (!authProvider || !isSafeHostedJwtVerificationEnvironment(authProvider)) return "config";
    let claims: unknown;
    try {
      claims = await authProvider.verifyWithPublicKey(token, publicKey, {
        algorithms: ["RS256"],
      });
    } catch (error) {
      return classifyJwtVerificationError(error);
    }
    if (!isSafeHostedJwtVerificationEnvironment(claims)) return "malformed";
    const read = (key: PropertyKey, required = true) =>
      readOwnDataProperty(claims, key, `${operationLabel} claims`, required);
    // Exact-run binding, then the claims and guards both operations share.
    // Everything a caller reads below comes from a token already proven to name
    // this run, to be unexpired, and to carry no `scopes` array (the run-event
    // writer's V2 shape, which is not run control authority).
    const userId = read("userId");
    const exp = read("exp");
    if (read("runId") !== runId) return "run_mismatch";
    if (typeof userId !== "string" || !userId) return "malformed";
    if (typeof exp !== "number" || !NumberIsFinite(exp)) return "malformed";
    if (exp * 1000 <= DateNow()) return "expired";
    if (read("scopes", false) !== undefined) return "scope";
    const binding = { audience: read("aud", false), type: readTokenType(token, decodeBase64Url) };
    return {
      binding,
      serverId,
      userId,
      scope: read("scope"),
      tokenUse: read("tokenUse", false),
      actorType: read("actorType", false),
      serviceAccountId: read("serviceAccountId", false),
      projectId: read("projectId", false),
      read,
    };
  }

  /**
   * Trace one run control check and log the class of any refusal.
   *
   * The log names the operation and the refusal class only, never the token or
   * a claim value, so a denied Stop or resume is visible without leaking the
   * bearer (veryfront-issue-inbox#1340).
   */
  async function verifyRunControl(
    operation: "cancel" | "resume",
    spanName: string,
    authorize: () => Promise<RunControlDenialReason | null>,
  ): Promise<boolean> {
    try {
      return await trace(spanName, async () => {
        let reason: RunControlDenialReason | null;
        try {
          reason = await authorize();
        } catch {
          // A claim behind an accessor, or another hostile shape, throws from
          // the own-data reads.
          reason = "malformed";
        }
        if (reason === null) return true;
        logRefusal("Run control token refused", { operation, reason });
        return false;
      });
    } catch {
      // A throwing tracer or logger still denies, and the verifier never throws.
      return false;
    }
  }

  async function verifyRunCancellationToken(
    input: { token: string; runId: string },
  ): Promise<boolean> {
    return await verifyRunControl(
      "cancel",
      "auth.verifyRunCancellationToken",
      () => readRunCancellationDenial(input),
    );
  }

  async function readRunCancellationDenial(
    input: { token: string; runId: string },
  ): Promise<RunControlDenialReason | null> {
    const verified = await readRunControlClaims(input, "Cancellation");
    if (typeof verified === "string") return verified;
    const { binding, serverId, userId, scope, tokenUse, actorType, serviceAccountId, projectId } =
      verified;
    if (!matchesTokenBinding(binding, [RUN_CONTROL_BINDING])) return "binding";
    // Match the mintRuntimeCancellationAuthToken contracts. The
    // API authorizes the actor before minting this exact-run server authority.
    if (actorType === "service_account") {
      // The project-bound bearer always carries the project service-account
      // use; every other use (writer, inference) is a different authority and
      // must not cancel.
      if (typeof serverId !== "string" || !serverId) return "config";
      return tokenUse === PROJECT_SCOPED_SERVICE_ACCOUNT_TOKEN_USE &&
          serviceAccountId === serverId &&
          userId === serviceAccountId && typeof projectId === "string" && projectId.length > 0 &&
          hasExactCancellationScopes(scope, PROJECT_CANCELLATION_SCOPES)
        ? null
        : "scope";
    }
    // A projectless bearer never names a service account or a project.
    if (
      actorType !== undefined || serviceAccountId !== undefined || projectId !== undefined
    ) return "scope";
    // The cancellation-only bearer: its own use and an empty scope. Session
    // scopes under this use, or this use's empty scope without it, are not
    // a shape the API mints. A plain user session, which carries no
    // `tokenUse`, is not cancellation authority.
    return tokenUse === PROJECTLESS_RUN_CANCELLATION_TOKEN_USE &&
        hasExactCancellationScopes(scope, PROJECTLESS_RUN_CANCELLATION_SCOPES)
      ? null
      : "scope";
  }

  async function verifyRunResumeToken(
    input: { token: string; runId: string },
  ): Promise<boolean> {
    return await verifyRunControl(
      "resume",
      "auth.verifyRunResumeToken",
      () => readRunResumeDenial(input),
    );
  }

  async function readRunResumeDenial(
    input: { token: string; runId: string },
  ): Promise<RunControlDenialReason | null> {
    const verified = await readRunControlClaims(input, "Resume");
    if (typeof verified === "string") return verified;
    const {
      binding,
      serverId,
      userId,
      scope,
      tokenUse,
      actorType,
      serviceAccountId,
      projectId,
      read,
    } = verified;
    if (!matchesTokenBinding(binding, [RUN_BINDING])) return "binding";
    const grantId = read("grantId", false);
    if (
      actorType !== "service_account" || userId !== serviceAccountId ||
      typeof projectId !== "string" || !projectId ||
      !hasExactCancellationScopes(scope, RUN_RESUME_SCOPES, "Resume scopes")
    ) return "scope";
    // The run-scoped shape is the actor's own credential for this run, minted
    // only against a live agent access grant. The API authorizes the actor
    // before minting it, so the grant is recorded here, not re-derived: no
    // relation value is required, which keeps the collaborator policy the
    // API's decision rather than a creator-only rule invented here.
    if (tokenUse === RUN_SCOPED_SERVICE_ACCOUNT_TOKEN_USE) {
      return typeof grantId === "string" && grantId.length > 0 ? null : "scope";
    }
    // The project-scoped shape is the `veryfront-server` credential, which
    // carries no grant. Every other use (the writer, the inference uses) is a
    // different authority and must not resume.
    if (typeof serverId !== "string" || !serverId) return "config";
    return tokenUse === PROJECT_SCOPED_SERVICE_ACCOUNT_TOKEN_USE &&
        serviceAccountId === serverId &&
        grantId === undefined
      ? null
      : "scope";
  }

  async function verifyRunTerminalToken(
    input: { token: string; projectId: string; runId: string },
  ): Promise<boolean> {
    try {
      if (!isSafeHostedJwtVerificationEnvironment(input)) return false;
      const config = options.getConfig();
      if (!isSafeHostedJwtVerificationEnvironment(config)) return false;
      const publicKey = readOwnDataProperty(config, "OAUTH_PUBLIC_KEY", "Service config", false);
      const serverId = readOwnDataProperty(
        config,
        "SERVICE_ACCOUNT_VERYFRONT_SERVER_ID",
        "Service config",
        false,
      );
      if (
        typeof publicKey !== "string" || !publicKey || typeof serverId !== "string" || !serverId
      ) return false;
      const token = readOwnDataProperty(input, "token", "Terminal request");
      const projectId = readOwnDataProperty(input, "projectId", "Terminal request");
      const runId = readOwnDataProperty(input, "runId", "Terminal request");
      if (
        typeof token !== "string" || !token || typeof projectId !== "string" || !projectId ||
        typeof runId !== "string" || !runId
      ) return false;
      const provider = await getAuthProvider(options);
      if (!provider || !isSafeHostedJwtVerificationEnvironment(provider)) return false;
      const claims = await provider.verifyWithPublicKey(token, publicKey, {
        algorithms: ["RS256"],
      });
      if (!isSafeHostedJwtVerificationEnvironment(claims)) return false;
      const read = (key: string) => readOwnDataProperty(claims, key, "Terminal claims", false);
      const scopes = read("scopes");
      const exp = read("exp");
      const canonicalRunId = read("canonicalRunId");
      const dispatchNonce = read("dispatchNonce");
      return read("actorType") === "service_account" &&
        read("tokenUse") === RUN_EVENT_WRITER_TOKEN_USE &&
        read("writerPurpose") === "current_run_terminal" && read("serviceAccountId") === serverId &&
        read("userId") === serverId && read("projectId") === projectId &&
        read("runId") === runId &&
        typeof canonicalRunId === "string" &&
        ReflectApply(
            RegExpExec,
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
            [canonicalRunId],
          ) !== null &&
        typeof dispatchNonce === "string" && !!dispatchNonce &&
        typeof exp === "number" && NumberIsFinite(exp) && exp * 1000 > DateNow() &&
        matchesTokenBinding(
          { audience: read("aud"), type: readTokenType(token, decodeBase64Url) },
          [RUN_EVENTS_BINDING],
        ) &&
        read("scope") === undefined && (hasExactScopes(scopes, ["agent-runs:terminal:complete"]) ||
          hasExactScopes(scopes, ["agent-runs:terminal:complete", "agent-runs:terminal:cancel"]));
    } catch {
      return false;
    }
  }

  async function verifyRunEventAppendToken(
    input: HostedServiceRunEventAppendTokenInput,
  ): Promise<HostedServiceRunEventAppendTokenResult> {
    return await trace("auth.verifyRunEventAppendToken", async () => {
      const config = options.getConfig();
      if (!config.OAUTH_PUBLIC_KEY || !config.SERVICE_ACCOUNT_VERYFRONT_SERVER_ID) {
        return { verified: false };
      }

      try {
        const authProvider = await getAuthProvider(options);
        if (!authProvider) {
          return { verified: false };
        }

        const payload = await authProvider.verifyWithPublicKey(
          input.token,
          config.OAUTH_PUBLIC_KEY,
          { algorithms: ["RS256"] },
        ) as TokenPayload;

        const verified = hasValidRunEventWriterIdentity(payload, config, input) &&
          matchesTokenBinding({
            audience: readOwnDataProperty(payload, "aud", "Writer claims", false),
            type: readTokenType(input.token, decodeBase64Url),
          }, [RUN_EVENTS_BINDING]);

        if (!verified) {
          return { verified: false };
        }

        const replayDigests = readWriterReplayDigests(payload);
        if (replayDigests === undefined) return { verified: false };
        const { resumeToolCallSha256, toolExposureCheckpointSha256 } = replayDigests;
        const taskInputClaims = readWriterTaskInputClaims(payload);
        if (taskInputClaims === undefined) return { verified: false };
        const { rootRunId, taskInputSha256, taskInputRootRunId } = taskInputClaims;
        const integrationTools = (payload as { integrationTools?: unknown }).integrationTools;
        const dependenciesClaim = readOwnDataProperty(
          payload,
          "platformToolDependencies",
          "Writer claims",
          false,
        );
        const dependencies = dependenciesClaim === undefined
          ? undefined
          : readPlatformToolDependencies(dependenciesClaim);
        if (!hasValidWriterDependencyScope(dependencies, input, payload)) {
          return { verified: false };
        }
        const result: HostedServiceRunEventAppendTokenResult = {
          verified: true,
          ...(rootRunId !== undefined ? { rootRunId } : {}),
          ...(taskInputSha256 !== undefined ? { taskInputSha256, taskInputRootRunId } : {}),
          ...(resumeToolCallSha256 !== undefined ? { resumeToolCallSha256 } : {}),
          ...(toolExposureCheckpointSha256 !== undefined ? { toolExposureCheckpointSha256 } : {}),
          ...(Array.isArray(integrationTools) ? { integrationTools } : {}),
        };
        const operatorWriter = await readOperatorWriterDependencies(input);
        recordVerifiedWriterGrants(result, input, operatorWriter);
        return result;
      } catch (error) {
        options.logger?.debug?.("Run-event append token verification failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { verified: false };
      }
    });
  }

  async function verifyProjectAccess(
    projectId: string,
    token: string,
  ): Promise<HostedServiceProjectAccessResult> {
    return await trace("auth.verifyProjectAccess", async () => {
      const config = options.getConfig();

      try {
        const apiUrl = new URL(config.VERYFRONT_API_URL);
        const restUrl = new URL(`/projects/${projectId}`, apiUrl.origin);

        const headers = new Headers({ "Content-Type": "application/json" });
        if (token) {
          headers.set("Authorization", `Bearer ${token}`);
        }

        const response = await getFetch(options)(restUrl.toString(), {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(getProjectAccessTimeoutMs(options)),
        });

        if (response.status === 404) {
          return {
            success: false,
            error: {
              statusCode: 404,
              errorCode: "NOT_FOUND",
              message: "Project not found",
            },
          };
        }

        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: {
              statusCode: 403,
              errorCode: "FORBIDDEN",
              message: "No access to project",
            },
          };
        }

        if (!response.ok) {
          const errorText = await response.text();
          options.logger?.error?.("Project access check failed", {
            error: errorText,
            projectId,
          });
          return {
            success: false,
            error: {
              statusCode: 503,
              errorCode: "SERVER_ERROR",
              message: "Project access could not be verified",
            },
          };
        }

        const projectSlug = await readProjectSlugFromAccessResponse(response);
        return {
          success: true,
          projectId,
          ...(projectSlug ? { projectSlug } : {}),
        };
      } catch (error) {
        options.logger?.error?.("Project access check failed", { error, projectId });
        return {
          success: false,
          error: {
            statusCode: 503,
            errorCode: "SERVER_ERROR",
            message: "Project access could not be verified",
          },
        };
      }
    });
  }

  return {
    verifyRunTerminalToken,
    verifyRunCancellationToken,
    verifyRunResumeToken,
    authenticateRequest,
    getTokenFromRequest: getHostedServiceTokenFromRequest,
    verifyJwt,
    verifyRunEventAppendToken,
    verifyProjectAccess,
  };
}

export const createAgentServiceAuth = createHostedServiceAuth;
export const isAgentServiceAuthError = isHostedServiceAuthError;

/** Verify a terminal capability only against operator values captured outside project env scopes. */
export async function verifyOperatorRunTerminalToken(
  input: { token: string; projectId: string; runId: string },
): Promise<boolean> {
  const auth = createHostedServiceAuth({
    getConfig: () => ({
      OAUTH_PUBLIC_KEY: getHostBootEnv("OAUTH_PUBLIC_KEY"),
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: getHostBootEnv(
        "SERVICE_ACCOUNT_VERYFRONT_SERVER_ID",
      ),
      VERYFRONT_API_URL: getHostBootEnv("VERYFRONT_API_URL") ?? "https://api.veryfront.com",
    }),
  });
  return await auth.verifyRunTerminalToken?.(input) === true;
}

/** Verify a connected worker's writer using the configured API's public signing keys. */
export function createConnectedLocalWriterVerifier(
  apiUrl: string,
): (
  input: HostedServiceRunEventAppendTokenInput,
) => Promise<HostedServiceRunEventAppendTokenResult> {
  const origin = ReflectApply(URLOrigin, new NativeURL(apiUrl), []) as string;
  const configured = [
    "VERYFRONT_API_URL",
    "VERYFRONT_API_BASE_URL",
    "VERYFRONT_PUBLIC_API_BASE_URL",
  ] as const;
  // Stored CLI logins use the official API without an environment override.
  const trustedOrigin = origin === "https://api.veryfront.com" ||
    somePrivateArray(configured, (key) => {
      const value = getHostBootEnv(key);
      try {
        return value !== undefined && ReflectApply(URLOrigin, new NativeURL(value), []) === origin;
      } catch {
        return false;
      }
    });
  const transport = createVeryfrontApiOriginBoundOutboundFetch(origin);
  const endpoint = new NativeURL("/.well-known/jwks.json", origin);
  let keys: Promise<Array<Record<string, unknown>>> | undefined;
  const loadKeys = () => {
    keys ??= chainPrivatePromise(
      chainPrivatePromise(
        transport(endpoint, { redirect: "error", signal: AbortSignalTimeout(15_000) }),
        async (response) => {
          if (!ReflectApply(ResponseOk, response, [])) {
            throw new Error("API signing keys are unavailable");
          }
          const document = await ReflectApply(ResponseJson, response, []);
          const keys = readOwnDataProperty(document, "keys", "API signing keys");
          if (!ArrayIsArray(keys)) throw new Error("Invalid API signing keys");
          return keys;
        },
      ),
      (value) => value,
      (error) => {
        keys = undefined;
        throw error;
      },
    );
    return keys;
  };
  return async (input) => {
    if (!trustedOrigin || !isSafeHostedJwtVerificationEnvironment()) return { verified: false };
    try {
      const envelope = readConnectedWriterEnvelope(input);
      if (!envelope) return { verified: false };
      const { headerText, payloadText, signature, header } = envelope;
      let signatureVerified = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        const candidates = filterPrivateArray(
          await loadKeys(),
          (key) =>
            readOwnDataProperty(key, "kty", "API signing key", false) === "RSA" &&
            (header.kid === undefined ||
              readOwnDataProperty(key, "kid", "API signing key", false) === header.kid) &&
            (readOwnDataProperty(key, "alg", "API signing key", false) === undefined ||
              readOwnDataProperty(key, "alg", "API signing key", false) === "RS256") &&
            (readOwnDataProperty(key, "use", "API signing key", false) === undefined ||
              readOwnDataProperty(key, "use", "API signing key", false) === "sig"),
        );
        if (candidates.length === 1) {
          const key = PublicKey({ key: candidates[0]!, format: "jwk" });
          signatureVerified = VerifySignature(
            "RSA-SHA256",
            ReflectApply(BufferFrom, NativeBuffer, [`${headerText}.${payloadText}`]),
            key,
            ReflectApply(BufferFrom, NativeBuffer, [signature, "base64url"]),
          );
          if (signatureVerified) break;
        }
        if (attempt === 0) keys = undefined;
      }
      if (!signatureVerified) return { verified: false };
      return resolveVerifiedConnectedWriterClaims(payloadText, input, apiUrl);
    } catch {
      return { verified: false };
    }
  };
}

function readConnectedWriterEnvelope(input: HostedServiceRunEventAppendTokenInput) {
  const firstDot = ReflectApply(StringIndexOf, input.token, ["."]) as number;
  const secondDot = ReflectApply(StringIndexOf, input.token, [".", firstDot + 1]) as number;
  if (
    firstDot <= 0 || secondDot <= firstDot + 1 || secondDot === input.token.length - 1 ||
    ReflectApply(StringIndexOf, input.token, [".", secondDot + 1]) !== -1
  ) {
    return undefined;
  }
  const headerText = ReflectApply(StringSlice, input.token, [0, firstDot]) as string;
  const payloadText = ReflectApply(StringSlice, input.token, [
    firstDot + 1,
    secondDot,
  ]) as string;
  const signature = ReflectApply(StringSlice, input.token, [secondDot + 1]) as string;
  if (!headerText || !payloadText || !signature) {
    return undefined;
  }
  const header = privateJsonParse(
    ReflectApply(
      BufferToString,
      ReflectApply(BufferFrom, NativeBuffer, [headerText, "base64url"]),
      [],
    ),
  );
  if (!header || typeof header !== "object" || ArrayIsArray(header)) return undefined;
  ObjectSetPrototypeOf(header, null);
  if (header.alg !== "RS256") return undefined;
  return { headerText, payloadText, signature, header };
}

function resolveVerifiedConnectedWriterClaims(
  payloadText: string,
  input: HostedServiceRunEventAppendTokenInput,
  apiUrl: string,
): HostedServiceRunEventAppendTokenResult {
  const payload = privateJsonParse(
    ReflectApply(
      BufferToString,
      ReflectApply(BufferFrom, NativeBuffer, [payloadText, "base64url"]),
      [],
    ),
  );
  if (!payload || typeof payload !== "object" || ArrayIsArray(payload)) {
    return { verified: false };
  }
  ObjectSetPrototypeOf(payload, null);
  const now = DateNow() / 1000;
  if (
    typeof payload.exp !== "number" || !NumberIsFinite(payload.exp) || payload.exp <= now ||
    payload.agentId !== input.agentId ||
    (payload.nbf !== undefined && payload.nbf > now) ||
    !hasValidRunEventWriterIdentity(payload, {
      VERYFRONT_API_URL: apiUrl,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: payload.serviceAccountId,
    }, input)
  ) return { verified: false };
  const dependencies = payload.platformToolDependencies === undefined
    ? undefined
    : readPlatformToolDependencies(payload.platformToolDependencies);
  if (!hasValidWriterDependencyScope(dependencies, input, payload)) return { verified: false };
  const result = { verified: true };
  recordVerifiedWriterGrants(result, input, { agentId: payload.agentId, dependencies });
  return result;
}
