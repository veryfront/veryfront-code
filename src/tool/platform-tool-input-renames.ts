import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { privateTextSlice, privateTextStartsWith } from "#veryfront/security/private-text.ts";
import { currentPlatformToolName } from "./platform-tool-renames.ts";

const PLATFORM_TOOL_PREFIX = "veryfront__";
const hasOwn = Object.hasOwn;

/** Platform tool inputs that changed name, as `[current tool, previous input, current input]`. */
export const RENAMED_PLATFORM_TOOL_INPUTS: ReadonlyArray<readonly [string, string, string]> = [
  ["get_file", "path", "file_path"],
  ["update_file", "path", "file_path"],
  ["delete_file", "path", "file_path"],
  ["move_file", "source_path", "file_path"],
  ["delete_upload", "file_path", "upload_reference"],
  ["move_upload", "source_path", "upload_reference"],
  ["restore_upload", "upload_id", "upload_reference"],
  ["create_upload_folder", "path", "folder_path"],
  ["delete_upload_folder", "path", "folder_path"],
  ["list_upload_grants", "path", "upload_path"],
  ["get_release", "release_id", "release_reference"],
  ["delete_release", "release_id", "release_reference"],
  ["create_agent", "system", "system_prompt"],
  ["update_agent", "system", "system_prompt"],
  ["list_runs", "project_id", "project_reference"],
  ["list_webhook_runs", "webhook_definition_id", "webhook_id"],
  ["list_run_events", "search", "query"],
  ["list_exact_run_events", "search", "query"],
  ["get_run_events_summary", "search", "query"],
  ["list_branches", "search", "query"],
  ["list_projects", "search", "query"],
  ["list_project_templates", "search", "query"],
  ["list_uploads", "search", "query"],
  ["list_accessible_agents", "search", "query"],
  ["list_agent_templates", "search", "query"],
  ["list_shared_account_agents", "q", "query"],
  ["list_account_agent_audience_candidates", "q", "query"],
  ["list_project_member_candidates", "q", "query"],
  ["list_conversations", "search", "query"],
  ["list_connections", "search", "query"],
  ["list_project_connections", "search", "query"],
  ["list_project_integrations", "search", "query"],
  ["list_integrations", "search", "query"],
  ["list_logs", "search", "query"],
  ["get_file_draft", "branch_reference", "branch"],
  ["list_file_drafts", "branch_reference", "branch"],
  ["upsert_file_draft", "branch_reference", "branch"],
  ["delete_file_draft", "branch_reference", "branch"],
  ["commit_files", "branch_reference", "branch"],
  ["create_release", "branch_reference", "branch"],
  ["get_file_draft", "path", "file_path"],
  ["upsert_file_draft", "path", "file_path"],
  ["delete_file_draft", "path", "file_path"],
  ["create_file", "branch_id", "branch"],
  ["update_file", "branch_id", "branch"],
  ["delete_file", "branch_id", "branch"],
  ["move_file", "branch_id", "branch"],
  ["create_retrieval_document", "id", "retrieval_document_id"],
  ["test_channel", "text", "message"],
  ["list_conversation_messages", "branch", "message_branch"],
  ["list_file_chunks", "embedding_dimension", "dimension"],
  ["get_file_chunk", "embedding_dimension", "dimension"],
  ["get_file", "branch_id", "branch"],
  ["list_files", "branch_id", "branch"],
];

type InputRename = { previous: string; current: string; next?: InputRename };

// Dispatch reads this table, so it uses captured collections that project code cannot replace.
const renamesByTool = createPrivateMap<string, InputRename>();
for (let index = 0; index < RENAMED_PLATFORM_TOOL_INPUTS.length; index++) {
  const [tool, previous, current] = RENAMED_PLATFORM_TOOL_INPUTS[index]!;
  const next = renamesByTool.get(tool);
  renamesByTool.set(tool, { previous, current, ...(next ? { next } : {}) });
}

function renamesOf(toolName: string): InputRename | undefined {
  const current = currentPlatformToolName(toolName);
  return renamesByTool.get(
    privateTextStartsWith(current, PLATFORM_TOOL_PREFIX)
      ? privateTextSlice(current, PLATFORM_TOOL_PREFIX.length)
      : current,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** True when the listed input schema takes only the previous name, as an older platform does. */
function listsOnlyPrevious(parameters: unknown, rename: InputRename): boolean {
  const properties = isRecord(parameters) && hasOwn(parameters, "properties")
    ? parameters.properties
    : undefined;
  return isRecord(properties) && hasOwn(properties, rename.previous) &&
    !hasOwn(properties, rename.current);
}

/**
 * Send a platform call's inputs under the names the platform lists. Previous names
 * become current ones, so project code written against them keeps working. Current
 * names become previous ones on an older platform that lists only those. A call that
 * sends both names is left as it is: the platform decides whether they agree.
 */
export function listedPlatformToolInput(
  toolName: string,
  input: Record<string, unknown>,
  parameters?: unknown,
): Record<string, unknown> {
  let result = input;
  for (let rename = renamesOf(toolName); rename; rename = rename.next) {
    const older = listsOnlyPrevious(parameters, rename);
    const sent = older ? rename.current : rename.previous;
    const listed = older ? rename.previous : rename.current;
    if (!hasOwn(result, sent) || hasOwn(result, listed)) continue;
    const { [sent]: value, ...rest } = result;
    // The previous names read null as omitted.
    result = value === undefined || value === null ? rest : { ...rest, [listed]: value };
  }
  return result;
}
