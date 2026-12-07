/**
 * Signed-in Account
 *
 * Who the current credential belongs to, looked up for messages and for the
 * account a project link records. Every lookup is best effort: a failed or
 * slow lookup returns null and never fails the command that asked.
 *
 * @module cli/shared/signed-in-account
 */

import { isApiKeyToken, validateToken } from "../auth/login.ts";

/** The account a session credential belongs to. */
export interface SignedInAccount {
  id: string;
  email: string;
}

/** How long a lookup may delay the command it serves. */
const LOOKUP_TIMEOUT_MS = 5_000;

/**
 * The account `config.apiToken` signs in as, or null when it is unknown. An
 * API key belongs to a project rather than to a person, so it has none.
 */
export async function lookupSignedInAccount(
  config: { apiToken: string; apiUrl: string },
  transport: typeof fetch = fetch,
): Promise<SignedInAccount | null> {
  if (!config.apiToken || isApiKeyToken(config.apiToken)) return null;
  try {
    const user = await validateToken(config.apiToken, undefined, {
      apiBaseUrl: config.apiUrl,
      transport,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    });
    return user ? { id: user.id, email: user.email } : null;
  } catch {
    // Naming the account only adds context; its absence is not a failure.
    return null;
  }
}
