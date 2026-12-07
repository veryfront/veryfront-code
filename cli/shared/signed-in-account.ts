/**
 * Signed-in Account
 *
 * Who the current credential belongs to, looked up for the account a project
 * link records and to tell a stale link's causes apart. Only the account id is
 * kept: messages never name the person signed in. Every lookup is best effort:
 * a failed or slow lookup returns null and never fails the command that asked.
 *
 * @module cli/shared/signed-in-account
 */

import { isApiKeyToken, validateToken } from "../auth/login.ts";
import type { ApiClient } from "./config.ts";

/** The account a session credential belongs to. */
export interface SignedInAccount {
  id: string;
}

/** How long a lookup may delay the command it serves. */
const LOOKUP_TIMEOUT_MS = 5_000;

/** An API key belongs to a project rather than to a person, so it has no account. */
function hasAccount(apiToken: string): boolean {
  return Boolean(apiToken) && !isApiKeyToken(apiToken);
}

function accountFrom(value: unknown): SignedInAccount | null {
  if (value === null || typeof value !== "object") return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" && id.trim() !== "" ? { id } : null;
}

/** The account `config.apiToken` signs in as, or null when it is unknown. */
export async function lookupSignedInAccount(
  config: { apiToken: string; apiUrl: string },
  transport: typeof fetch = fetch,
): Promise<SignedInAccount | null> {
  if (!hasAccount(config.apiToken)) return null;
  try {
    const user = await validateToken(config.apiToken, undefined, {
      apiBaseUrl: config.apiUrl,
      transport,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    });
    return accountFrom(user);
  } catch {
    // The account only adds context; its absence is not a failure.
    return null;
  }
}

/**
 * The account `apiToken` signs in as, looked up through `client`, the
 * caller's own API transport, or null when it is unknown.
 */
export async function lookupSignedInAccountWith(
  client: ApiClient,
  apiToken: string,
): Promise<SignedInAccount | null> {
  if (!hasAccount(apiToken)) return null;
  try {
    return accountFrom(
      await client.get<unknown>("/me", undefined, {
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        retryPolicy: "none",
      }),
    );
  } catch {
    // The account only adds context; its absence is not a failure.
    return null;
  }
}
