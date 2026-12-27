/**
 * A shared runtime that may not run project code itself, but has isolation on,
 * must run it in a separate process.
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
import { HOST_PROJECT_EXECUTION_OVERRIDE_ENV } from "./host-execution-policy.ts";

export interface ProjectExecutionPosture {
  /** The runtime serves more than its own project. */
  sharedRuntime: boolean;
  /** The server process may run project code itself. */
  hostExecutionAllowed: boolean;
  /** At least one kind of project code runs isolated. */
  isolationInForce: boolean;
  /** Isolated project code runs in a process of its own. */
  projectProcess?: boolean;
}

/** Throw when isolated project code would run inside the server process. */
export function requireProjectProcess(
  {
    sharedRuntime,
    hostExecutionAllowed,
    isolationInForce,
    projectProcess = getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV, false),
  }: ProjectExecutionPosture,
): void {
  if (!sharedRuntime || hostExecutionAllowed || !isolationInForce || projectProcess) return;
  throw CONFIG_INVALID.create({
    detail: `Worker isolation is on and ${HOST_PROJECT_EXECUTION_OVERRIDE_ENV} is off, ` +
      `so a shared runtime needs ${WORKER_ISOLATION_PROCESS_ENV}=1`,
  });
}
