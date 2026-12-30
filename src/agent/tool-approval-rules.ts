/**
 * Agent-wide tool approval rules: static guardrails on every tool call an agent makes, its own tools, host and
 * project tools, MCP and other remote tools alike. A rule matches calls by tool name or pattern, or by the tool's
 * `destructiveHint` annotation, and requires approval under its policy. Rules only tighten: every matching rule and
 * the tool's own policy combine so each strictness wins (the shorter step-up and wait, only the approvers all of
 * them name, an escalation only to people all of them let decide by then), and the call asks once. Rules are plain data, so a host that only has the agent's description can
 * apply them.
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import {
  type ApproverTarget,
  assertToolApprovalNamesApprovers,
  combineToolApprovalPolicies,
  snapshotToolApprovalPolicy,
  type ToolApprovalEscalation,
  type ToolApprovalPolicy,
} from "#veryfront/tool/approval.ts";

/** One agent-wide rule: which calls it matches, and the approval they need. */
export interface AgentToolApprovalRule {
  /**
   * Tool names the rule matches. `*` matches any run of characters: `"transfer_*"`, `"github__*"`. Omit to match
   * every tool the other matchers allow.
   */
  tools?: readonly string[];
  /**
   * Match only tools that may change things: every tool except one annotated `readOnlyHint: true` or
   * `destructiveHint: false`. As in MCP, a tool without annotations counts as destructive.
   */
  destructive?: true;
  /**
   * Who may approve a matching call: `[role("admin")]`. Required: there is no default approver, so a rule that
   * names nobody fails when the agent is defined. Admins approve only when named, as `role("admin")`.
   */
  approvers?: readonly ApproverTarget[];
  /** Require a checker who signed in within this many seconds. */
  stepUpSeconds?: number;
  /** How many different approvers must approve a matching call; needs `approvers`. */
  quorum?: number;
  /** How long a matching call waits for a decision. */
  expiresInSeconds?: number;
  /**
   * Who else is asked when nobody decided a matching call in time; needs `approvers`. Checked as a tool's
   * `approval.escalation` is. Combined with other rules and the tool's own escalation, it adds only people every one
   * of them lets decide by then, at the latest of their times.
   */
  escalation?: ToolApprovalEscalation;
}

/** The most rules one agent may declare. */
export const objectHasOwn = Object.hasOwn;
const MAX_AGENT_TOOL_APPROVAL_RULES = 50;
/** The most tool names or patterns one rule may list. */
const MAX_RULE_TOOLS = 100;
/** A tool name or pattern: letters, digits, `_`, `-`, `.`, `:` and `*`. */
const TOOL_PATTERN = /^[A-Za-z0-9_.:*-]{1,128}$/;

const objectFreeze = Object.freeze;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const apply = Reflect.apply;
const regExpTest = RegExp.prototype.test;
const stringSplit = String.prototype.split;
const stringStartsWith = String.prototype.startsWith;
const stringEndsWith = String.prototype.endsWith;
const stringIndexOf = String.prototype.indexOf;
const arrayIncludes = Array.prototype.includes;

/** A rule after validation: its matchers and its policy, frozen. */
export interface SnapshotAgentToolApprovalRule {
  readonly tools?: readonly string[];
  readonly serverResolvedAliases?: readonly string[];
  readonly destructive?: true;
  readonly policy: ToolApprovalPolicy;
}

function invalid(agentId: string, detail: string): never {
  throw INVALID_ARGUMENT.create({ detail: `Agent "${agentId}" toolApproval ${detail}` });
}

/** Validate an agent's rules when it is defined, so a typo cannot silently drop a guardrail. */
export function snapshotAgentToolApprovalRules(
  value: unknown,
  agentId: string,
  allowServerResolvedAliases = false,
): readonly SnapshotAgentToolApprovalRule[] | undefined {
  if (value === undefined) return undefined;
  if (!isArray(value)) invalid(agentId, "must be an array of rules");
  if (value.length === 0) invalid(agentId, "must have at least one rule");
  if (value.length > MAX_AGENT_TOOL_APPROVAL_RULES) {
    invalid(agentId, `may have at most ${MAX_AGENT_TOOL_APPROVAL_RULES} rules`);
  }
  const rules: SnapshotAgentToolApprovalRule[] = [];
  for (let index = 0; index < value.length; index++) {
    rules[rules.length] = snapshotRule(value[index], agentId, index, allowServerResolvedAliases);
  }
  return objectFreeze(rules);
}

const RULE_POLICY_KEYS: readonly string[] = [
  "approvers",
  "stepUpSeconds",
  "expiresInSeconds",
  "quorum",
  "escalation",
];

/** The rule's approval settings, every key other than its matchers; an unknown key is refused. */
function readRulePolicy(
  record: Record<string, unknown>,
  agentId: string,
  at: string,
): Record<string, unknown> {
  const keys = objectKeys(record);
  const policy: Record<string, unknown> = {};
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex]!;
    if (key === "tools" || key === "destructive" || key === "serverResolvedAliases") continue;
    if (!apply(arrayIncludes, RULE_POLICY_KEYS, [key])) {
      invalid(agentId, `${at} has unknown key "${key}"`);
    }
    policy[key] = record[key];
  }
  return policy;
}

/** The rule's tool names or patterns, frozen; undefined when it lists none. */
function readRuleTools(raw: unknown, agentId: string, at: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!isArray(raw) || raw.length === 0 || raw.length > MAX_RULE_TOOLS) {
    invalid(agentId, `${at}.tools must list 1 to ${MAX_RULE_TOOLS} tool names or patterns`);
  }
  const tools: string[] = [];
  for (let toolIndex = 0; toolIndex < raw.length; toolIndex++) {
    const name = raw[toolIndex];
    if (typeof name !== "string" || !apply(regExpTest, TOOL_PATTERN, [name])) {
      invalid(agentId, `${at}.tools[${toolIndex}] must be a tool name or a pattern with *`);
    }
    tools[tools.length] = name;
  }
  return objectFreeze(tools);
}

/** Validate the bounded private binding without consuming an authored pattern. */
function readResolvedAliases(
  raw: unknown,
  tools: readonly string[] | undefined,
  agentId: string,
  at: string,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!isArray(raw) || raw.length === 0 || raw.length > 2 || tools === undefined) {
    invalid(agentId, `${at}.serverResolvedAliases must list 1 to 2 bound Persona creation names`);
  }
  const aliases: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const name = raw[index];
    if (
      typeof name !== "string" ||
      !apply(regExpTest, /^(?:persona__){0,2}(?:add|create)[_-]list[_-]item$/, [name])
    ) {
      invalid(agentId, `${at}.serverResolvedAliases contains an unsupported alias`);
    }
    if (!hasAuthoredCreationMatcher(tools)) {
      invalid(agentId, `${at}.serverResolvedAliases has no authored creation matcher`);
    }
    aliases[aliases.length] = name;
  }
  return objectFreeze(aliases);
}

function hasAuthoredCreationMatcher(tools: readonly string[]): boolean {
  const spellings = ["add_list_item", "create_list_item", "add-list-item", "create-list-item"];
  for (let spellingIndex = 0; spellingIndex < spellings.length; spellingIndex++) {
    const spelling = spellings[spellingIndex]!;
    for (let patternIndex = 0; patternIndex < tools.length; patternIndex++) {
      const pattern = tools[patternIndex]!;
      if (
        toolNameMatches(pattern, spelling) || toolNameMatches(pattern, `persona__${spelling}`) ||
        toolNameMatches(pattern, `persona__persona__${spelling}`)
      ) return true;
    }
  }
  return false;
}

function matchesResolvedAlias(
  aliases: readonly string[] | undefined,
  target: AgentToolApprovalTarget,
): boolean {
  if (aliases === undefined) return false;
  if (apply(arrayIncludes, aliases, [target.name])) return true;
  if (target.otherNames === undefined) return false;
  for (let index = 0; index < target.otherNames.length; index++) {
    if (apply(arrayIncludes, aliases, [target.otherNames[index]!])) return true;
  }
  return false;
}

function snapshotRule(
  value: unknown,
  agentId: string,
  index: number,
  allowServerResolvedAliases: boolean,
): SnapshotAgentToolApprovalRule {
  const at = `[${index}]`;
  if (value === null || typeof value !== "object" || isArray(value)) {
    invalid(agentId, `${at} must be an object`);
  }
  const record = value as Record<string, unknown>;
  if (record.serverResolvedAliases !== undefined && !allowServerResolvedAliases) {
    invalid(agentId, `${at}.serverResolvedAliases is private hosted metadata`);
  }
  const policy = readRulePolicy(record, agentId, at);
  const tools = readRuleTools(record.tools, agentId, at);
  const serverResolvedAliases = readResolvedAliases(
    record.serverResolvedAliases,
    tools,
    agentId,
    at,
  );
  if (record.destructive !== undefined && record.destructive !== true) {
    invalid(agentId, `${at}.destructive must be true when set`);
  }
  if (tools === undefined && record.destructive !== true) {
    invalid(agentId, `${at} must match by tools or destructive`);
  }
  // Checked as a tool's static policy is, so the errors name the rule.
  const snapshot = snapshotToolApprovalPolicy(policy, `${agentId} toolApproval${at}`)!;
  assertToolApprovalNamesApprovers(snapshot, `Agent "${agentId}" toolApproval${at}`);
  return objectFreeze({
    ...(tools === undefined ? {} : { tools }),
    ...(serverResolvedAliases === undefined ? {} : { serverResolvedAliases }),
    ...(record.destructive === true ? { destructive: true as const } : {}),
    policy: snapshot,
  });
}

/** Whether `name` matches `pattern`, where `*` matches any run of characters. */
export function toolNameMatches(pattern: string, name: string): boolean {
  const parts = apply(stringSplit, pattern, ["*"]) as string[];
  if (parts.length === 1) return pattern === name;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (!apply(stringStartsWith, name, [first])) return false;
  if (name.length < first.length + last.length) return false;
  if (!apply(stringEndsWith, name, [last])) return false;
  let position = first.length;
  const end = name.length - last.length;
  for (let index = 1; index < parts.length - 1; index++) {
    const part = parts[index]!;
    if (part.length === 0) continue;
    const found = apply(stringIndexOf, name, [part, position]) as number;
    if (found === -1 || found + part.length > end) return false;
    position = found + part.length;
  }
  return true;
}

/** What the rules can read about a tool. */
export interface AgentToolApprovalTarget {
  name: string;
  /** Other names of the same tool. A rule that lists any of them covers it. */
  otherNames?: readonly string[];
  /** The tool's MCP annotations, when it has any. */
  annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown };
}

/** Whether a tool may change things, as MCP reads its annotations: destructive unless marked otherwise. */
export function toolMayBeDestructive(
  annotations: AgentToolApprovalTarget["annotations"],
): boolean {
  if (annotations === undefined || annotations === null) return true;
  return !(objectHasOwn(annotations, "readOnlyHint") && annotations.readOnlyHint === true) &&
    !(objectHasOwn(annotations, "destructiveHint") && annotations.destructiveHint === false);
}

/** Whether a rule covers the call: its tool names, when it lists any, and its destructive matcher. */
function ruleMatches(
  rule: SnapshotAgentToolApprovalRule,
  target: AgentToolApprovalTarget,
): boolean {
  if (rule.destructive === true && !toolMayBeDestructive(target.annotations)) return false;
  if (rule.tools === undefined) return true;
  if (matchesResolvedAlias(rule.serverResolvedAliases, target)) return true;
  for (let toolIndex = 0; toolIndex < rule.tools.length; toolIndex++) {
    const pattern = rule.tools[toolIndex]!;
    if (toolNameMatches(pattern, target.name)) return true;
    if (target.otherNames === undefined) continue;
    for (let nameIndex = 0; nameIndex < target.otherNames.length; nameIndex++) {
      if (toolNameMatches(pattern, target.otherNames[nameIndex]!)) return true;
    }
  }
  return false;
}

/**
 * The policy a call needs under the agent's rules: every matching rule, combined so each strictness wins; undefined
 * when no rule matches.
 */
export function agentToolApprovalPolicy(
  rules: readonly SnapshotAgentToolApprovalRule[] | undefined,
  target: AgentToolApprovalTarget,
): ToolApprovalPolicy | undefined {
  if (rules === undefined) return undefined;
  let combined: ToolApprovalPolicy | undefined;
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!;
    if (!ruleMatches(rule, target)) continue;
    combined = combined === undefined
      ? rule.policy
      : combineToolApprovalPolicies(combined, rule.policy);
  }
  return combined;
}

/** Whether any rule needs to know if a tool is destructive. */
export function agentToolApprovalReadsDestructive(
  rules: readonly SnapshotAgentToolApprovalRule[] | undefined,
): boolean {
  if (rules === undefined) return false;
  for (let index = 0; index < rules.length; index++) {
    if (rules[index]!.destructive === true) return true;
  }
  return false;
}

/** One rule as plain, mutable JSON. */
export interface DescribedAgentToolApprovalRule {
  tools?: string[];
  serverResolvedAliases?: string[];
  destructive?: true;
  approvers?: ApproverTarget[];
  stepUpSeconds?: number;
  quorum?: number;
  expiresInSeconds?: number;
  escalation?: { afterSeconds: number; approvers: ApproverTarget[] };
}

/** The rules as plain data for the agent's description, so a host that runs the loop applies the same rules. */
export function describeAgentToolApprovalRules(
  value: unknown,
  agentId: string,
  allowServerResolvedAliases = false,
): DescribedAgentToolApprovalRule[] {
  const rules = snapshotAgentToolApprovalRules(value, agentId, allowServerResolvedAliases) ?? [];
  const described: DescribedAgentToolApprovalRule[] = [];
  for (let index = 0; index < rules.length; index++) {
    described[described.length] = describeRule(rules[index]!);
  }
  return described;
}

function describeRule(rule: SnapshotAgentToolApprovalRule): DescribedAgentToolApprovalRule {
  const policy = rule.policy;
  return {
    ...(rule.tools === undefined ? {} : { tools: [...rule.tools] }),
    ...(rule.serverResolvedAliases === undefined
      ? {}
      : { serverResolvedAliases: [...rule.serverResolvedAliases] }),
    ...(rule.destructive === true ? { destructive: true as const } : {}),
    ...(policy.approvers === undefined
      ? {}
      : { approvers: [...policy.approvers].map((target) => ({ ...target })) }),
    ...(policy.stepUpSeconds === undefined ? {} : { stepUpSeconds: policy.stepUpSeconds }),
    ...(policy.quorum === undefined ? {} : { quorum: policy.quorum }),
    ...(policy.expiresInSeconds === undefined ? {} : { expiresInSeconds: policy.expiresInSeconds }),
    ...(policy.escalation === undefined ? {} : {
      escalation: {
        afterSeconds: policy.escalation.afterSeconds,
        approvers: [...policy.escalation.approvers].map((target) => ({ ...target })),
      },
    }),
  };
}
