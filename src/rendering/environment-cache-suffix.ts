/**
 * Keeps cached pages of different project environments apart.
 *
 * @module rendering/environment-cache-suffix
 */

import { requireKnownProjectEnv } from "#veryfront/data/project-env.ts";
import { isSSRIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

// Makes the name useless for guessing a value. Each server process has its own,
// so processes that share a store don't share isolated pages.
const PROCESS_SECRET = crypto.randomUUID();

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
  const entries = Object.keys(variables).sort(compareStrings).map((
    name,
  ) => [name, variables[name]]);
  const name = await computeHash(JSON.stringify([PROCESS_SECRET, entries]));
  return `:env-${name.slice(0, 32)}`;
}
