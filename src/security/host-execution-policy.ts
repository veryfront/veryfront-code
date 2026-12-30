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

import { CONFIG_INVALID } from "#veryfront/errors";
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
  switch (normalizeHostSetting(value)) {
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
// Captured when this module loads, before bootstrap or project code can
// replace them, because these settings are read after bootstrap.
const hostApply = Reflect.apply;
const hostTrim = String.prototype.trim;
const hostToLowerCase = String.prototype.toLowerCase;
const hostSplit = String.prototype.split;
const hostFreeze = Object.freeze;

function normalizeHostSetting(value: string): string {
  return hostApply(hostToLowerCase, hostApply(hostTrim, value, []), []) as string;
}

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
  return value === undefined ? undefined : canonicalId(value);
}

/**
 * Whether the host environment sets a tenant pin at all, valid or not. A
 * malformed pin still marks the runtime as meant for one tenant, so it must
 * never fall back to the shared opt-in.
 */
export function isHostDedicatedProjectConfigured(
  value: string | undefined = getHostEnvExcludingEnvFile(HOST_DEDICATED_PROJECT_ENV),
): boolean {
  return value !== undefined;
}

/**
 * Whether this process serves projects for others. The project execution setting
 * does not matter here. `veryfront start` also uses proxy mode, on the
 * developer's own computer, and does not count.
 */
export function isHostedServer(): boolean {
  // A process that the platform starts for one project's work has its own marker,
  // because it never runs in proxy mode.
  if (
    isHostDedicatedProjectConfigured() ||
    getHostEnvExcludingEnvFile("VERYFRONT_EXECUTOR_ALLOCATION_ID") !== undefined
  ) return true;
  const proxyMode = normalizeHostSetting(getHostEnv("PROXY_MODE") ?? "");
  if (proxyMode === "" || proxyMode === "0" || proxyMode === "false") return false;
  return getHostEnvExcludingEnvFile("VERYFRONT_CLI_LOCAL_PROXY_MODE") !== "1";
}

export const HOST_ASSIGNED_PROJECTS_ONLY_ENV = "VERYFRONT_HOST_ASSIGNED_PROJECTS_ONLY";
/** Comma-separated environments the operator linked to this server. */
export const HOST_LINKED_ENVIRONMENTS_ENV = "ENVIRONMENT_IDS";

/** The projects an operator assigned to this server, fixed when it starts. */
export interface HostProjectAssignment {
  /** The project the server is pinned to. All its environments are assigned. */
  readonly projectId: string;
  /** Linked environments. They may belong to other projects than the pinned one. */
  readonly environmentIds: readonly string[];
  /** Entries of the environment list that are not ids. None of them is assigned. */
  readonly ignoredEnvironments: number;
}

function canonicalId(value: string): string | undefined {
  const id = normalizeHostSetting(value);
  return hostApply(dedicatedProjectIdExec, DEDICATED_PROJECT_ID, [id]) === null ? undefined : id;
}

/**
 * Read which projects this server may serve, or `undefined` when the operator
 * did not limit them. Host environment only, read once at startup.
 *
 * Throws when the limit is on but cannot be applied, so a server never starts
 * without a limit its operator asked for.
 */
export function readHostProjectAssignment(
  proxyMode: boolean,
  setting: string | undefined = getHostEnvExcludingEnvFile(HOST_ASSIGNED_PROJECTS_ONLY_ENV),
  projectId: string | undefined = readHostDedicatedProjectId(),
  linkedEnvironments: string | undefined = getHostEnvExcludingEnvFile(
    HOST_LINKED_ENVIRONMENTS_ENV,
  ),
): HostProjectAssignment | undefined {
  switch (setting === undefined ? "" : normalizeHostSetting(setting)) {
    case "":
    case "0":
    case "false":
    case "no":
    case "off":
      return undefined;
    case "1":
    case "true":
    case "yes":
    case "on":
      break;
    default:
      throw CONFIG_INVALID.create({
        detail: `${HOST_ASSIGNED_PROJECTS_ONLY_ENV} must be 1 or 0`,
      });
  }
  if (!proxyMode || projectId === undefined) {
    throw CONFIG_INVALID.create({
      detail: `${HOST_ASSIGNED_PROJECTS_ONLY_ENV} needs a server in proxy mode and a project ` +
        `id in ${HOST_DEDICATED_PROJECT_ENV}`,
    });
  }

  const environmentIds: string[] = [];
  let ignoredEnvironments = 0;
  const entries = hostApply(hostSplit, linkedEnvironments ?? "", [","]) as string[];
  for (let index = 0; index < entries.length; index++) {
    const id = canonicalId(entries[index]!);
    if (id !== undefined) environmentIds[environmentIds.length] = id;
    else if (normalizeHostSetting(entries[index]!) !== "") ignoredEnvironments++;
  }
  hostFreeze(environmentIds);
  const assignment = { projectId, environmentIds, ignoredEnvironments };
  hostFreeze(assignment);
  return assignment;
}

/**
 * Whether a request's project is assigned to this server: it is the pinned
 * project, or the request is for a linked environment. Both ids must come from
 * the trusted proxy, which takes the environment from the project it resolved.
 */
export function isAssignedToHost(
  assignment: HostProjectAssignment,
  projectId: string | undefined,
  environmentId: string | undefined,
): boolean {
  // Index loops and captured methods: project code may share this process.
  if (projectId === undefined) return false;
  const project = canonicalId(projectId);
  if (project === undefined) return false;
  if (project === assignment.projectId) return true;
  const environment = environmentId === undefined ? undefined : canonicalId(environmentId);
  if (environment === undefined) return false;
  for (let index = 0; index < assignment.environmentIds.length; index++) {
    if (assignment.environmentIds[index] === environment) return true;
  }
  return false;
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
  switch (normalizeHostSetting(value)) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

/** How the shared account agents opt-in applies to this runtime. */
export type HostSharedAccountAgents =
  | "off"
  | "enabled"
  | "ignored: tenant pin"
  | "ignored: not a shared runtime"
  | "ignored: no project execution";

/**
 * Decide the shared account agents opt-in once at startup. It applies only to
 * a shared multi-project runtime with no tenant pin at all (a malformed pin is
 * still a pin) that may execute project code.
 */
export function resolveHostSharedAccountAgents(
  executionGranted: boolean,
  sharedRuntime: boolean,
  requested: boolean = isHostSharedAccountAgentsEnabled(),
  pinConfigured: boolean = isHostDedicatedProjectConfigured(),
): HostSharedAccountAgents {
  if (!requested) return "off";
  if (pinConfigured) return "ignored: tenant pin";
  if (sharedRuntime !== true) return "ignored: not a shared runtime";
  return executionGranted === true ? "enabled" : "ignored: no project execution";
}
