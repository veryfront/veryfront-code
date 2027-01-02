/** Identity of the person a chat belongs to. */
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";

/**
 * Stable chat owner of a signed-in user. It is a hash of the issuer and subject, so a stored
 * conversation does not name the user.
 */
export async function chatOwnerOf(
  identity: Pick<ApplicationIdentity, "issuer" | "subject">,
): Promise<string> {
  return await sha256Hex([identity.issuer, identity.subject]);
}

/** Hash a list of strings. The JSON encoding keeps different lists apart. */
export async function sha256Hex(values: readonly string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(values));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
