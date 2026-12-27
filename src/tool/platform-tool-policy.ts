import type { HostToolDefinition } from "./host-tools.ts";
import {
  isIntegrationToolAllowedBySourcePolicy,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";
import { hasTrustedHostToolProvenance } from "./host-tool-provenance.ts";
import { hasTrustedPlatformSource } from "./platform-source-provenance.ts";
import type { RemoteToolSource, Tool, ToolDefinition } from "./types.ts";

const RESERVED_PLATFORM_TOOL_PREFIX = "veryfront__";
const intrinsicReflectApply = Reflect.apply;
const intrinsicStringStartsWith = String.prototype.startsWith;

/** Whether a tool name claims the reserved `veryfront__` platform namespace, canonical or not. */
export function isReservedPlatformToolName(name: string): boolean {
  return intrinsicReflectApply(intrinsicStringStartsWith, name, [RESERVED_PLATFORM_TOOL_PREFIX]);
}

/** Platform names bypass connector restrictions only with host-owned provenance. */
export function isToolAllowedBySourcePolicy(
  name: string,
  policy: SourceIntegrationPolicyManifest,
  provenance?: Tool | ToolDefinition | RemoteToolSource | HostToolDefinition,
): boolean {
  if (isReservedPlatformToolName(name)) {
    return provenance !== undefined &&
      (hasTrustedHostToolProvenance(provenance) || hasTrustedPlatformSource(provenance));
  }
  return isIntegrationToolAllowedBySourcePolicy(name, policy);
}

/** Canonical project-file mutations require exact-run writer authority. */
export function isCanonicalFileMutationTool(name: string): boolean {
  switch (name) {
    case "create_file":
    case "update_file":
    case "move_file":
    case "delete_file":
    case "update_project_file_draft":
    case "delete_project_file_draft":
    case "publish_project_files":
    case "upsert_file_draft":
    case "delete_file_draft":
    case "commit_files":
    case "veryfront__create_file":
    case "veryfront__update_file":
    case "veryfront__move_file":
    case "veryfront__delete_file":
    case "veryfront__update_project_file_draft":
    case "veryfront__delete_project_file_draft":
    case "veryfront__publish_project_files":
    case "veryfront__upsert_file_draft":
    case "veryfront__delete_file_draft":
    case "veryfront__commit_files":
      return true;
    default:
      return false;
  }
}

/**
 * Run event log operations belong to the runtime. A tool call by these names is
 * model-authored, so it never carries the run's event writer authority.
 */
export function isRunEventWriterTool(name: string): boolean {
  switch (name) {
    case "append_run_events":
    case "create_run_event_token":
    case "create_run_heartbeat":
    case "veryfront__append_run_events":
    case "veryfront__create_run_event_token":
    case "veryfront__create_run_heartbeat":
      return true;
    default:
      return false;
  }
}
