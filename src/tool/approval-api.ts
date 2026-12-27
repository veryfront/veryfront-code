/**
 * How the approval channel reaches the Veryfront API: one bounded request at a time, and which failures a later
 * attempt may not hit.
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import {
  chainPrivatePromise,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { notThenable } from "./account-approval-rules.ts";

export interface ApprovalApiOptions {
  /** Veryfront API base URL. */
  apiUrl: string;
  /** Credential the run's approvals are asked for with. */
  authToken: string;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  /** Longest wait for any one API response before it counts as failed. */
  requestTimeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

// Captured before project code runs: where requests go must not depend on globals project code can replace.
const nativeFetch = fetch;
const responseText = Response.prototype.text;
const apply = Reflect.apply;
const signalTimeout = AbortSignal.timeout;
const signalAny = AbortSignal.any;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const numberIsFinite = Number.isFinite;
const stringEndsWith = String.prototype.endsWith;
const stringSlice = String.prototype.slice;

/** The requests of one approval channel. */
export function connectApprovalApi(options: ApprovalApiOptions) {
  const doFetch = options.fetch ?? nativeFetch;
  let base = options.apiUrl;
  while (apply(stringEndsWith, base, ["/"])) base = apply(stringSlice, base, [0, -1]) as string;
  const pollIntervalMs = positiveMs(
    "pollIntervalMs",
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
  );
  const requestTimeoutMs = positiveMs(
    "requestTimeoutMs",
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const send = async (path: string, init: RequestInit = {}) => {
    // A response that never completes fails after the timeout instead of holding the call forever.
    const timeout = apply(signalTimeout, AbortSignal, [requestTimeoutMs]) as AbortSignal;
    const response = await chainPrivatePromise(
      resolvePrivatePromise(),
      () =>
        doFetch(`${base}${path}`, {
          ...init,
          signal: init.signal
            ? apply(signalAny, AbortSignal, [[init.signal, timeout]]) as AbortSignal
            : timeout,
          headers: {
            Authorization: `Bearer ${options.authToken}`,
            "Content-Type": "application/json",
            ...init.headers,
          },
        }),
    );
    // A body that fails to arrive is a transport failure, never an empty answer.
    const text = await observePrivatePromise(apply(responseText, response, []) as Promise<string>);
    let body: unknown = {};
    try {
      const parsed = privateJsonParse(text);
      body = typeof parsed === "object" && parsed !== null ? notThenable(parsed) : parsed;
    } catch (error) {
      // Only an error response may carry a body that is not JSON.
      if (response.ok) throw error;
    }
    return notThenable({ response, body });
  };
  const failure = (response: Response, body: unknown) =>
    INVALID_ARGUMENT.create({
      detail: `Approval request failed: HTTP ${response.status} ${
        (body as { detail?: string }).detail ?? ""
      }`.trim(),
    });
  return { failure, pollIntervalMs, requestTimeoutMs, send };
}

function positiveMs(name: string, value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  // Zero, negative or non-finite values would poll back to back or never wait at all.
  if (!numberIsFinite(ms) || ms <= 0) {
    throw INVALID_ARGUMENT.create({
      detail: `Approval ${name} must be a positive, finite number of milliseconds`,
    });
  }
  return ms;
}

/** A 429 or 5xx answer, which a later attempt may not get. */
export class TransientApprovalFailure extends Error {
  constructor(response: Response, body: unknown) {
    super(
      `Approval request failed: HTTP ${response.status} ${
        (body as { detail?: string }).detail ?? ""
      }`.trim(),
    );
    this.name = "TransientApprovalFailure";
  }
}

export function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Whether the same request may succeed when it is sent again. */
export function isRetryableFailure(error: unknown): boolean {
  return isTransportFailure(error) || error instanceof TransientApprovalFailure;
}

/** A failure to reach the API at all (network or timeout), which a later attempt may not hit. */
export function isTransportFailure(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError"));
}

/** Sleeps `ms`, or rejects with the signal's own reason as soon as it aborts. */
export async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    const done = () => {
      nativeClearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = nativeSetTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
  signal?.throwIfAborted();
}
