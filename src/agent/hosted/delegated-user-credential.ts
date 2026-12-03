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
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";

import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";

/** Internal control-plane credential that lets a hosted run act as its requester. */
export const DELEGATED_USER_TOKEN_HEADER = "X-Veryfront-Delegated-User-Token";
/** Default API route that exchanges a live grant for a fresh one. */
export const DEFAULT_DELEGATED_GRANT_RENEWAL_PATH = "/runs/{run_id}/delegated-grant/renew";

const RUN_ID_PLACEHOLDER = "{run_id}";
const MAX_RENEWAL_RESPONSE_BYTES = 32 * 1024;
/** Renew this long before a known expiry, so a call in flight stays valid. */
const RENEWAL_LEEWAY_MS = 60_000;
/** A renewal is shared by every client of the run, so it has its own deadline. */
const RENEWAL_TIMEOUT_MS = 30_000;

const apply = Reflect.apply;
const ObjectFreeze = Object.freeze;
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
const ArrayJoin = Array.prototype.join;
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
  /** Known only after a renewal that reported it. */
  expiresAtMs: number | undefined;
  /** False once the API answered that it has no renewal route. */
  renewalAvailable: boolean;
  renewing: Promise<HostedDelegatedGrantRenewalResult> | undefined;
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

/** @internal Bind a control-plane delegated user grant without exposing it on the request. */
export function registerHostedDelegatedUserCredential(
  request: ParsedHostedChatRequest,
  credential: string | undefined,
  runId: string | undefined,
): void {
  if (!credential || !runId) return;
  delegatedUserGrants.set(request, {
    token: credential,
    runId,
    expiresAtMs: undefined,
    renewalAvailable: true,
    renewing: undefined,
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

/** The only reader of a run's delegated user grant. */
export type HostedDelegatedUserApiClient = Readonly<{
  /**
   * Call the Veryfront API as the person the run acts for. `path` is resolved
   * against the configured API base URL; another origin is refused. A 401 is
   * retried once after a successful renewal.
   */
  request(path: string, init?: HostedDelegatedUserApiRequestInit): Promise<Response>;
  /** Exchange the grant for a fresh one. Concurrent calls share one exchange. */
  renew(): Promise<HostedDelegatedGrantRenewalResult>;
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

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && apply(AbortSignalAbortedGetter, signal, []) as boolean;
}

function statusOf(response: Response): number {
  return apply(ResponseStatusGetter, response, []) as number;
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

  const assertActive = () => {
    if (isAborted(runSignal)) {
      throw new NativeTypeError("Delegated user grant is no longer active");
    }
  };

  const send = (
    url: string,
    init: HostedDelegatedUserApiRequestInit,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    const headers = copyNativeHeaders(init.headers);
    // Copying runs caller code. Recheck before the grant enters the headers.
    assertNativeRequestProcessing();
    // The grant is the only authority on this request, whatever the caller set.
    apply(HeadersDelete, headers, [DELEGATED_USER_TOKEN_HEADER]);
    apply(HeadersSet, headers, ["Authorization", `Bearer ${grant.token}`]);
    apply(HeadersSet, headers, ["Cache-Control", "no-store"]);
    const requestInit = createNativeRequestInit(undefined, {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      signal,
      cache: "no-store",
      // A redirect would carry the grant to wherever the response points.
      redirect: "manual",
    });
    assertNativeRequestProcessing();
    return fetchImpl(url, requestInit);
  };

  // The exchange is shared through `grant.renewing` with clients of other
  // runs, so it does not follow this client's run signal. Each waiter stops
  // waiting on its own signal instead.
  const exchange = async (): Promise<HostedDelegatedGrantRenewalResult> => {
    const deadline = apply(AbortSignalTimeout, AbortSignal, [RENEWAL_TIMEOUT_MS]) as AbortSignal;
    let response: Response;
    try {
      response = await send(
        renewalUrl,
        { method: "POST", headers: { Accept: "application/json" } },
        deadline,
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
      const body = await readResponseTextPrefix(response, MAX_RENEWAL_RESPONSE_BYTES, deadline);
      renewed = body.truncated ? undefined : readRenewedGrant(privateJsonParse(body.text));
    } catch {
      renewed = undefined;
    }
    if (renewed === undefined) return "rejected";
    grant.token = renewed.token;
    grant.expiresAtMs = renewed.expiresAtMs;
    return "renewed";
  };

  const renew = (): Promise<HostedDelegatedGrantRenewalResult> => {
    if (isAborted(runSignal)) {
      return PromiseReject(new NativeTypeError("Delegated user grant is no longer active"));
    }
    if (!grant.renewalAvailable) return Promise.resolve("unavailable");
    if (grant.renewing === undefined) {
      const renewing = exchange().finally(() => {
        if (grant.renewing === renewing) grant.renewing = undefined;
      });
      grant.renewing = renewing;
    }
    return runSignal === undefined ? grant.renewing : awaitUnlessAborted(grant.renewing, runSignal);
  };

  return ObjectFreeze({
    async request(
      path: string,
      init: HostedDelegatedUserApiRequestInit = {},
    ): Promise<Response> {
      assertActive();
      if (init.body !== undefined && typeof init.body !== "string") {
        throw new NativeTypeError("Delegated API request body must be a string");
      }
      const url = resolveApiUrl(path);
      // Ending the run cancels the call even when the caller passed its own signal.
      const signal = init.signal === undefined || runSignal === undefined
        ? init.signal ?? runSignal
        : apply(AbortSignalAny, AbortSignal, [[init.signal, runSignal]]) as AbortSignal;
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
      if (grant.expiresAtMs !== undefined && now() >= grant.expiresAtMs - RENEWAL_LEEWAY_MS) {
        await renewForCall();
        assertActive();
      }
      const sentToken = grant.token;
      const response = await send(url, init, signal);
      if (statusOf(response) !== 401) return response;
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
      return await send(url, init, signal);
    },
    renew,
  });
}
