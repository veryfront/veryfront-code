import {
  type RuntimeConfigurationReference,
  snapshotRuntimeConfigurationReference,
} from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  getProjectEnv,
  getTrustedProjectEnvIdentity,
} from "#veryfront/server/project-env/storage.ts";
import { parseDispatchUuid } from "../project-run-configuration.ts";
import { PROJECT_WORKFLOW_STORE_PREFIX } from "../workflow-run-retention.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";

const ReflectApply = Reflect.apply;
const NumberPrototypeToString = Number.prototype.toString;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;

/**
 * Build the Redis key prefix for one project's durable workflow state on one
 * runtime target.
 *
 * Hosted project runtimes share a single Redis instance, so every durable
 * workflow key must be namespaced per project and runtime target. Without this
 * isolation the approval decision claim recovery scan in one runtime can
 * enumerate and resume runs that belong to a different project, environment,
 * or preview branch. Characters outside a conservative allowlist are escaped
 * so distinct identifiers cannot produce colliding prefixes or Redis SCAN
 * glob metacharacters.
 */
function encodeWorkflowRedisScope(value: string): string {
  let encoded = "";
  for (let index = 0; index < value.length; index++) {
    const codeUnit = ReflectApply(StringPrototypeCharCodeAt, value, [index]) as number;
    const allowed = codeUnit >= 48 && codeUnit <= 57 ||
      codeUnit >= 65 && codeUnit <= 90 ||
      codeUnit >= 97 && codeUnit <= 122 ||
      codeUnit === 45 || codeUnit === 95;
    encoded += allowed
      ? value[index]
      : `.${ReflectApply(NumberPrototypeToString, codeUnit, [16]) as string}.`;
  }
  return encoded;
}

export interface ProjectWorkflowRedisTargetScope {
  canonicalRunId?: string;
  runtimeConfiguration?: RuntimeConfigurationReference;
  runtimeTargetKind?: ProjectRunExecuteRequest["runtimeTargetKind"];
  runtimeTargetEnvironmentId?: string | null;
  runtimeTargetBranchId?: string | null;
}

/**
 * Reduce a runtime target selection to its one canonical form.
 *
 * `runtimeTargetKind` is optional on the wire and an omitted kind means the
 * default branch, exactly as `resolveControlPlaneBranchBinding` treats it. The
 * identifier fields are also only meaningful for the kind that owns them. If
 * either were encoded verbatim, two wire representations of the same target
 * would derive different Redis namespaces and approval recovery started under
 * one representation could not see runs waiting under the other.
 */
function canonicalWorkflowRedisTarget(
  target: ProjectWorkflowRedisTargetScope,
): { kind: string; environmentId: string; branchId: string } {
  const kind = target.runtimeTargetKind ?? "main_branch";
  return {
    kind,
    environmentId: kind === "environment" ? target.runtimeTargetEnvironmentId ?? "" : "",
    branchId: kind === "preview_branch" ? target.runtimeTargetBranchId ?? "" : "",
  };
}

export function projectWorkflowRedisPrefix(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string {
  const canonical = canonicalWorkflowRedisTarget(target);
  const projectScope = encodeWorkflowRedisScope(projectId);
  const targetKind = encodeWorkflowRedisScope(canonical.kind);
  const environmentScope = encodeWorkflowRedisScope(canonical.environmentId);
  const branchScope = encodeWorkflowRedisScope(canonical.branchId);
  const prefix =
    `vf:workflow:project:${projectScope}:target:${targetKind}:environment:${environmentScope}:branch:${branchScope}:`;
  if (target.runtimeConfiguration === undefined) return prefix;
  const reference = snapshotRuntimeConfigurationReference(target.runtimeConfiguration);
  const run = parseDispatchUuid(target.canonicalRunId, "canonicalRunId");
  if (
    !run || reference.projectId !== projectId || canonical.kind !== "environment" ||
    reference.environmentId !== canonical.environmentId || target.runtimeTargetBranchId != null
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Captured workflow persistence scope mismatch",
    });
  }
  // Retries and resumes reuse this namespace. Neither current deployment selection nor attempt IDs belong here.
  return `${prefix}release:${encodeWorkflowRedisScope(reference.releaseId)}:deployment:${
    encodeWorkflowRedisScope(reference.deploymentId)
  }:configuration:${encodeWorkflowRedisScope(reference.configurationId)}:run:${
    encodeWorkflowRedisScope(run)
  }:`;
}

export function projectWorkflowRedisConfig(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): {
  prefix: string;
  streamKey: string;
  groupName: string;
} {
  if (!projectId) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Durable workflow persistence requires a project scope",
    });
  }

  const prefix = projectWorkflowRedisPrefix(projectId, target);
  return {
    prefix,
    streamKey: `${prefix}stream`,
    groupName: `${prefix}workers`,
  };
}

/**
 * Where retention looks for stores on the Redis that `projectWorkflowRedisUrl` selects.
 *
 * The host Redis holds every project's stores. A captured workflow's Redis is the project's own
 * credential, so its sweep stays inside that project's namespace.
 */
export function projectWorkflowRetentionPrefix(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string {
  if (target.runtimeConfiguration === undefined) return PROJECT_WORKFLOW_STORE_PREFIX;
  return `${PROJECT_WORKFLOW_STORE_PREFIX}${encodeWorkflowRedisScope(projectId)}:`;
}

/** Captured workflows may use only their installed project's persisted-state credential. */
export function projectWorkflowRedisUrl(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string | undefined {
  if (target.runtimeConfiguration === undefined) {
    return getHostEnv("REDIS_URL")?.trim() || undefined;
  }
  // Validate the complete retained namespace before reading any project credential.
  projectWorkflowRedisPrefix(projectId, target);
  const identity = getTrustedProjectEnvIdentity();
  if (
    identity?.projectId !== projectId ||
    identity.environmentId !== target.runtimeConfiguration.environmentId
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Captured workflow environment scope is unavailable",
    });
  }
  return getProjectEnv("REDIS_URL")?.trim() || undefined;
}
