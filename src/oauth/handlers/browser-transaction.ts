import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { DEFAULT_OAUTH_STATE_TTL_MS } from "../state-utils.ts";

const STATE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SECRET_PATTERN = /^[a-f0-9]{64}$/;
const MAX_COOKIE_HEADER_LENGTH = 64 * 1024;

function transactionCookieName(state: string, appUrl: URL): string | null {
  if (!STATE_PATTERN.test(state)) return null;
  const prefix = appUrl.protocol === "https:" ? "__Host-" : "";
  return `${prefix}vf_oauth_tx_${state}`;
}

function cookieAttributes(appUrl: URL, maxAge: number): string {
  const secure = appUrl.protocol === "https:" ? "; Secure" : "";
  return `Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${maxAge}`;
}

async function transactionStateKey(state: string, secret: string): Promise<string> {
  return `vf-oauth-tx-${await computeHash(JSON.stringify([state, secret]))}`;
}

/** Start a browser transaction using the existing opaque state-store key contract. */
export async function createOAuthBrowserTransaction(state: string, appUrl: URL) {
  const name = transactionCookieName(state, appUrl);
  if (!name) throw new Error("Invalid OAuth transaction state");
  const secret = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    stateKey: await transactionStateKey(state, secret),
    setCookie: `${name}=${secret}; ${cookieAttributes(appUrl, DEFAULT_OAUTH_STATE_TTL_MS / 1000)}`,
  };
}

/** Read exactly one transaction cookie and resolve its opaque state-store key. */
export async function readOAuthBrowserTransaction(
  state: string,
  appUrl: URL,
  cookieHeader: string | null,
): Promise<{ stateKey: string; clearCookie: string } | null> {
  const name = transactionCookieName(state, appUrl);
  if (!name || !cookieHeader || cookieHeader.length > MAX_COOKIE_HEADER_LENGTH) return null;
  const prefix = `${name}=`;
  let secret: string | undefined;
  for (const cookie of cookieHeader.split(";")) {
    const pair = cookie.trim();
    if (!pair.startsWith(prefix)) continue;
    if (secret !== undefined) return null;
    secret = pair.slice(prefix.length);
  }
  if (!secret || !SECRET_PATTERN.test(secret)) return null;
  return {
    stateKey: await transactionStateKey(state, secret),
    clearCookie: `${name}=; ${cookieAttributes(appUrl, 0)}`,
  };
}
