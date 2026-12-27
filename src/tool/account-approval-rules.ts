/**
 * Account approval rules: calls a run's account wants a person to approve even when the tool's code asks nobody. The
 * run's approval gate knows how to read them, so exactly the runs that can ask for approval apply them. A rule never
 * names who approves: only the tool's code does.
 */
import { AGENT_ERROR, PERMISSION_DENIED } from "#veryfront/errors";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import {
  createPrivateDeferred,
  observePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  createToolApprovalRefusal,
  type ToolApprovalGate,
  type ToolApprovalPolicy,
  type ToolApprovalRefusal,
} from "./approval.ts";

/** One rule in force for a run. It has the shape of an agent's own rule; its policy holds only a quorum, if it has one. */
export interface AccountApprovalRule {
  readonly tools?: readonly string[];
  readonly destructive?: true;
  readonly policy: ToolApprovalPolicy;
}

/** @internal Reads the rules in force for one run. */
export type ReadAccountApprovalRules = () => Promise<readonly AccountApprovalRule[]>;

/** The most rules one account may have. */
const MAX_ACCOUNT_RULES = 100;
/** How long rules are used before they are read again: a long run follows a changed rule within this time. */
const RULES_FRESH_MS = 30_000;

const objectFreeze = Object.freeze;
const objectCreate = Object.create;
const objectAssign = Object.assign;
const objectHasOwn = Object.hasOwn;
const isArray = Array.isArray;
const isInteger = Number.isInteger;
const dateNow = Date.now;

/** The most different approvers a rule may require. */
const MAX_RULE_QUORUM = 10;

/** Keyed by a run's approval gate, or by the host-owned input that starts a child agent for that run. */
const readers = createPrivateWeakStore<object, ReadAccountApprovalRules>();
type AccountRulesCarrier = Parameters<typeof readers.get>[0];

/** @internal Record how the run behind `gate` reads its account's rules. */
export function bindAccountApprovalRules(
  gate: ToolApprovalGate,
  read: ReadAccountApprovalRules,
): void {
  readers.set(gate, read);
}

/** Gates whose approvals the platform keeps, so it can confirm the start of a call they approved. */
const platformGates = createPrivateWeakStore<object, true>();

/** @internal Record that the platform keeps the approvals of `gate`. */
export function markPlatformApprovalGate(gate: ToolApprovalGate): ToolApprovalGate {
  platformGates.set(gate, true);
  return gate;
}

/** Approvals the platform keeps. They stay known as such when an app wraps the gate that gave them. */
const platformDecisions = createPrivateWeakStore<object, true>();

/** @internal Record that the platform keeps the approval `decision` tells of. */
export function markPlatformApproval<T extends object>(decision: T): T {
  platformDecisions.set(decision, true);
  return decision;
}

/** @internal Whether the platform keeps the approval `decision` tells of. */
export function isPlatformApproval(decision: object): boolean {
  return platformDecisions.get(decision) === true;
}

/** @internal Whether the platform keeps the approvals of `gate`, also when a host wrapped it. */
export function isPlatformApprovalGate(gate: unknown): boolean {
  return typeof gate === "function" && platformGates.get(gate) === true;
}

/**
 * @internal `target` works for the same run as `source`, so it applies the same rules, and its approvals are kept
 * where those of `source` are.
 */
export function inheritAccountApprovalRules<T extends AccountRulesCarrier>(
  target: T,
  source: AccountRulesCarrier | undefined,
): T {
  const read = source === undefined ? undefined : readers.get(source);
  if (read) readers.set(target, read);
  if (source !== undefined && platformGates.get(source)) platformGates.set(target, true);
  return target;
}

/**
 * @internal The gate of a child agent that cannot ask for approval itself: it refuses every ask, as having no gate
 * does, and carries the rules of the run that started the child, so delegating a call never avoids them. Undefined
 * when `owner` has no rules to carry.
 */
export function accountRulesOnlyGate(owner: AccountRulesCarrier): ToolApprovalGate | undefined {
  if (!readers.get(owner)) return undefined;
  return inheritAccountApprovalRules<ToolApprovalGate>((request) => {
    throw PERMISSION_DENIED.create({
      detail:
        `Tool "${request.toolName}" requires approval, but a child agent has no approval channel`,
    });
  }, owner);
}

/**
 * @internal The account rules in force for the run behind `gate`; undefined when there are none, or when the gate
 * belongs to no platform run. Throws when they cannot be read, so the call does not run with the rules left out.
 */
export function readAccountApprovalRules(
  gate: unknown,
  signal?: AbortSignal,
): Promise<readonly AccountApprovalRule[] | undefined> | undefined {
  if (typeof gate !== "function") return undefined;
  const read = readers.get(gate);
  if (!read) return undefined;
  return observePrivatePromise(signal ? untilAborted(readRules(read), signal) : readRules(read));
}

/** `reading`, or the signal's reason as soon as the run ends. The read itself is shared, so it goes on for others. */
async function untilAborted<T>(reading: Promise<T>, signal: AbortSignal): Promise<T> {
  const ended = createPrivateDeferred<void>();
  const wake = () => ended.resolve();
  let outcome: { value: T } | { error: unknown } | undefined;
  void (async () => {
    try {
      outcome = { value: await observePrivatePromise(reading) };
    } catch (error) {
      outcome = { error };
    }
    wake();
  })();
  signal.addEventListener("abort", wake, { once: true });
  if (signal.aborted) wake();
  await ended.promise;
  signal.removeEventListener("abort", wake);
  // Without an outcome the run ended first.
  if (signal.aborted || outcome === undefined) throw signal.reason;
  if (objectHasOwn(outcome, "error")) throw (outcome as { error: unknown }).error;
  return (outcome as { value: T }).value;
}

/** The rules, awaited through the framework's own promises. */
async function readRules(
  read: ReadAccountApprovalRules,
): Promise<readonly AccountApprovalRule[] | undefined> {
  const rules = await observePrivatePromise(read());
  return rules.length > 0 ? rules : undefined;
}

/**
 * @internal The refusal of a call an account rule wants approved and whose code names nobody to approve it; undefined
 * when `policy` names someone.
 */
export function refuseUnnamedAccountApproval(
  toolName: string,
  policy: ToolApprovalPolicy,
): ToolApprovalRefusal | undefined {
  if (objectHasOwn(policy, "approvers") && policy.approvers !== undefined) return undefined;
  return createToolApprovalRefusal(
    toolName,
    "denied",
    undefined,
    "an account approval rule requires approval, and the tool's code names no approvers.",
  );
}

/** @internal Reuse one read for a short time. A failed read is never kept. */
export function cacheAccountApprovalRules(
  read: () => Promise<readonly AccountApprovalRule[]>,
): () => Promise<readonly AccountApprovalRule[]> {
  let current: { at: number; rules: Promise<readonly AccountApprovalRule[]> } | undefined;
  return async () => {
    if (current && dateNow() - current.at < RULES_FRESH_MS) {
      return await observePrivatePromise(current.rules);
    }
    const started = { at: dateNow(), rules: read() };
    current = started;
    try {
      return await observePrivatePromise(started.rules);
    } catch (error) {
      if (current === started) current = undefined;
      throw error;
    }
  };
}

function unreadable(): never {
  throw AGENT_ERROR.create({
    detail: "The account's approval rules could not be read. The call did not run.",
  });
}

function ownRecord(value: unknown, key: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || !objectHasOwn(value, key)) unreadable();
  const field = (value as Record<string, unknown>)[key];
  if (field === null || typeof field !== "object") unreadable();
  return field as Record<string, unknown>;
}

/** A frozen record with no inherited fields. */
function record<T extends object>(fields: T): T {
  return objectFreeze(objectAssign(objectCreate(null), fields));
}

/** @internal `value`, which awaiting never takes for a promise. */
export function notThenable<T extends object>(value: T): T {
  return objectHasOwn(value, "then") ? value : defineOwnDataProperty(value, "then", undefined);
}

/** `values`, frozen, and never taken for a promise when it is awaited. */
function plainList<T>(values: T[]): readonly T[] {
  return objectFreeze(notThenable(values));
}

function readTools(value: unknown): readonly string[] {
  if (!isArray(value) || value.length === 0) unreadable();
  const tools: string[] = [];
  for (let index = 0; index < value.length; index++) {
    if (typeof value[index] !== "string") unreadable();
    pushPrivateArray(tools, value[index]);
  }
  return objectFreeze(tools);
}

/**
 * How many approvers a rule wants. The platform applies it too, but matches the name the request carries; here the
 * rule also matched a tool the project renamed.
 */
function readRequirement(requires: Record<string, unknown>): ToolApprovalPolicy {
  const quorum = objectHasOwn(requires, "quorum") ? requires.quorum : undefined;
  if (quorum === undefined || quorum === null) return record({});
  if (
    typeof quorum !== "number" || !isInteger(quorum) || quorum < 1 || quorum > MAX_RULE_QUORUM
  ) unreadable();
  return record(quorum === 1 ? {} : { quorum });
}

/** @internal The rules in the platform's answer. An answer that cannot be read throws; it never means "no rules". */
export function parseAccountApprovalRules(body: unknown): readonly AccountApprovalRule[] {
  const data = ownRecord(body, "data");
  if (!isArray(data) || data.length > MAX_ACCOUNT_RULES) unreadable();
  const rules: AccountApprovalRule[] = [];
  for (let index = 0; index < data.length; index++) {
    // A matcher this version does not know is left out, so the rule covers more calls, never fewer.
    const match = ownRecord(data[index], "match");
    pushPrivateArray<AccountApprovalRule>(
      rules,
      record({
        ...(objectHasOwn(match, "tools") ? { tools: readTools(match.tools) } : {}),
        ...(objectHasOwn(match, "destructive") && match.destructive === true
          ? { destructive: true as const }
          : {}),
        policy: readRequirement(ownRecord(data[index], "requires")),
      }),
    );
  }
  return plainList(rules);
}
