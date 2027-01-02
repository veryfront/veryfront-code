/**
 * Whether a run belongs to the project that the server's own credential is for.
 *
 * @module agent/runtime/host-project
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";

/**
 * True when the active run may use the server's credential for `hostProject`,
 * the slug or ID in `VERYFRONT_PROJECT_SLUG`.
 *
 * A run without a project identity, as on a local server, uses it. Any other
 * run must name the same project: by slug, or by the ID in
 * `VERYFRONT_PROJECT_ID`.
 */
export function isHostProjectRun(hostProject: string): boolean {
  const identity = getTrustedProjectEnvIdentity();
  if (!identity) return true;
  const { projectId, projectSlug, environmentId } = identity;
  if (!projectId && !projectSlug && !environmentId) return true;
  if (projectSlug === hostProject || projectId === hostProject) return true;
  return !!projectId && projectId === getHostEnv("VERYFRONT_PROJECT_ID")?.trim();
}
