/**
 * Operator-owned host execution posture.
 *
 * A shared multi-project runtime denies tenant code execution by default, and
 * routes the request to a dedicated isolated project runtime instead. Some
 * deployments intend the shared runtime to *be* the executor. Those operators
 * grant the capability explicitly through this override at the host-owned
 * entrypoint, where it is logged at startup.
 *
 * The override does not weaken any other boundary. Worker permissions, outbound
 * egress policy, and credential binding are unaffected; it only supplies the
 * `allowHostProjectCodeExecution` capability that every execution surface
 * already consults.
 *
 * Read this once at startup rather than per request. `getHostEnv` already
 * bypasses the project env overlay, so a project variable of the same name
 * cannot grant execution; reading once keeps the deployment's posture fixed
 * for the process lifetime and visible in one place.
 */

import { getHostEnv, getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";

export const HOST_PROJECT_EXECUTION_OVERRIDE_ENV = "VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION";

/**
 * Read the operator override. Absent and unrecognized values fail closed, which
 * matches `isInternalEgressOverrideEnabled` for
 * `VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS`.
 */
export function isHostProjectExecutionOverrideEnabled(
  value: string | undefined = getHostEnv(HOST_PROJECT_EXECUTION_OVERRIDE_ENV),
): boolean {
  if (value === undefined) return false;
  switch (value.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

export const HOST_DEDICATED_PROJECT_ENV = "VERYFRONT_HOST_DEDICATED_PROJECT_ID";

const DEDICATED_PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dedicatedProjectIdExec = RegExp.prototype.exec;

/**
 * Read the project an operator pinned this runtime to.
 *
 * A pinned runtime uses the multi-project filesystem, so it can load any
 * pinned release (including another project's published agent), but it serves
 * one tenant: the API dispatches only that project's runs to it. Like the
 * execution override, it is host environment only and read once at startup.
 * Values copied from a project env file are ignored. Absent and malformed values fail closed.
 */
export function readHostDedicatedProjectId(
  value: string | undefined = getHostEnvExcludingEnvFile(HOST_DEDICATED_PROJECT_ENV),
): string | undefined {
  if (value === undefined) return undefined;
  const id = value.trim().toLowerCase();
  return Reflect.apply(dedicatedProjectIdExec, DEDICATED_PROJECT_ID, [id]) === null
    ? undefined
    : id;
}

export const HOST_SHARED_ACCOUNT_AGENTS_ENV = "VERYFRONT_HOST_SHARED_ACCOUNT_AGENTS";

/**
 * Read the operator opt-in for serving account agent publications from a
 * shared, unpinned runtime.
 *
 * Off by default. Like the tenant pin, it is host environment only, read once
 * at startup, and values copied from a project env file are ignored. Absent and
 * unrecognized values fail closed.
 */
export function isHostSharedAccountAgentsEnabled(
  value: string | undefined = getHostEnvExcludingEnvFile(HOST_SHARED_ACCOUNT_AGENTS_ENV),
): boolean {
  if (value === undefined) return false;
  switch (value.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}
