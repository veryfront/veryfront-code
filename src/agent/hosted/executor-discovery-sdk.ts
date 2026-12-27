import { fileURLToPath } from "node:url";
import { ExecutorDiscoveryError } from "./executor-discovery-schema.ts";

/** Check the installed Node executor before evaluating any project configuration.
 * Bind each layout to its own public exports before any project fallback.
 * This is a local consistency check, never authority to grant access.
 */
export async function verifyExecutorSdkImports(
  backend: string,
  resolveSdk: (name: string) => string,
  canonicalize: (path: string) => Promise<string>,
) {
  try {
    const extension = new URL(backend).pathname.endsWith(".ts") ? "ts" : "js";
    const root = new URL("../../", backend);
    for (
      const [name, entry] of [
        ["veryfront", `index.${extension}`],
        ["veryfront/agent", `agent/index.${extension}`],
      ] as const
    ) {
      const expected = new URL(entry, root);
      const path = fileURLToPath(expected);
      if (resolveSdk(name) !== expected.href || await canonicalize(path) !== path) {
        throw new ExecutorDiscoveryError("CONFIG_INVALID");
      }
    }
  } catch {
    throw new ExecutorDiscoveryError("CONFIG_INVALID");
  }
}
