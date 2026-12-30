/**
 * Keeps cached pages of different project environments apart.
 *
 * @module rendering/environment-cache-suffix
 */

import { requireKnownProjectEnv } from "#veryfront/data/project-env.ts";
import { isSSRIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

/**
 * Names the environment that a page rendered in the project's worker can read,
 * for use in a cache key. Empty for a page that reads none or renders here.
 * Throws if the request's environment is not known, so that no cached page
 * answers it either.
 */
export async function environmentCacheSuffix(): Promise<string> {
  if (!isSSRIsolationEnabled()) return "";
  const projectEnv = requireKnownProjectEnv();
  if (projectEnv === undefined) return "";
  const variables = withoutServerOnlyVariables(projectEnv);
  const entries = Object.keys(variables).sort().map((name) => [name, variables[name]]);
  return `:env-${(await computeHash(JSON.stringify(entries))).slice(0, 32)}`;
}
