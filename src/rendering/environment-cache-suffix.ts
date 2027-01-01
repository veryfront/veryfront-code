/**
 * Keeps cached pages of different project environments apart.
 *
 * @module rendering/environment-cache-suffix
 */

import { requireKnownProjectEnv } from "#veryfront/data/project-env.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { getProjectRenderStage } from "./project-render-stage.ts";
import { assertOwnProcess, rendersOnlyInWorker } from "./ssr-isolation-gate.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

/** Whether pages of the project can come from its worker, if not all of them. */
function triesPages(target?: { projectId?: string; environment?: string }): boolean {
  const environment = target?.environment;
  return (environment === "production" || environment === "preview") &&
    getProjectRenderStage(target?.projectId, environment) === "trial";
}

// Makes the name useless for guessing a value. Each server process has its own,
// so processes that share a store don't share isolated pages.
const PROCESS_SECRET = crypto.randomUUID();

/**
 * Names the environment that a page rendered in the project's worker can read,
 * for use in a cache key. Empty for a page that reads none or renders here.
 * Throws if the page is refused or the request's environment is not known, so that no cached page
 * answers it either.
 */
export async function environmentCacheSuffix(
  target?: { projectId?: string; environment?: string },
): Promise<string> {
  const isolated = rendersOnlyInWorker(target);
  if (!isolated && !triesPages(target)) return "";
  // Before anything stored can answer either.
  assertOwnProcess(target);
  let projectEnv: ReturnType<typeof requireKnownProjectEnv>;
  try {
    projectEnv = requireKnownProjectEnv();
  } catch (error) {
    // Without a known environment the worker renders nothing, and this process does.
    if (!isolated) return "";
    throw error;
  }
  if (projectEnv === undefined) return "";
  const variables = withoutServerOnlyVariables(projectEnv);
  const entries = Object.keys(variables).sort(compareStrings).map((
    name,
  ) => [name, variables[name]]);
  const name = await computeHash(JSON.stringify([PROCESS_SECRET, entries]));
  return `:env-${name.slice(0, 32)}`;
}
