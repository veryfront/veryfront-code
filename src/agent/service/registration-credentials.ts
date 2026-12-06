import { CONFIG_INVALID, isVeryfrontError, NETWORK_ERROR } from "#veryfront/errors";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { readProxyResponseJson, settleProxyResponseBody } from "#veryfront/proxy/response-body.ts";

/** Client credentials with which a service obtains its own registration token. */
export type AgentServiceClientCredentials = { clientId: string; clientSecret: string };

/** Renew before the API refuses the token, so a heartbeat does not start with a refusal. */
const RENEWAL_MARGIN_MS = 60_000;
/** Reuse period for a token that does not state when it expires. */
const DEFAULT_LIFETIME_MS = 5 * 60_000;
const MAX_LIFETIME_MS = 60 * 60_000;
const TOKEN_REQUEST_TIMEOUT_MS = 5_000;
/** Same limits as the OAuth client: a broken API cannot make the service buffer without bound. */
const MAX_TOKEN_RESPONSE_BYTES = 128 * 1024;
const MAX_ACCESS_TOKEN_LENGTH = 64 * 1024;

function readExpiryMs(token: string): number | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const claims: unknown = JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));
    const exp = typeof claims === "object" && claims !== null
      ? (claims as { exp?: unknown }).exp
      : undefined;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    // The token is opaque to this client: it is only read to decide when to renew.
    return undefined;
  }
}

/** When to renew a token received now. `expiresIn` is the response's `expires_in`, in seconds. */
function renewAtMs(token: string, expiresIn: unknown, nowMs: number): number {
  const stated = typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
    ? nowMs + expiresIn * 1000
    : undefined;
  const claimed = readExpiryMs(token);
  const expiresAt = stated !== undefined && claimed !== undefined
    ? Math.min(stated, claimed)
    : stated ?? claimed ?? nowMs + DEFAULT_LIFETIME_MS + RENEWAL_MARGIN_MS;
  // A short-lived token is still reused for half of its life.
  const margin = Math.min(RENEWAL_MARGIN_MS, (expiresAt - nowMs) / 2);
  return Math.min(expiresAt - margin, nowMs + MAX_LIFETIME_MS);
}

/**
 * A fetch that authenticates with client credentials. It reuses one token until
 * shortly before it expires, and renews it once when the API answers 401.
 */
export function createClientCredentialsFetch(input: {
  apiUrl: string;
  credentials: AgentServiceClientCredentials;
  fetch: typeof globalThis.fetch;
}): typeof globalThis.fetch {
  const endpoint = new URL("/auth/token", input.apiUrl).toString();
  let current: { token: string; renewAtMs: number } | undefined;
  let pending: Promise<string> | undefined;

  async function requestToken(): Promise<string> {
    let response: Response;
    let payload: unknown;
    // Shared by every waiting request, so no single caller's signal may cancel it.
    const signal = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS);
    try {
      response = await input.fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: input.credentials.clientId,
          client_secret: input.credentials.clientSecret,
        }),
        // The secret goes to the configured API only.
        redirect: "error",
        signal,
      });
      if (response.ok) {
        payload = await readProxyResponseJson(response, MAX_TOKEN_RESPONSE_BYTES, signal);
      } else {
        await settleProxyResponseBody(response);
      }
    } catch (cause) {
      if (cause instanceof SyntaxError || isVeryfrontError(cause)) throw cause;
      throw NETWORK_ERROR.create({ detail: "Agent service token request failed", cause });
    }
    if (!response.ok) {
      throw NETWORK_ERROR.create({
        detail: `Agent service token request failed with HTTP ${response.status}`,
        context: { httpStatus: response.status },
      });
    }
    const body = typeof payload === "object" && payload !== null
      ? payload as { access_token?: unknown; expires_in?: unknown }
      : {};
    const token = body.access_token;
    if (
      typeof token !== "string" || token.length > MAX_ACCESS_TOKEN_LENGTH ||
      !/^[\x21-\x7e]+$/.test(token)
    ) {
      throw CONFIG_INVALID.create({ detail: "Agent service token response has no usable token" });
    }
    current = { token, renewAtMs: renewAtMs(token, body.expires_in, Date.now()) };
    return token;
  }

  function getToken(refused?: string): Promise<string> {
    if (current && current.token !== refused && Date.now() < current.renewAtMs) {
      return Promise.resolve(current.token);
    }
    pending ??= requestToken().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  return async (request, init) => {
    const send = (token: string) => {
      const headers = new Headers(init && "headers" in init ? init.headers : undefined);
      headers.set("Authorization", `Bearer ${token}`);
      return input.fetch(request, { ...init, headers });
    };
    // The token request is shared, so a caller that gives up stops waiting without cancelling it.
    const signal = init?.signal ?? (request instanceof Request ? request.signal : undefined);
    const token = await awaitAbortable(getToken(), signal ?? undefined);
    const response = await send(token);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    return await send(await awaitAbortable(getToken(token), signal ?? undefined));
  };
}
