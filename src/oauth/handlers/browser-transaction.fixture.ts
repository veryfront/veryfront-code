import { readOAuthBrowserTransaction } from "./browser-transaction.ts";

// A deterministic cookie for tests that exercise individual callback state rows.
export function fixtureCookie(state: string): string {
  return `vf_oauth_tx_${state}=${"a".repeat(64)}`;
}

export async function fixtureStateKey(state: string): Promise<string> {
  const transaction = await readOAuthBrowserTransaction(
    state,
    new URL("http://localhost:3000"),
    fixtureCookie(state),
  );
  if (!transaction) throw new Error("Invalid fixture transaction");
  return transaction.stateKey;
}
