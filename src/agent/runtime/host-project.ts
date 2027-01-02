/**
 * Whether a run belongs to the project that the server's own credential is for.
 *
 * @module agent/runtime/host-project
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";

/** Unset until a server starts, and on a local proxy for the developer's own projects. */
let served: Readonly<{ many: boolean; hostProjectId?: string }> | undefined;

function readHostProjectId(): string | undefined {
  return getHostEnv("VERYFRONT_PROJECT_ID")?.trim() || undefined;
}

/**
 * Record, when a server starts, whether it serves one project or many.
 * The project an operator pins a server to can be another one than the
 * credential is for, so it does not count here.
 *
 * A process that serves many projects stays one that does.
 */
export function recordServedProjects(projects: "one" | "many"): void {
  if (served?.many) return;
  served = {
    many: projects === "many",
    hostProjectId: readHostProjectId(),
  };
}

/**
 * True when the active run may use the server's credential for `hostProject`,
 * the slug or ID in `VERYFRONT_PROJECT_SLUG`.
 *
 * Every run on a server for one project may. On any other server, the run must
 * name the same project: by ID when both IDs are known, otherwise by the value
 * in `VERYFRONT_PROJECT_SLUG`. Outside a server for many projects, a run
 * without a project identity may use it too.
 */
export function isHostProjectRun(hostProject: string): boolean {
  if (served?.many === false) return true;
  const { projectId, projectSlug, environmentId } = getTrustedProjectEnvIdentity() ?? {};
  if (!projectId && !projectSlug && !environmentId) return served === undefined;
  const hostProjectId = served ? served.hostProjectId : readHostProjectId();
  if (projectId && hostProjectId) return projectId === hostProjectId;
  return projectSlug === hostProject || projectId === hostProject;
}
