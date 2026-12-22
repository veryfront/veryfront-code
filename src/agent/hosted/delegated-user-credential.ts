/**
 * The delegated user grant of an interactive hosted run.
 *
 * The control plane mints a short-lived token that lets the run act as the
 * person who started it and sends it in the sealed
 * `x-veryfront-delegated-user-token` ingress header. The token is kept in a
 * module-private store keyed by the verified request. The API client created
 * here is its only reader: it sends the token to the configured Veryfront API
 * origin and nowhere else, and never returns it, logs it or puts it in an
 * error. The model, tools, tool context and project code get no accessor.
 *
 * Each run also gets a DPoP (RFC 9449) key pair, made when the first request
 * needs a proof and kept next to the grant. The private key cannot be exported and has
 * no accessor either. Every renewal carries a proof made with it, so an API
 * that binds grants returns one bound to the key (`cnf.jkt`). A bound grant is
 * sent as `Authorization: DPoP` with a fresh proof on every request, never as
 * `Bearer`; an unbound one is sent as `Bearer`, as before.
 *
 * @module agent/hosted/delegated-user-credential
 */

import { createVeryfrontApiRequestUrlResolver } from "#veryfront/platform/adapters/veryfront-api-url.ts";
import {
  assertNativeRequestProcessing,
  copyNativeHeaders,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";

import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  createDelegatedProofKey,
  type DelegatedProofKey,
  signDelegatedProof,
} from "./delegated-user-dpop.ts";

/** Internal control-plane credential that lets a hosted run act as its requester. */
export const DELEGATED_USER_TOKEN_HEADER = "X-Veryfront-Delegated-User-Token";
/** Default API route that exchanges a live grant for a fresh one. */
export const DEFAULT_DELEGATED_GRANT_RENEWAL_PATH = "/runs/{run_id}/delegated-grant/renew";

const RUN_ID_PLACEHOLDER = "{run_id}";
const MAX_RENEWAL_RESPONSE_BYTES = 32 * 1024;
/**
 * Renew this long before the expiry. The API refuses to exchange an expired
 * grant, so the exchange must happen while the grant is still live.
 */
const RENEWAL_LEEWAY_MS = 120_000;
/** A grant is a compact JWT; anything longer than this is not decoded for its claims. */
const MAX_GRANT_PAYLOAD_CHARS = 16 * 1024;
/** RFC 9396 `type` of the grant's one `authorization_details` entry. */
const DELEGATED_ACTIONS_DETAILS_TYPE = "veryfront_delegated_actions";
/** A capability name is short; anything else in `actions` is not one. */
const MAX_CAPABILITY_CHARS = 64;
/** A renewal is shared by every client of the run, so it has its own deadline. */
const RENEWAL_TIMEOUT_MS = 30_000;

const apply = Reflect.apply;
const ObjectFreeze = Object.freeze;
const ArrayIsArray = Array.isArray;
const JSONStringify = JSON.stringify;
const ObjectHasOwn = Object.hasOwn;
const NativeFetch = globalThis.fetch;
const NativeTypeError = TypeError;
const NativePromise = Promise;
const PromiseReject = <T>(reason: unknown): Promise<T> =>
  new NativePromise<T>((_resolve, reject) => reject(reason));
const DateNow = Date.now;
const NumberIsFinite = Number.isFinite;
const HeadersSet = Headers.prototype.set;
const HeadersDelete = Headers.prototype.delete;
const StringIncludes = String.prototype.includes;
const StringSplit = String.prototype.split;
const StringReplaceAll = String.prototype.replaceAll;
const StringPadEnd = String.prototype.padEnd;
const StringToUpperCase = String.prototype.toUpperCase;
const NativeAtob = globalThis.atob;
const MathCeil = Math.ceil;
const ArrayJoin = Array.prototype.join;
const ArrayIncludes = Array.prototype.includes;
const RegExpTest = RegExp.prototype.test;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
const MAX_IDEMPOTENCY_KEY_CHARS = 255;
/** The only methods the JSON write helper sends. A `DELETE` sends no body. */
const JSON_WRITE_METHODS: readonly string[] = ObjectFreeze(["POST", "PATCH", "PUT", "DELETE"]);
const AbortSignalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!
  .get!;
const ResponseStatusGetter = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const ResponseBodyGetter = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const ReadableStreamCancel = ReadableStream.prototype.cancel;
const AbortSignalAny = AbortSignal.any;
const AbortSignalTimeout = AbortSignal.timeout;
const AbortSignalReasonGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!
  .get!;
const EventTargetAddEventListener = EventTarget.prototype.addEventListener;
const EventTargetRemoveEventListener = EventTarget.prototype.removeEventListener;
const PromiseThen = Promise.prototype.then;

type DelegatedUserGrant = {
  token: string;
  readonly runId: string;
  /**
   * The run invocation token. The API accepts it for the renewal exchange for
   * as long as the run is live, so a renewal never depends on the grant it
   * replaces. Undefined when the caller bound none: the grant renews itself.
   */
  readonly renewalCredential: string | undefined;
  /** Read from the grant's own `exp` claim, then from each renewal. */
  expiresAtMs: number | undefined;
  /** False once the API answered that it has no renewal route. */
  renewalAvailable: boolean;
  renewing: Promise<HostedDelegatedGrantRenewalResult> | undefined;
  /**
   * The run's DPoP key, made once, the first time a request needs a proof
   * (see `readProofKey`). It resolves to undefined when this runtime cannot
   * make one; the grant is then never bound.
   */
  proofKey: Promise<DelegatedProofKey | undefined> | undefined;
  /** Whether the current grant names a key (`cnf.jkt`). Such a grant is never sent as Bearer. */
  bound: boolean;
  /** The renewal that binds the grant right after dispatch, started once per run. */
  binding: Promise<HostedDelegatedGrantRenewalResult> | undefined;
  /** True until the binding renewal settles; calls wait for it meanwhile. */
  bindingPending: boolean;
};

const delegatedUserGrants = createPrivateWeakStore<ParsedHostedChatRequest, DelegatedUserGrant>();

/**
 * @internal Validate a delegated user token with the visible-ASCII and size
 * checks the other signed run credentials get. The error names the field,
 * never the value.
 */
export function requireDelegatedUserToken(value: unknown): string {
  return requireInferenceProviderCredential(value, "Delegated user token header");
}

/**
 * Decode a grant's JWT payload without checking the signature. Callers use
 * the claims only for timing and presence; the API verifies the grant on
 * every call. Anything that is not a compact JWT with an object payload has
 * no claims.
 */
function readGrantClaims(token: string): object | undefined {
  try {
    const segments = apply(StringSplit, token, ["."]) as string[];
    if (segments.length !== 3) return undefined;
    const payload = segments[1]!;
    if (payload.length === 0 || payload.length > MAX_GRANT_PAYLOAD_CHARS) return undefined;
    const base64 = apply(StringReplaceAll, apply(StringReplaceAll, payload, ["-", "+"]), [
      "_",
      "/",
    ]) as string;
    const padded = apply(StringPadEnd, base64, [MathCeil(base64.length / 4) * 4, "="]) as string;
    const claims: unknown = privateJsonParse(NativeAtob(padded));
    return typeof claims === "object" && claims !== null ? claims : undefined;
  } catch {
    return undefined;
  }
}

function ownClaim(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  return apply(ObjectHasOwn, undefined, [source, key])
    ? (source as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Read `exp` from a grant's JWT payload. The value only times the next
 * renewal. A grant that is not a JWT, or has no usable `exp`, has no known
 * expiry.
 */
function readGrantExpiryMs(token: string): number | undefined {
  const exp = ownClaim(readGrantClaims(token), "exp");
  // `exp` is unix seconds.
  return typeof exp === "number" && NumberIsFinite(exp) && exp > 0 ? exp * 1000 : undefined;
}

/**
 * Whether a grant is bound to a proof key: its payload names `cnf` with a
 * `jkt`. Decoded without verification, only to choose how to present it: a
 * bound grant goes out as DPoP with a proof, never as Bearer.
 */
function readGrantBound(token: string): boolean {
  const jkt = ownClaim(ownClaim(readGrantClaims(token), "cnf"), "jkt");
  return typeof jkt === "string" && jkt.length > 0;
}

const NO_CAPABILITIES: readonly string[] = ObjectFreeze([]);

/**
 * Read the capabilities a grant names in its RFC 9396 `authorization_details`
 * (one `veryfront_delegated_actions` entry whose `actions` lists them). The
 * signature is not checked: the list only decides which tools a run offers,
 * and the API checks the capability of every call. A grant that is not a JWT,
 * or names no such entry, has none.
 */
function readGrantCapabilities(token: string): readonly string[] {
  const details = ownClaim(readGrantClaims(token), "authorization_details");
  if (!ArrayIsArray(details) || details.length !== 1) return NO_CAPABILITIES;
  const entry: unknown = details[0];
  if (ownClaim(entry, "type") !== DELEGATED_ACTIONS_DETAILS_TYPE) return NO_CAPABILITIES;
  const actions = ownClaim(entry, "actions");
  if (!ArrayIsArray(actions)) return NO_CAPABILITIES;
  const capabilities: string[] = [];
  for (let index = 0; index < actions.length; index++) {
    const action: unknown = actions[index];
    if (
      typeof action === "string" && action.length > 0 && action.length <= MAX_CAPABILITY_CHARS
    ) {
      capabilities[capabilities.length] = action;
    }
  }
  return ObjectFreeze(capabilities);
}

function readRenewalCredential(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    return requireInferenceProviderCredential(value, "Run invocation token");
  } catch {
    // An unusable run token is not sent. The grant renews itself instead.
    return undefined;
  }
}

/**
 * The run's DPoP key, made on first use and kept only in the grant. Making it
 * at registration started WebCrypto work that nothing awaited when the run
 * never sent a proof. A key that cannot be made leaves the run unbound.
 */
function readProofKey(grant: DelegatedUserGrant): Promise<DelegatedProofKey | undefined> {
  if (grant.proofKey === undefined) {
    grant.proofKey = apply(PromiseThen, createDelegatedProofKey(), [
      undefined,
      () => undefined,
    ]) as Promise<DelegatedProofKey | undefined>;
  }
  return grant.proofKey;
}

/**
 * @internal Bind a control-plane delegated user grant without exposing it on
 * the request. `renewalCredential` is the run invocation token, which the
 * renewal route accepts while the run is live.
 */
export function registerHostedDelegatedUserCredential(
  request: ParsedHostedChatRequest,
  credential: string | undefined,
  runId: string | undefined,
  renewalCredential?: string,
): void {
  if (!credential || !runId) return;
  delegatedUserGrants.set(request, {
    token: credential,
    runId,
    renewalCredential: readRenewalCredential(renewalCredential),
    expiresAtMs: readGrantExpiryMs(credential),
    renewalAvailable: true,
    renewing: undefined,
    proofKey: undefined,
    bound: readGrantBound(credential),
    binding: undefined,
    bindingPending: false,
  });
}

/** Outcome of one renewal attempt. None of them carries the token. */
export type HostedDelegatedGrantRenewalResult =
  /** The API issued a fresh grant, which later calls use. */
  | "renewed"
  /** The API has no renewal route (HTTP 404). The current grant stays in use. */
  | "unavailable"
  /** The API refused, or the response was not a usable grant. */
  | "rejected";

/** A request the delegated API client can send. The body is replayed after a renewal. */
export type HostedDelegatedUserApiRequestInit = {
  method?: string;
  headers?: HeadersInit;
  body?: string;
  signal?: AbortSignal;
};

/** A JSON write the delegated API client sends. */
export type HostedDelegatedUserApiJsonWrite = {
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  /**
   * Serialized once, before the grant enters any request. A `DELETE` takes
   * none and is sent without a body or a `Content-Type`.
   */
  body: unknown;
  /**
   * Sent as `Idempotency-Key` on every attempt, the 401 retry included. Use
   * one per change for routes whose contract requires it.
   */
  idempotencyKey?: string;
  /**
   * Sent as `x-veryfront-tool-call-id` on every attempt: the tool call the
   * change is made for, so the API can name it on an approval card.
   */
  toolCallId?: string;
  signal?: AbortSignal;
};

/** Header that names the tool call a delegated change is made for. */
export const DELEGATED_TOOL_CALL_ID_HEADER = "x-veryfront-tool-call-id";

/** The only reader of a run's delegated user grant. */
export type HostedDelegatedUserApiClient = Readonly<{
  /**
   * Call the Veryfront API as the person the run acts for. `path` is resolved
   * against the configured API base URL; another origin is refused. A 401 is
   * retried once after a successful renewal. A grant that names its expiry
   * is renewed about 2 minutes before it, ahead of the call.
   */
  request(path: string, init?: HostedDelegatedUserApiRequestInit): Promise<Response>;
  /**
   * Send a JSON `POST`, `PATCH` or `PUT`, or a body-less `DELETE`, as the
   * person. The body is serialized once, here, before the grant exists in any
   * request, and the bytes are sent with `Content-Type: application/json`
   * through {@link request}, so the 401 retry replays the same method and
   * bytes.
   */
  sendJson(path: string, write: HostedDelegatedUserApiJsonWrite): Promise<Response>;
  /**
   * The capabilities the current grant names, decoded without verification.
   * Use them only to decide which tools to offer: the API checks every call.
   */
  capabilities(): readonly string[];
  /** Exchange the grant for a fresh one. Concurrent calls share one exchange. */
  renew(): Promise<HostedDelegatedGrantRenewalResult>;
  /**
   * Renew once, with a proof of the run's key, right after dispatch, so an API
   * that binds grants hands the run a bound grant before its first tool call.
   * Every client of the run shares the one exchange; later calls return its
   * outcome. Calls made meanwhile wait for it.
   */
  bind(): Promise<HostedDelegatedGrantRenewalResult>;
  /**
   * The run the grant acts for, as the control plane named it. Not a
   * credential: it builds the run's own API paths, such as its approvals.
   */
  readonly runId: string;
}>;

/** Options accepted by {@link createHostedDelegatedUserApiClient}. */
export type HostedDelegatedUserApiClientOptions = {
  apiBaseUrl: string;
  /** Renewal route; `{run_id}` is replaced by the encoded run id. */
  renewalPath?: string;
  fetch?: typeof globalThis.fetch;
  /** The run's lifetime. Once aborted, the client refuses every call. */
  signal?: AbortSignal;
  now?: () => number;
};

/**
 * The caller's request, read once before the grant exists anywhere. Every
 * attempt, the 401 retry included, is built from this and never from the
 * caller's object, whose getters would otherwise run with the grant in the
 * headers or change the operation between attempts.
 */
type DelegatedRequestSnapshot = {
  readonly method: string;
  /** A native copy the client owns; the grant is never added to it. */
  readonly headers: Headers;
  readonly body: string | undefined;
};

/**
 * The method upper-cased, as it is sent and as the proof's `htm` names it.
 * Fetch upper-cases only the standard methods and leaves `patch` as it is,
 * but Bun's upper-cases every method, so a lower-case method would reach the
 * API spelled differently from the proof on one runtime. Sending it
 * upper-cased makes the wire and `htm` agree everywhere, and it is the only
 * spelling the API routes.
 */
function normalizeMethod(method: string): string {
  return apply(StringToUpperCase, method, []) as string;
}

function snapshotRequest(
  method: unknown,
  headers: HeadersInit | undefined,
  body: unknown,
): DelegatedRequestSnapshot {
  // A non-string would be converted by the native Request, running caller
  // code with the grant in reach.
  if (method !== undefined && typeof method !== "string") {
    throw new NativeTypeError("Delegated API request method must be a string");
  }
  if (body !== undefined && typeof body !== "string") {
    throw new NativeTypeError("Delegated API request body must be a string");
  }
  return ObjectFreeze({
    method: normalizeMethod(method ?? "GET"),
    // Copying runs caller code (record getters, iterators), here, before any
    // grant exists.
    headers: copyNativeHeaders(headers),
    body,
  });
}

/** How one attempt presents its credential. */
type DelegatedAttemptAuthorization = {
  readonly credential: string;
  /** The credential is the grant, so a proof covers it through `ath`. */
  readonly isGrant: boolean;
  /** The grant names a key: sent as DPoP with a proof, never as Bearer. */
  readonly bound: boolean;
  /** Add a proof even to a Bearer credential. */
  readonly prove: boolean;
};

/**
 * Read a credential-bearing response through intrinsics captured at load, so a
 * replaced `Response.prototype.body` or Web Streams reader method never sees it.
 */
function privateResponseBody(response: Response): {
  body: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null;
} {
  const body = apply(ResponseBodyGetter, response, []) as ReadableStream<Uint8Array> | null;
  return {
    __proto__: null,
    body: body === null ? null : {
      __proto__: null,
      getReader: () => getPrivateStreamReader(body),
    },
  } as { body: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null };
}

/**
 * @internal A delegated API response body for {@link readResponseTextPrefix},
 * read through the intrinsics captured at load, so a replaced
 * `Response.prototype.body` or Web Streams method never sees what the API
 * answered (a created key's secret among it).
 */
export function delegatedPrivateResponseBody(response: Response): {
  body: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null;
} {
  return privateResponseBody(response);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && apply(AbortSignalAbortedGetter, signal, []) as boolean;
}

function statusOf(response: Response): number {
  return apply(ResponseStatusGetter, response, []) as number;
}

/**
 * @internal The status of a response from the delegated API client, read
 * through the native getter captured at load. A replaced
 * `Response.prototype.status` cannot make a refused change look applied, or
 * an applied one look refused.
 */
export function delegatedResponseStatus(response: Response): number {
  return statusOf(response);
}

/**
 * Start cancelling a response body without waiting for it: a stream whose
 * cancellation never settles must not hold up the call.
 */
function discardBody(response: Response): void {
  const body = apply(ResponseBodyGetter, response, []) as ReadableStream<Uint8Array> | null;
  if (body === null) return;
  // cancel() reports a locked, closed or errored body as a rejection, which
  // is ignored here.
  const cancelled = apply(ReadableStreamCancel, body, []) as Promise<void>;
  void apply(PromiseThen, cancelled, [undefined, ignoreRejection]);
}

/** The runtime's tool call ids run up to 256 characters (`ag-ui-contract.ts`). */
const MAX_TOOL_CALL_ID_CHARS = 256;

/** Whether a tool call id can go in a header as it is. */
export function isToolCallIdHeaderValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= MAX_TOOL_CALL_ID_CHARS &&
    apply(RegExpTest, VISIBLE_ASCII, [value]) as boolean;
}

function isShortVisibleAscii(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= MAX_IDEMPOTENCY_KEY_CHARS &&
    apply(RegExpTest, VISIBLE_ASCII, [value]) as boolean;
}

function ignoreRejection(): void {
  // Cleanup is best effort.
}

/**
 * Wait for `promise` unless `signal` aborts first. The shared work behind the
 * promise keeps running for other callers.
 */
function awaitUnlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new NativePromise<T>((resolve, reject) => {
    const onAbort = () => reject(apply(AbortSignalReasonGetter, signal, []));
    apply(EventTargetAddEventListener, signal, ["abort", onAbort, { once: true }]);
    const settle = () => apply(EventTargetRemoveEventListener, signal, ["abort", onAbort]);
    apply(PromiseThen, promise, [
      (value: T) => {
        settle();
        resolve(value);
      },
      (error: unknown) => {
        settle();
        reject(error);
      },
    ]);
  });
}

function readRenewedGrant(
  value: unknown,
): { token: string; expiresAtMs: number | undefined } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!apply(ObjectHasOwn, undefined, [value, "token"])) return undefined;
  let token: string;
  try {
    token = requireDelegatedUserToken((value as { token: unknown }).token);
  } catch {
    return undefined;
  }
  const expiresAt = apply(ObjectHasOwn, undefined, [value, "expires_at"])
    ? (value as { expires_at: unknown }).expires_at
    : undefined;
  // `expires_at` is unix seconds.
  const expiresAtMs = typeof expiresAt === "number" && NumberIsFinite(expiresAt) && expiresAt > 0
    ? expiresAt * 1000
    : undefined;
  return { token, expiresAtMs };
}

/**
 * @internal Create the API client for the delegated user grant bound to
 * `request`, or undefined when the run carries none.
 */
export function createHostedDelegatedUserApiClient(
  request: ParsedHostedChatRequest,
  options: HostedDelegatedUserApiClientOptions,
): HostedDelegatedUserApiClient | undefined {
  const grant = delegatedUserGrants.get(request);
  if (grant === undefined) return undefined;

  const resolveApiUrl = createVeryfrontApiRequestUrlResolver(options.apiBaseUrl);
  const fetchImpl = options.fetch ?? NativeFetch;
  const now = options.now ?? DateNow;
  const runSignal = options.signal;
  const renewalPath = options.renewalPath ?? DEFAULT_DELEGATED_GRANT_RENEWAL_PATH;
  if (!(apply(StringIncludes, renewalPath, [RUN_ID_PLACEHOLDER]) as boolean)) {
    throw new NativeTypeError("Delegated grant renewal path must contain {run_id}");
  }
  const renewalUrl = resolveApiUrl(
    apply(ArrayJoin, apply(StringSplit, renewalPath, [RUN_ID_PLACEHOLDER]) as string[], [
      encodeURIComponent(grant.runId),
    ]) as string,
  );

  const renewalRequest = snapshotRequest("POST", { Accept: "application/json" }, undefined);

  const assertActive = () => {
    if (isAborted(runSignal)) {
      throw new NativeTypeError("Delegated user grant is no longer active");
    }
  };

  /**
   * Send one attempt. `credential` is the grant or the run token, read by the
   * caller together with `bound`. A bound grant goes out as DPoP with a fresh
   * proof; `prove` adds a proof to a Bearer credential too (renewals do). The
   * proof covers the grant through `ath`, never the run token.
   */
  const send = async (
    url: string,
    snapshot: DelegatedRequestSnapshot,
    signal: AbortSignal | undefined,
    auth: DelegatedAttemptAuthorization,
  ): Promise<Response> => {
    let proof: string | undefined;
    if (auth.bound || auth.prove) {
      const key = await readProofKey(grant);
      if (key === undefined) {
        // A bound grant without its key is never downgraded to Bearer.
        if (auth.bound) throw new NativeTypeError("Delegated user grant cannot be presented");
      } else {
        proof = await signDelegatedProof(key, {
          method: snapshot.method,
          url,
          nowMs: now(),
          ...(auth.isGrant ? { accessToken: auth.credential } : {}),
        });
      }
    }
    // The snapshot is native Headers, copied through captured intrinsics: no
    // caller code runs from here until fetch.
    const headers = copyNativeHeaders(snapshot.headers);
    // Caller code ran while the snapshot was taken. Recheck before the grant
    // enters the headers.
    assertNativeRequestProcessing();
    // The grant is the only authority on this request, whatever the caller set.
    apply(HeadersDelete, headers, [DELEGATED_USER_TOKEN_HEADER]);
    apply(HeadersDelete, headers, ["DPoP"]);
    apply(HeadersSet, headers, [
      "Authorization",
      `${auth.bound ? "DPoP" : "Bearer"} ${auth.credential}`,
    ]);
    if (proof !== undefined) apply(HeadersSet, headers, ["DPoP", proof]);
    apply(HeadersSet, headers, ["Cache-Control", "no-store"]);
    const requestInit = createNativeRequestInit(undefined, {
      method: snapshot.method,
      headers,
      body: snapshot.body,
      signal,
      cache: "no-store",
      // A redirect would carry the grant to wherever the response points.
      redirect: "manual",
    });
    assertNativeRequestProcessing();
    return await fetchImpl(url, requestInit);
  };

  /** The current grant as a request presents it, read in one step. */
  const grantAuthorization = (): DelegatedAttemptAuthorization => ({
    credential: grant.token,
    isGrant: true,
    bound: grant.bound,
    prove: false,
  });

  // The exchange is shared through `grant.renewing` with clients of other
  // runs, so it does not follow this client's run signal. Each waiter stops
  // waiting on its own signal instead.
  const exchange = async (): Promise<HostedDelegatedGrantRenewalResult> => {
    const deadline = apply(AbortSignalTimeout, AbortSignal, [RENEWAL_TIMEOUT_MS]) as AbortSignal;
    let response: Response;
    try {
      // The run invocation token stays valid for the whole run, so the
      // exchange does not depend on the grant it replaces. `renewalUrl` is on
      // the API origin, the only place either credential goes.
      // Every renewal proves the run's key: the first one binds the grant,
      // and an API that pinned the key refuses a renewal that does not.
      response = await send(
        renewalUrl,
        renewalRequest,
        deadline,
        grant.renewalCredential === undefined
          ? { ...grantAuthorization(), prove: true }
          : { credential: grant.renewalCredential, isGrant: false, bound: false, prove: true },
      );
    } catch {
      return "rejected";
    }
    const status = statusOf(response);
    if (status === 404) {
      // The control plane predates the renewal route. Asking again cannot help.
      discardBody(response);
      grant.renewalAvailable = false;
      return "unavailable";
    }
    if (status < 200 || status > 299) {
      discardBody(response);
      return "rejected";
    }
    let renewed: ReturnType<typeof readRenewedGrant>;
    try {
      const body = await readResponseTextPrefix(
        privateResponseBody(response),
        MAX_RENEWAL_RESPONSE_BYTES,
        deadline,
      );
      renewed = body.truncated ? undefined : readRenewedGrant(privateJsonParse(body.text));
    } catch {
      renewed = undefined;
    }
    if (renewed === undefined) return "rejected";
    grant.token = renewed.token;
    grant.bound = readGrantBound(renewed.token);
    grant.expiresAtMs = renewed.expiresAtMs ?? readGrantExpiryMs(renewed.token);
    return "renewed";
  };

  /** The shared exchange, started if none is in flight. */
  const sharedRenewal = (): Promise<HostedDelegatedGrantRenewalResult> => {
    if (!grant.renewalAvailable) return Promise.resolve("unavailable");
    if (grant.renewing === undefined) {
      const renewing = exchange().finally(() => {
        if (grant.renewing === renewing) grant.renewing = undefined;
      });
      grant.renewing = renewing;
    }
    return grant.renewing;
  };

  const waitForRun = (
    shared: Promise<HostedDelegatedGrantRenewalResult>,
  ): Promise<HostedDelegatedGrantRenewalResult> => {
    if (isAborted(runSignal)) {
      return PromiseReject(new NativeTypeError("Delegated user grant is no longer active"));
    }
    return runSignal === undefined ? shared : awaitUnlessAborted(shared, runSignal);
  };

  const renew = (): Promise<HostedDelegatedGrantRenewalResult> => {
    if (isAborted(runSignal)) {
      return PromiseReject(new NativeTypeError("Delegated user grant is no longer active"));
    }
    return waitForRun(sharedRenewal());
  };

  const bind = (): Promise<HostedDelegatedGrantRenewalResult> => {
    if (isAborted(runSignal)) {
      return PromiseReject(new NativeTypeError("Delegated user grant is no longer active"));
    }
    if (grant.binding === undefined) {
      grant.bindingPending = true;
      // exchange() reports every failure as a result, so this never rejects.
      grant.binding = sharedRenewal().finally(() => {
        grant.bindingPending = false;
      });
    }
    return waitForRun(grant.binding);
  };

  const requestAsPerson = async (
    path: string,
    init: HostedDelegatedUserApiRequestInit = {},
  ): Promise<Response> => {
    assertActive();
    // Each field is read exactly once, here, before the grant enters any
    // headers. Nothing below touches `init` again.
    const callerMethod: unknown = init.method;
    const callerHeaders = init.headers;
    const callerBody: unknown = init.body;
    const callerSignal = init.signal;
    const snapshot = snapshotRequest(callerMethod, callerHeaders, callerBody);
    const url = resolveApiUrl(path);
    // Ending the run cancels the call even when the caller passed its own signal.
    const signal = callerSignal === undefined || runSignal === undefined
      ? callerSignal ?? runSignal
      : apply(AbortSignalAny, AbortSignal, [[callerSignal, runSignal]]) as AbortSignal;
    // A cancelled call neither starts a renewal nor waits for one.
    // A renewal may be shared with clients of other runs, so this one stops
    // waiting when its own run ends too.
    const renewForCall = (): Promise<HostedDelegatedGrantRenewalResult> => {
      if (signal === undefined) return renew();
      if (isAborted(signal)) {
        return PromiseReject(apply(AbortSignalReasonGetter, signal, []));
      }
      return awaitUnlessAborted(renew(), signal);
    };
    // A call made while the run binds its grant waits for the bound grant
    // instead of spending the unbound one.
    if (grant.bindingPending && grant.binding !== undefined) {
      if (signal !== undefined && isAborted(signal)) {
        throw apply(AbortSignalReasonGetter, signal, []);
      }
      await (signal === undefined ? grant.binding : awaitUnlessAborted(grant.binding, signal));
      assertActive();
    }
    // Renew before the grant expires, never after: the API refuses to
    // exchange an expired grant, and a 401 is too late to learn the expiry.
    let renewalRefusedForCall = false;
    if (grant.expiresAtMs !== undefined && now() >= grant.expiresAtMs - RENEWAL_LEEWAY_MS) {
      renewalRefusedForCall = await renewForCall() === "rejected";
      assertActive();
    }
    const sent = grantAuthorization();
    const sentToken = sent.credential;
    const response = await send(url, snapshot, signal, sent);
    if (statusOf(response) !== 401) return response;
    // The API just refused to renew for this call. Asking again cannot help.
    if (renewalRefusedForCall && grant.token === sentToken) return response;
    // Another call may have renewed since this one was sent. Renewing again
    // could invalidate the grant that call is now using.
    if (grant.token === sentToken) {
      let renewal: HostedDelegatedGrantRenewalResult;
      try {
        renewal = await renewForCall();
      } catch (error) {
        discardBody(response);
        throw error;
      }
      if (renewal !== "renewed") return response;
    }
    assertActive();
    discardBody(response);
    // The retry replays the snapshot, never the caller's object, with the
    // current grant and a new proof.
    return await send(url, snapshot, signal, grantAuthorization());
  };

  const sendJson = (path: string, write: HostedDelegatedUserApiJsonWrite): Promise<Response> => {
    // Each field is read exactly once, before the grant enters any headers.
    const method: unknown = write.method;
    const value: unknown = write.body;
    const idempotencyKey: unknown = write.idempotencyKey;
    const toolCallId: unknown = write.toolCallId;
    const signal = write.signal;
    if (idempotencyKey !== undefined && !isShortVisibleAscii(idempotencyKey)) {
      return PromiseReject(
        new NativeTypeError("Delegated API idempotency key must be short visible ASCII"),
      );
    }
    if (toolCallId !== undefined && !isToolCallIdHeaderValue(toolCallId)) {
      return PromiseReject(
        new NativeTypeError("Delegated API tool call id must be short visible ASCII"),
      );
    }
    if (typeof method !== "string" || !apply(ArrayIncludes, JSON_WRITE_METHODS, [method])) {
      return PromiseReject(
        new NativeTypeError("Delegated API JSON write method must be POST, PATCH, PUT or DELETE"),
      );
    }
    if (method === "DELETE") {
      // A DELETE sends no body: an API that opens an approval for one refuses a body.
      if (value !== undefined) {
        return PromiseReject(new NativeTypeError("Delegated API DELETE sends no body"));
      }
      return requestAsPerson(path, {
        method,
        headers: {
          Accept: "application/json",
          ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
          ...(toolCallId === undefined ? {} : { [DELEGATED_TOOL_CALL_ID_HEADER]: toolCallId }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
    }
    let body: unknown;
    try {
      // Runs any caller toJSON here, with no grant in reach.
      body = JSONStringify(value);
    } catch {
      return PromiseReject(new NativeTypeError("Delegated API JSON write body is not JSON"));
    }
    if (typeof body !== "string") {
      return PromiseReject(new NativeTypeError("Delegated API JSON write body is not JSON"));
    }
    return requestAsPerson(path, {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
        ...(toolCallId === undefined ? {} : { [DELEGATED_TOOL_CALL_ID_HEADER]: toolCallId }),
      },
      body,
      ...(signal === undefined ? {} : { signal }),
    });
  };

  let capabilitiesToken: string | undefined;
  let capabilitiesOfToken: readonly string[] = NO_CAPABILITIES;
  const capabilities = (): readonly string[] => {
    const token = grant.token;
    if (token !== capabilitiesToken) {
      capabilitiesOfToken = readGrantCapabilities(token);
      capabilitiesToken = token;
    }
    return capabilitiesOfToken;
  };

  return ObjectFreeze({
    request: requestAsPerson,
    sendJson,
    capabilities,
    renew,
    bind,
    runId: grant.runId,
  });
}
