/**
 * Which of an account's approval rules cover a call, for the paths that run tools (see
 * `tool/account-approval-rules.ts`).
 *
 * @module agent/runtime/account-rules-policy
 */
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { readOwnProperty } from "#veryfront/security/own-data-property.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { privateTextSlice, privateTextStartsWith } from "#veryfront/security/private-text.ts";
import {
  type AccountApprovalRule,
  readAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { combineToolApprovalPolicies, type ToolApprovalPolicy } from "#veryfront/tool/approval.ts";
import { agentToolApprovalPolicy } from "../tool-approval-rules.ts";

const objectFreeze = Object.freeze;

export type ToolHints = { readOnlyHint?: unknown; destructiveHint?: unknown };

/**
 * Platform tools a "destructive" account rule does not cover although they carry no hints: they change nothing
 * themselves. A child agent's own calls are checked under the same rules, so delegating is not covered either.
 */
const HARMLESS_PLATFORM_TOOLS = createPrivateSet([
  "load_skill",
  "veryfront__load_skill",
  "load_skill_reference",
  "veryfront__load_skill_reference",
  "search_knowledge",
  "veryfront__search_knowledge",
  "tool_search",
  "veryfront__tool_search",
  "sleep",
  "veryfront__sleep",
  "form_input",
  "veryfront__form_input",
  "invoke_agent",
  "veryfront__invoke_agent",
]);
function ownQuorum(policy: ToolApprovalPolicy): number {
  return readOwnProperty(policy, "quorum") ?? 1;
}

/** The hints of a call that changes nothing itself. */
export const HARMLESS: ToolHints = objectFreeze({ readOnlyHint: true });
/** The tools of an agent's `delegates`, which start a child agent as `invoke_agent` does. */
const DELEGATE_TOOL_PREFIX = "agent_";
const PLATFORM_TOOL_PREFIX = "veryfront__";

function otherSpelling(name: string): string {
  return privateTextStartsWith(name, PLATFORM_TOOL_PREFIX)
    ? privateTextSlice(name, PLATFORM_TOOL_PREFIX.length)
    : PLATFORM_TOOL_PREFIX + name;
}

/**
 * Every name a platform tool known by `names` goes by: it is the same tool with and without its prefix. A name that
 * `isOtherTool` claims means that tool instead.
 */
export function platformToolSpellings(
  names: readonly (string | undefined)[],
  isOtherTool: (name: string) => boolean,
): string[] {
  const spellings: string[] = [];
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (name === undefined) continue;
    if (!isOtherTool(name)) pushPrivateArray(spellings, name);
    const other = otherSpelling(name);
    if (!isOtherTool(other)) pushPrivateArray(spellings, other);
  }
  return spellings;
}

/**
 * What the account's rules together ask of a call to a tool known by any of `names`; undefined when none covers it.
 * The rules hold whatever the project calls the tool, so its real name counts beside the name it is configured as.
 */
export function accountRulesPolicy(
  rules: readonly AccountApprovalRule[] | undefined,
  names: readonly (string | undefined)[],
  annotations: ToolHints | undefined,
  trustedPlatformTool: boolean,
): ToolApprovalPolicy | undefined {
  if (rules === undefined) return undefined;
  let combined: ToolApprovalPolicy | undefined;
  const add = (policy: ToolApprovalPolicy | undefined) => {
    if (policy) combined = combineToolApprovalPolicies(combined ?? {}, policy);
  };
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (name === undefined) continue;
    if (!trustedPlatformTool) {
      add(agentToolApprovalPolicy(rules, { name, annotations }));
      continue;
    }
    // A platform tool is the same tool with and without its prefix, so a rule may use either name.
    const other = otherSpelling(name);
    const harmless = HARMLESS_PLATFORM_TOOLS.has(name) ||
      privateTextStartsWith(name, DELEGATE_TOOL_PREFIX) ||
      privateTextStartsWith(other, DELEGATE_TOOL_PREFIX);
    const hints = harmless ? HARMLESS : annotations;
    add(agentToolApprovalPolicy(rules, { name, annotations: hints }));
    add(agentToolApprovalPolicy(rules, { name: other, annotations: hints }));
  }
  return combined;
}

/**
 * What the account's rules ask of a platform operation that a running wrapper calls, unless the wrapper's own approval
 * covers it. That approval covers what the wrapper changes, so only a "destructive" rule, and only when it asked for as
 * many approvers. A rule that names the operation always holds: its approver was never shown that call.
 */
export function uncoveredByWrapperApproval(
  rules: readonly AccountApprovalRule[],
  names: readonly (string | undefined)[],
  annotations: ToolHints | undefined,
  approved: ToolApprovalPolicy | undefined,
): boolean {
  if (accountRulesPolicy(rules, names, HARMLESS, true)) return true;
  // A rule may name the operation and also be limited to destructive calls.
  const named: AccountApprovalRule[] = [];
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!;
    if (readOwnProperty(rule, "tools") !== undefined) pushPrivateArray(named, rule);
  }
  if (accountRulesPolicy(named, names, annotations, true)) return true;
  const required = accountRulesPolicy(rules, names, annotations, true);
  return required !== undefined &&
    !(approved !== undefined && ownQuorum(approved) >= ownQuorum(required));
}

/**
 * Whether the host may itself call `toolName` to finish or copy what another call did. Not when an account rule covers
 * it: the approval, if any, was given for that other call.
 */
export async function accountRulesAllowFallback(
  context: { requestToolApproval?: unknown; signal?: AbortSignal } | undefined,
  toolName: string,
): Promise<boolean> {
  const rules = await readAccountApprovalRules(context?.requestToolApproval, readSignal(context));
  return accountRulesPolicy(rules, [toolName], undefined, true) === undefined;
}
