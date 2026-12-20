import { fileURLToPath } from "node:url";
import { ExecutorDiscoveryError } from "./executor-discovery-schema.ts";

/** Check the installed Node executor before evaluating any project configuration.
 * These paths identify the compiled public exports, not the project's SDK.
 * This is a local consistency check, never authority to grant access.
 */
export async function verifyExecutorSdkImports(
  backend: string,
  resolveSdk: (name: string) => string,
  canonicalize: (path: string) => Promise<string>,
) {
  try {
    const root = new URL("../../", backend);
    for (
      const [name, entry] of [
        ["veryfront", "index.js"],
        ["veryfront/agent", "agent/index.js"],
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
