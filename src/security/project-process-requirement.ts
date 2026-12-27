/**
 * A server that does not run project code itself, but has isolation on, must run
 * it in a separate process.
 *
 * Without the process setting, isolated project code runs in a worker thread of
 * the server process. That choice is made per request, so check it at startup.
 *
 * @module security/project-process-requirement
 */

import { CONFIG_INVALID } from "#veryfront/errors";
import {
  getHostEnvBoolean,
  WORKER_ISOLATION_PROCESS_ENV,
} from "#veryfront/security/sandbox/worker-pool.ts";

export interface ProjectExecutionPosture {
  /** The server process may run project code itself. */
  serverRunsProjectCode: boolean;
  /** At least one kind of project code runs isolated. */
  isolationInForce: boolean;
  /** Isolated project code runs in a process of its own. */
  projectProcess?: boolean;
}

/** Throw when isolated project code would run inside the server process. */
export function requireProjectProcess(
  {
    serverRunsProjectCode,
    isolationInForce,
    projectProcess = getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV, false),
  }: ProjectExecutionPosture,
): void {
  if (serverRunsProjectCode || !isolationInForce || projectProcess) return;
  throw CONFIG_INVALID.create({
    detail: "Worker isolation is on and this server does not run project code itself, " +
      `so it needs ${WORKER_ISOLATION_PROCESS_ENV}=1`,
  });
}
