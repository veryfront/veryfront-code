import { forEachPrivateArray, pushPrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { privateTextSlice, privateTextStartsWith } from "#veryfront/security/private-text.ts";

const PLATFORM_TOOL_PREFIX = "veryfront__";

/**
 * Platform tools that changed name, as `[previous, current]` bare names.
 * Inputs and outputs are the same under both names.
 */
export const RENAMED_PLATFORM_TOOL_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["read_eval_source", "get_eval_source"],
  ["read_external_file_content", "get_external_file_content"],
  ["read_project_resource_source", "get_project_resource_source"],
  ["read_prompt_source", "get_prompt_source"],
  ["read_sandbox_file", "get_sandbox_file"],
  ["read_skill_source", "get_skill_source"],
  ["read_task_source", "get_task_source"],
  ["read_tool_source", "get_tool_source"],
  ["read_workflow_source", "get_workflow_source"],
  ["write_cache_entry", "upsert_cache_entry"],
  ["write_environment_variable", "upsert_environment_variable"],
  ["write_sandbox_files", "upsert_sandbox_files"],
  ["list_project_file_drafts", "list_file_drafts"],
  ["get_project_file_draft", "get_file_draft"],
  ["update_project_file_draft", "upsert_file_draft"],
  ["delete_project_file_draft", "delete_file_draft"],
  ["publish_project_files", "commit_files"],
  ["list_project_logs", "list_logs"],
  ["list_project_alerts", "list_alerts"],
  ["query_project_metrics", "query_metrics"],
  ["list_project_traces", "list_traces"],
  ["get_project_trace", "get_trace"],
  ["list_project_trace_spans", "list_trace_spans"],
  ["get_project_dependency_history", "get_dependency_history"],
  ["resolve_project_dependencies", "resolve_dependencies"],
  ["search_files", "search_file_chunks"],
  ["get_project_collaboration", "get_project_seats"],
  ["run_webhook", "test_webhook"],
  ["check_channel", "test_channel"],
  ["list_knowledge_catalog", "list_knowledge_files"],
  ["list_invitations", "list_owned_project_invitations"],
  ["update_upload_grant", "upsert_upload_grant"],
  ["get_account_agent_audience_people", "list_account_agent_audience_people"],
  ["get_conversation_analytics", "get_account_conversation_analytics"],
  ["list_connected_agents", "list_agent_runtimes"],
  ["list_eval_run_projections", "list_eval_run_summaries"],
  ["list_project_webhook_runs", "list_webhook_runs"],
  ["finalize", "finalize_run"],
  ["heartbeat_sandbox", "create_sandbox_heartbeat"],
  ["list_agent_tool_references", "list_assignable_tools"],
  ["run_eval", "create_eval_run"],
  ["create_credit_checkout", "create_credit_checkout_session"],
  ["get_connection_status", "check_connection_status"],
  ["create_connect_session", "create_connection_session"],
  ["list_trash", "list_trash_items"],
  ["restore_from_trash", "restore_trash_item"],
  ["get_sandbox_readiness", "check_sandbox_readiness"],
  ["get_sandbox_health", "check_sandbox_health"],
  ["get_sandbox_environment", "list_sandbox_environment_variables"],
  ["upsert_child_agent_run", "upsert_child_run"],
  ["list_conversation_child_agent_run_summaries", "list_conversation_child_run_summaries"],
  [
    "list_all_conversation_child_agent_run_summaries",
    "list_all_conversation_child_run_summaries",
  ],
  ["list_schedule_agent_run_summaries", "list_schedule_run_summaries"],
  ["search_project_definitions", "list_project_definitions"],
  ["update_sandbox_lifetime", "update_sandbox"],
  ["list_eval_runs", "list_eval_platform_runs"],
  ["set_account_member_status", "update_account_member_status"],
  ["create_project_invitation", "upsert_project_member"],
  ["delete_account_invitation_access", "revoke_account_invitation_access"],
];

// Selection, policy and dispatch read these translations, so they use captured
// collections and string methods that project code cannot replace.
const currentByPrevious = createPrivateMap<string, string>();
const previousByCurrent = createPrivateMap<string, string>();
for (let index = 0; index < RENAMED_PLATFORM_TOOL_NAMES.length; index++) {
  const pair = RENAMED_PLATFORM_TOOL_NAMES[index]!;
  currentByPrevious.set(pair[0], pair[1]);
  previousByCurrent.set(pair[1], pair[0]);
}

function isReservedName(name: string): boolean {
  return typeof name === "string" && privateTextStartsWith(name, PLATFORM_TOOL_PREFIX);
}

function bareNameOf(name: string): string {
  return isReservedName(name) ? privateTextSlice(name, PLATFORM_TOOL_PREFIX.length) : name;
}

function translate(name: string, names: Map<string, string>): string | undefined {
  if (typeof name !== "string") return undefined;
  if (!privateTextStartsWith(name, PLATFORM_TOOL_PREFIX)) return names.get(name);
  const translated = names.get(privateTextSlice(name, PLATFORM_TOOL_PREFIX.length));
  return translated === undefined ? undefined : `${PLATFORM_TOOL_PREFIX}${translated}`;
}

/**
 * Return the current name of a renamed platform tool in the spelling it was
 * given in (bare or `veryfront__`), or the name unchanged for any other tool.
 */
export function currentPlatformToolName(name: string): string {
  return translate(name, currentByPrevious) ?? name;
}

/**
 * Return the other name of a renamed platform tool pair in the same spelling,
 * or `undefined` when the name belongs to no pair.
 */
export function renamedPlatformToolNameCounterpart(name: string): string | undefined {
  return translate(name, currentByPrevious) ?? translate(name, previousByCurrent);
}

/** Whether two names can mean one platform tool: with or without the prefix, before or after a rename. */
export function isSamePlatformToolName(left: string, right: string): boolean {
  return left === right ||
    currentPlatformToolName(bareNameOf(left)) === currentPlatformToolName(bareNameOf(right));
}

/**
 * Add the other name of each renamed platform tool pair, so a list that names
 * either name of a pair covers that one tool under both. Other names are kept
 * as they are and nothing else is added.
 */
export function withRenamedPlatformToolNames(names: readonly string[]): string[] {
  const expanded = createPrivateSet<string>();
  const result: string[] = [];
  const add = (name: string): void => {
    if (expanded.has(name)) return;
    expanded.add(name);
    pushPrivateArray(result, name);
  };
  forEachPrivateArray(names, (name) => {
    add(name);
    const counterpart = renamedPlatformToolNameCounterpart(name);
    if (counterpart !== undefined) add(counterpart);
  });
  return result;
}

/**
 * Resolve a stored tool name against the names that exist: the name itself
 * when it exists, else the other name of its renamed pair when that exists,
 * else the name unchanged. Only a name in the reserved `veryfront__` namespace
 * is resolved to its other name, because only that namespace is known to hold
 * platform tools: a bare name may belong to a project tool or to another
 * server, so it is matched exactly.
 */
export function resolveRenamedPlatformToolName(
  name: string,
  exists: (name: string) => boolean,
): string {
  if (exists(name) || !isReservedName(name)) return name;
  const counterpart = renamedPlatformToolNameCounterpart(name);
  return counterpart !== undefined && exists(counterpart) ? counterpart : name;
}

/**
 * Both reserved `veryfront__` names of the renamed platform tool that a name
 * belongs to, in either spelling, or an empty list for any other name. A
 * denial of either name of a pair denies the platform tool under both.
 */
export function reservedRenamedPlatformToolNames(name: string): string[] {
  const counterpart = renamedPlatformToolNameCounterpart(name);
  if (counterpart === undefined) return [];
  return [
    `${PLATFORM_TOOL_PREFIX}${bareNameOf(name)}`,
    `${PLATFORM_TOOL_PREFIX}${bareNameOf(counterpart)}`,
  ];
}

/**
 * Every spelling of the renamed platform tool that a name belongs to: both
 * names of the pair, bare and in the reserved `veryfront__` namespace. An
 * empty list for any other name.
 */
export function renamedPlatformToolSpellings(name: string): string[] {
  const counterpart = renamedPlatformToolNameCounterpart(name);
  if (counterpart === undefined) return [];
  const bareName = bareNameOf(name);
  const bareCounterpart = bareNameOf(counterpart);
  return [
    bareName,
    `${PLATFORM_TOOL_PREFIX}${bareName}`,
    bareCounterpart,
    `${PLATFORM_TOOL_PREFIX}${bareCounterpart}`,
  ];
}

/**
 * Resolve a selector for a renamed platform tool to the one name a host
 * compares it under. A selector whose own name a local tool carries keeps that
 * name. Otherwise it becomes the other name of its pair when a trusted local
 * binding carries that name, and the current name of the pair when none does.
 * Only a name in the reserved `veryfront__` namespace is resolved.
 */
export function resolveRenamedPlatformSelector(
  name: string,
  carriesName: (name: string) => boolean,
  hasTrustedBinding: (name: string) => boolean,
): string {
  if (!isReservedName(name) || carriesName(name)) return name;
  const counterpart = renamedPlatformToolNameCounterpart(name);
  if (counterpart === undefined) return name;
  return hasTrustedBinding(counterpart) ? counterpart : currentPlatformToolName(name);
}

/**
 * Whether a configuration switches a renamed platform tool off: an entry of
 * `false` under either name of the pair, in the bare or the `veryfront__`
 * spelling. Always `false` for a name outside the renamed pairs.
 */
export function isRenamedPlatformToolSwitchedOff(
  name: string,
  isSwitchedOff: (name: string) => boolean,
): boolean {
  const counterpart = renamedPlatformToolNameCounterpart(name);
  if (counterpart === undefined) return false;
  const bareName = bareNameOf(name);
  const bareCounterpart = bareNameOf(counterpart);
  return isSwitchedOff(bareName) || isSwitchedOff(`${PLATFORM_TOOL_PREFIX}${bareName}`) ||
    isSwitchedOff(bareCounterpart) || isSwitchedOff(`${PLATFORM_TOOL_PREFIX}${bareCounterpart}`);
}

/**
 * The name trusted platform catalogs list a renamed platform tool under: the
 * given name when it is listed, else the other name of its pair when that is
 * listed, else the given name. Only a name in the reserved `veryfront__`
 * namespace is resolved, and `isListed` must consult trusted catalogs only.
 */
export async function resolveListedPlatformToolName(
  name: string,
  isListed: (name: string) => Promise<boolean>,
): Promise<string> {
  const counterpart = isReservedName(name) ? renamedPlatformToolNameCounterpart(name) : undefined;
  if (counterpart === undefined || await isListed(name)) return name;
  return (await isListed(counterpart)) ? counterpart : name;
}

/**
 * Resolve the tool a call reaches on a trusted platform catalog: a call under
 * the previous name of a renamed tool reaches the listed current name when the
 * catalog does not list the called name. Any other call keeps its name, so the
 * caller's own checks decide it.
 */
export async function resolveCalledPlatformToolName(
  toolName: string,
  trustedPlatform: boolean,
  listTools: () => Promise<readonly { name: string }[]>,
): Promise<string> {
  const currentName = currentPlatformToolName(toolName);
  if (currentName === toolName || !trustedPlatform) return toolName;
  const listed = createPrivateSet<string>();
  forEachPrivateArray(await listTools(), (definition) => listed.add(definition.name));
  return !listed.has(toolName) && listed.has(currentName) ? currentName : toolName;
}
