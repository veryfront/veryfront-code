/**
 * Whether this process may evaluate project modules for discovery.
 *
 * @module discovery/host-evaluation
 */

import { NOT_SUPPORTED } from "#veryfront/errors";
import { isAgentIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";

/**
 * Refuse to evaluate project modules here while agents run in the project
 * worker. Any module could import an agent or a tool. `what` starts the error.
 */
export function assertProjectModulesRunHere(what: string): void {
  if (!isAgentIsolationEnabled()) return;
  throw NOT_SUPPORTED.create({
    detail: `${what} cannot run while agents run in the project worker (WORKER_ISOLATION_AGENTS)`,
  });
}
