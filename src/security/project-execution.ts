/**
 * Where a project's own code runs for one request.
 *
 * @module security/project-execution
 */

import { statSync } from "node:fs";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { readOwnDataProperty, requiresIsolatedProjectRuntime } from "./project-locality.ts";
import { isIsolatedApiPreparationSupported } from "./sandbox/isolation-capability.ts";
import {
  isProjectRunnerProcessSupported,
  PROJECT_RUNNER_LAUNCHER_ENV,
} from "./sandbox/project-runner-process.ts";
import { isCompiledBinaryRuntime } from "./sandbox/worker-permissions.ts";
import {
  getHostEnvBoolean,
  getIsolationPosture,
  isAgentIsolationEnabled,
  isMiddlewareIsolationEnabled,
  isWorkerIsolationEnabled,
  isWorkflowIsolationEnabled,
  WORKER_ISOLATION_PROCESS_ENV,
} from "./sandbox/worker-pool.ts";

/**
 * - `host`: this runtime may load the project's code itself. An isolation
 *   setting can still send single modules to a worker.
 * - `runner`: only a separate runner process may load it. The server must not
 *   evaluate any project module for the request, on any path.
 * - `refuse`: nothing here may run it. Answer `project-execution-unavailable`.
 */
export type ProjectExecution = "host" | "runner" | "refuse";

/** A kind of project code that a runner process can serve. */
export type RunnerSurface =
  | "agent"
  | "api-route"
  | "middleware"
  | "project-run"
  | "workflow-run";

/** Whether the isolation settings and this build send a surface to a worker. */
const SURFACE_ISOLATED: Readonly<Record<RunnerSurface, () => boolean>> = {
  "api-route": () => isWorkerIsolationEnabled() && isIsolatedApiPreparationSupported(),
  "middleware": () => isMiddlewareIsolationEnabled() && isIsolatedApiPreparationSupported(),
  // Agents, tools and prompts: listing them and running them.
  agent: () => isAgentIsolationEnabled() && isIsolatedApiPreparationSupported(),
  // Runs of the project's tasks and evals.
  "project-run": () => isAgentIsolationEnabled() && isIsolatedApiPreparationSupported(),
  "workflow-run": () => isWorkflowIsolationEnabled() && isIsolatedApiPreparationSupported(),
};

/**
 * Whether isolated code gets a process of its own, started by the configured
 * launcher. A worker inside the server process does not count.
 */
function startsProjectProcesses(): boolean {
  return getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV, false) &&
    getHostEnv(PROJECT_RUNNER_LAUNCHER_ENV)?.startsWith("/") === true &&
    isProjectRunnerProcessSupported();
}

/**
 * What keeps isolated code from getting a process of its own: the setting to
 * fix, or `undefined` when nothing does.
 */
export function findProjectProcessGap(): string | undefined {
  if (!getIsolationPosture().master) return "WORKER_ISOLATION_ENABLED";
  if (!getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV, false)) return WORKER_ISOLATION_PROCESS_ENV;
  const launcher = getHostEnv(PROJECT_RUNNER_LAUNCHER_ENV);
  if (!launcher?.startsWith("/") || !isExecutableFile(launcher)) return PROJECT_RUNNER_LAUNCHER_ENV;
  return isProjectRunnerProcessSupported() ? undefined : "a runtime that can start processes";
}

/**
 * Whether the path is a file that someone can run. Whether that includes this
 * server shows when a process starts: `accessSync` doesn't know its groups.
 */
function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch (_) {
    // Missing or out of reach: no process can start with it.
    return false;
  }
}

let compiledOverrideForTests: boolean | undefined;

/** Whether a project's process can only import what the server gave it. Not when run from source. */
export function deniesUnlistedImports(): boolean {
  return startsProjectProcesses() && (compiledOverrideForTests ?? isCompiledBinaryRuntime());
}

/** Answer as a compiled server. Testing only. Pass `undefined` to restore. */
export function __setCompiledServerForTests(value: boolean | undefined): void {
  compiledOverrideForTests = value;
}

/**
 * Decide where a surface runs the project's code: the one answer every gate on
 * the path of a request uses, so they cannot disagree.
 *
 * A runtime that may run project code itself answers `host`, whatever the
 * isolation settings say. Every other runtime needs all of the runner's
 * settings; one that is missing or unusable means `refuse`. So does a context
 * without a resolved config, because the server would load the project's config
 * file itself.
 *
 * A surface that no runner serves asks `requiresIsolatedProjectRuntime`
 * directly, which has no third answer to mishandle.
 */
export function resolveProjectExecution(
  context: unknown,
  surface: RunnerSurface,
): ProjectExecution {
  if (!requiresIsolatedProjectRuntime(context)) return "host";
  const servedByRunner = SURFACE_ISOLATED[surface]() && startsProjectProcesses() &&
    readOwnDataProperty(context, "config") !== undefined;
  return servedByRunner ? "runner" : "refuse";
}
