/**
 * Tool approval (maker-checker).
 *
 * A tool declared with `approval` never runs until a person other than the one who started
 * the run approves that exact call. The host supplies the approval channel through the tool
 * execution context; without one the tool refuses to run.
 */
import { readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { INVALID_ARGUMENT, PERMISSION_DENIED } from "#veryfront/errors";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { isContractSchema } from "#veryfront/schemas/schema-input.ts";
import type { Tool, ToolExecutionContext } from "./types.ts";
import { hasHiddenCharacters, snapshotToolApprovalSummary } from "./approval-summary.ts";
import {
  readSensitiveArguments,
  sensitiveArgumentsOf,
  summaryShowsSensitiveArgument,
} from "./sensitive-arguments.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { isPlatformApproval } from "./platform-approvals.ts";
import { recordApprovedToolCall } from "#veryfront/runtime/tool-call-occurrence.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** An account role whose holders may approve a call: `role("admin")`. */
export type ApproverAccountRole = "owner" | "admin" | "developer" | "member";

/**
 * Who may approve a gated call: one person by user ID, everyone holding an account role, or a
 * named approver list. Build one with {@link user}, {@link role} or {@link list}.
 */
export type ApproverTarget =
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "role"; readonly role: ApproverAccountRole }
  | { readonly kind: "list"; readonly name: string };

/** The most approvers one tool may name. */
export const MAX_TOOL_APPROVERS = 20;

/**
 * Who else is asked when nobody decided a gated call in time: `{ afterSeconds: 1800, approvers: [role("admin")] }`.
 * Once `afterSeconds` pass with the request still open, the people `approvers` names join the approvers and decide
 * alongside them, quorum included. The request keeps its expiry.
 */
export interface ToolApprovalEscalation {
  /** How long after the request opens they are asked: 60 to 604800 seconds, and less than `expiresInSeconds`. */
  readonly afterSeconds: number;
  /** Who is asked then, as `approvers` names people: 1 to 20 targets from user(), role() or list(). */
  readonly approvers: readonly ApproverTarget[];
}

/** The fewest seconds an escalation may wait. */
export const MIN_TOOL_APPROVAL_ESCALATION_SECONDS = 60;
/** The most seconds an escalation may wait (7 days). */
export const MAX_TOOL_APPROVAL_ESCALATION_SECONDS = 7 * 86_400;
/** How long a call waits for a decision when its policy names no `expiresInSeconds`: 30 minutes. */
export const DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS = 30 * 60;

/** How a tool asks for approval before it runs. */
export interface ToolApprovalPolicy {
  /**
   * Who may approve the call, named in code: `[role("admin")]`, `[user("<user-uuid>"), role("admin")]`.
   * Required: there is no default approver, so a tool whose `approval` names nobody fails when it is
   * defined. Only those named decide the call; the account's Owners and Admins approve only when named,
   * as `role("admin")`. From 1 to 20 targets; duplicates are dropped. A tool's `approval` must name them
   * (`NamedToolApprovalPolicy`); hosts and combined gates may carry a policy without.
   */
  approvers?: readonly ApproverTarget[];
  /** Require a checker who signed in within this many seconds. */
  stepUpSeconds?: number;
  /**
   * How many different approvers must approve before the call runs, from 1 to 10; default 1. A single
   * denial refuses the call at once. Needs `approvers`, and at least this many of them must be able to
   * approve, or the call is refused when it asks.
   */
  quorum?: number;
  /** How long the call waits for a decision. The platform default is 30 minutes. */
  expiresInSeconds?: number;
  /**
   * Who else is asked when nobody decided the call in time: `{ afterSeconds: 1800, approvers: [role("admin")] }`.
   * Needs `approvers`. `afterSeconds` is 60 to 604800 and must be less than `expiresInSeconds` (30 minutes when
   * unset). The local dev approval channel has no escalation and ignores it.
   */
  escalation?: ToolApprovalEscalation;
  /**
   * One line the checker reads instead of `Approve <tool>`, filled from the call's arguments:
   * `"Transfer {amount} {currency} to {recipient}"`. Each `{name}` must be a top-level argument the
   * input schema declares; one argument fills at most 60 characters. When an argument is missing or
   * not a string, finite number or boolean, the title stays `Approve <tool>` and a warning is logged.
   */
  summary?: string;
}

/** An approval policy that names who decides: what a tool's `approval` and an approval function's answer must be. */
export type NamedToolApprovalPolicy = ToolApprovalPolicy & {
  readonly approvers: readonly ApproverTarget[];
};

/** What a tool's approval function answers for one call. */
export type ToolApprovalStatus =
  /** Run the call without asking anyone. */
  | "not-required"
  /** Ask under this policy, validated as a static one is; it must name `approvers`. */
  | NamedToolApprovalPolicy
  /** Refuse the call without asking anyone; the model reads `reason`. */
  | { readonly denied: true; readonly reason?: string };

/** What a tool's approval function reads about one call. */
export interface ToolApprovalContext {
  /** The name the call was made under. */
  toolName: string;
  /** A copy of the call's arguments, as the checker would approve them. */
  input: Record<string, unknown>;
  /** The person the call runs for, when the runtime knows them. */
  userId?: string;
  /** The agent making the call, when there is one. */
  agentId?: string;
  /** The environment the run reads content from, when the runtime knows it. */
  environmentName?: string | null;
  /** Aborts when the run is cancelled. */
  signal?: AbortSignal;
}

/**
 * Decides per call whether it needs approval and from whom: `({ input }) => Number(input.amount) < 10_000 ?
 * "not-required" : { approvers: [role("admin")] }`. A function that throws, rejects or answers
 * anything else refuses the call.
 */
export type ToolApprovalFunction = (
  context: ToolApprovalContext,
) => ToolApprovalStatus | Promise<ToolApprovalStatus>;

/** A tool's `approval`: a policy every call asks under, or a function that decides per call. */
export type ToolApproval = NamedToolApprovalPolicy | ToolApprovalFunction;

/** One gated call, as shown to the checker. */
export interface ToolApprovalRequest {
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  policy: ToolApprovalPolicy;
  /** The MCP server the call goes to, when the gated tool comes from an agent's `mcpServers`. */
  mcpServerId?: string;
  /** The tool's title from its definition, when it declares one. */
  toolTitle?: string;
  /** Each argument's title from the tool's input schema, keyed by argument name, for the arguments the call has. */
  argumentTitles?: Readonly<Record<string, string>>;
  /** The arguments of this call only its approvers may read, from the tool's `sensitiveArguments`. */
  sensitiveArguments?: readonly string[];
  /**
   * The asking call's stream. A gate that opens a request for the call announces it there (an
   * input request lifecycle event keyed by the call id), so the chat shows that the call waits.
   */
  publishDataEvent?: ToolExecutionContext["publishDataEvent"];
}

/** The checker's decision. */
export interface ToolApprovalDecision {
  approved: boolean;
  /** Why the call did not run: a checker denied it, nobody decided in time, or it was withdrawn. */
  outcome: "approved" | "denied" | "expired" | "withdrawn";
  checker?: { type: string; id: string };
  comment?: string;
  approvalId?: string;
  /** Why the platform refused to ask anyone (nobody the tool names may approve it, say). */
  reason?: string;
}

/** Host-provided approval channel: resolves once the call is decided. */
export type ToolApprovalGate = (
  request: ToolApprovalRequest,
  signal?: AbortSignal,
) => Promise<ToolApprovalDecision>;

/**
 * The tool result the model sees when a call was not approved. It names no checker: who decided
 * stays in the approval record, never in what reaches the model provider.
 */
export interface ToolApprovalRefusal {
  status: "not_approved";
  outcome: Exclude<ToolApprovalDecision["outcome"], "approved">;
  tool: string;
  comment?: string;
  message: string;
}

/** A refusal's JSON contract, new per tool, so changing one tool's contract never changes another's. */
const refusalJsonSchema = (): JsonSchema => ({
  type: "object",
  properties: {
    status: { const: "not_approved" },
    outcome: { enum: ["denied", "expired", "withdrawn"] },
    tool: { type: "string" },
    comment: { type: "string" },
    message: { type: "string" },
  },
  required: ["status", "outcome", "tool", "message"],
  additionalProperties: false,
});

const getRefusalSchema = defineSchema((v) =>
  v.object({
    status: v.literal("not_approved"),
    outcome: v.enum(["denied", "expired", "withdrawn"] as const),
    tool: v.string(),
    comment: v.string().optional(),
    message: v.string(),
  }).strict()
);

/**
 * Widen a gated tool's native output validator so a refusal passes it too. The strict refusal is
 * tried first, so a lenient output schema never strips a refusal into something else.
 */
export function withToolApprovalRefusalSchema<T>(
  outputSchema: Schema<T> | undefined,
): Schema<T | ToolApprovalRefusal> | undefined {
  if (outputSchema === undefined) return undefined;
  return defineSchema((v) => v.union([getRefusalSchema(), outputSchema]))();
}

/**
 * Widen a gated tool's declared output so a refusal is a valid result. An object contract stays an
 * object at the root, which MCP requires to advertise it.
 */
export function withToolApprovalRefusal(
  outputSchemaJson: JsonSchema | undefined,
): JsonSchema | undefined {
  if (outputSchemaJson === undefined) return undefined;
  if (acceptsToolApprovalRefusal(outputSchemaJson)) return outputSchemaJson;
  return {
    ...(outputSchemaJson.type === "object" ? { type: "object" } : {}),
    anyOf: [outputSchemaJson, refusalJsonSchema()],
  };
}

/**
 * Whether a declared output contract was already widened with the refusal: one of its branches is
 * the framework's refusal contract exactly. A project branch that only shares `status` (and, say,
 * requires another field) does not accept the generated refusal, so it is not enough.
 */
function acceptsToolApprovalRefusal(outputSchemaJson: JsonSchema): boolean {
  const branches = (outputSchemaJson as { anyOf?: unknown }).anyOf;
  if (!isArray(branches)) return false;
  const refusal = privateJsonStringify(refusalJsonSchema());
  for (let index = 0; index < branches.length; index++) {
    if (privateJsonStringify(branches[index]) === refusal) return true;
  }
  return false;
}

/**
 * A gated tool's output contracts, widened so a refusal is a valid result. A raw JSON contract has
 * no native validator to widen, so the widened JSON stands in for it.
 */
export function withToolApprovalRefusalOutput<T>(
  outputSchema: Schema<T> | undefined,
  outputSchemaJson: JsonSchema | undefined,
): {
  outputSchema: Schema<T | ToolApprovalRefusal> | undefined;
  outputSchemaJson: JsonSchema | undefined;
} {
  const widenedJson = withToolApprovalRefusal(outputSchemaJson);
  return {
    outputSchema: isContractSchema(outputSchema)
      ? withToolApprovalRefusalSchema(outputSchema as Schema<T>)
      : widenedJson as Schema<T | ToolApprovalRefusal> | undefined,
    outputSchemaJson: widenedJson,
  };
}

// Captured before project code runs, so a replaced global cannot leave a policy mutable or loosen it.
const objectFreeze = Object.freeze;
const objectKeys = Object.keys;
const objectHasOwn = Object.hasOwn;
const objectCreate = Object.create;
const objectAssign = Object.assign;
const isArray = Array.isArray;
const isInteger = Number.isInteger;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const signalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!.get!;
const apply = Reflect.apply;
const stringToLowerCase = String.prototype.toLowerCase;
const regExpTest = RegExp.prototype.test;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const stringTrim = String.prototype.trim;
const stringSlice = String.prototype.slice;
const NativeWeakSet = WeakSet;
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;

const APPROVER_ROLES: ReadonlySet<string> = new NativeSet<string>([
  "owner",
  "admin",
  "developer",
  "member",
]);
const APPROVER_LIST_NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** A Veryfront user ID: a UUID, in either case. */
const APPROVER_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Empty approver lists that `combineToolApprovalPolicies` produced: two gates that name nobody in
 * common. Only these may be empty, so a re-snapshot of a combined policy keeps refusing the call
 * while a tool that declares `approvers: []` is still rejected when it is defined.
 */
const approvesNobody = new NativeWeakSet<readonly ApproverTarget[]>();
/** The empty list a published approval carries when its gates name nobody in common. */
const NOBODY: readonly ApproverTarget[] = objectFreeze([]);
apply(weakSetAdd, approvesNobody, [NOBODY]);

/** Name one person, by user ID (a UUID, as Veryfront user IDs are), who may approve the call. */
export function user(userId: string): ApproverTarget {
  const id = typeof userId === "string" ? apply(stringTrim, userId, []) as string : "";
  if (!apply(regExpTest, APPROVER_USER_ID, [id])) {
    throw INVALID_ARGUMENT.create({
      detail:
        "user() needs a Veryfront user ID, a UUID such as 3f2c8a4e-1b7d-4c0e-9a6f-2d5e8b1c7a90",
    });
  }
  return objectFreeze({ kind: "user" as const, userId: id });
}

/** Let everyone holding an account role (owner, admin, developer or member) approve the call. */
export function role(accountRole: ApproverAccountRole): ApproverTarget {
  if (typeof accountRole !== "string" || !apply(setHas, APPROVER_ROLES, [accountRole])) {
    throw INVALID_ARGUMENT.create({
      detail: "role() takes one of owner, admin, developer, member",
    });
  }
  return objectFreeze({ kind: "role" as const, role: accountRole });
}

/** Let the members of a named approver list approve the call: lowercase letters, digits and `-`. */
export function list(name: string): ApproverTarget {
  if (typeof name !== "string" || !apply(regExpTest, APPROVER_LIST_NAME, [name])) {
    throw INVALID_ARGUMENT.create({
      detail: "list() needs a name of lowercase letters, digits and '-', starting with a letter",
    });
  }
  return objectFreeze({ kind: "list" as const, name });
}

/** One target re-checked from whatever the project passed, so a hand-built object is held to the same rules. */
export function snapshotApproverTarget(value: unknown): ApproverTarget {
  if (value === null || typeof value !== "object" || isArray(value)) {
    throw INVALID_ARGUMENT.create({
      detail: "an approver must come from user(), role() or list()",
    });
  }
  const target = value as Record<string, unknown>;
  const keys = objectKeys(target);
  const expect = (field: string) => {
    if (keys.length !== 2 || target[field] === undefined) {
      throw INVALID_ARGUMENT.create({
        detail: "an approver must come from user(), role() or list()",
      });
    }
    return target[field];
  };
  if (target.kind === "user") return user(expect("userId") as string);
  if (target.kind === "role") return role(expect("role") as ApproverAccountRole);
  if (target.kind === "list") return list(expect("name") as string);
  throw INVALID_ARGUMENT.create({ detail: "an approver must come from user(), role() or list()" });
}

/** The identity two targets share when they name the same approver. The API matches user IDs in lowercase. */
export function approverTargetKey(target: ApproverTarget): string {
  if (target.kind === "user") {
    return `user:${apply(stringToLowerCase, target.userId, []) as string}`;
  }
  return target.kind === "role" ? `role:${target.role}` : `list:${target.name}`;
}

function snapshotApprovers(
  value: unknown,
  toolId: string,
  field = "approval.approvers",
): readonly ApproverTarget[] | undefined {
  if (value === undefined) return undefined;
  if (
    field === "approval.approvers" && isArray(value) && value.length === 0 &&
    apply(weakSetHas, approvesNobody, [value])
  ) {
    return value as readonly ApproverTarget[];
  }
  if (!isArray(value) || value.length === 0 || value.length > MAX_TOOL_APPROVERS) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" ${field} must list 1 to ${MAX_TOOL_APPROVERS} approvers from user(), role() or list()`,
    });
  }
  const approvers: ApproverTarget[] = [];
  const seen = new NativeSet<string>();
  for (let index = 0; index < value.length; index++) {
    let target: ApproverTarget;
    try {
      target = snapshotApproverTarget(value[index]);
    } catch {
      throw INVALID_ARGUMENT.create({
        detail: `Tool "${toolId}" ${field}[${index}] must come from user(), role() or list()`,
      });
    }
    const key = approverTargetKey(target);
    if (apply(setHas, seen, [key])) continue;
    apply(setAdd, seen, [key]);
    approvers[approvers.length] = target;
  }
  return objectFreeze(approvers);
}

/**
 * The approvers both of two gates name, in the outer gate's order. A gate that names none leaves
 * the other's list; two lists with nobody in common leave an empty one, which refuses the call.
 */
function intersectApprovers(
  outer: readonly ApproverTarget[] | undefined,
  inner: readonly ApproverTarget[] | undefined,
): readonly ApproverTarget[] | undefined {
  if (outer === undefined) return inner;
  if (inner === undefined) return outer;
  const innerKeys = approverKeySet(inner);
  const both: ApproverTarget[] = [];
  for (let index = 0; index < outer.length; index++) {
    if (apply(setHas, innerKeys, [approverTargetKey(outer[index]!)])) {
      both[both.length] = outer[index]!;
    }
  }
  objectFreeze(both);
  if (both.length === 0) apply(weakSetAdd, approvesNobody, [both]);
  return both;
}

const MAX_STEP_UP_SECONDS = 86_400;
const MAX_EXPIRY_SECONDS = 7 * 86_400;

/** Validate an approval policy at definition time so a typo cannot silently disable it. */
export function snapshotToolApprovalPolicy(
  policy: unknown,
  toolId: string,
  inputSchemaJson?: JsonSchema,
): ToolApprovalPolicy | undefined {
  if (policy === undefined) return undefined;
  if (policy === null || typeof policy !== "object" || isArray(policy)) {
    throw INVALID_ARGUMENT.create({ detail: `Tool "${toolId}" approval must be an object` });
  }
  const record = policy as Record<string, unknown>;
  const keys = objectKeys(record);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (
      key !== "stepUpSeconds" && key !== "expiresInSeconds" && key !== "summary" &&
      key !== "approvers" && key !== "quorum" && key !== "escalation"
    ) {
      throw INVALID_ARGUMENT.create({
        detail: `Tool "${toolId}" approval has unknown key "${key}"`,
      });
    }
  }
  const seconds = (key: "stepUpSeconds" | "expiresInSeconds", max: number) => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !isInteger(value) || value <= 0 || value > max) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Tool "${toolId}" approval.${key} must be a whole number of seconds from 1 to ${max}`,
      });
    }
    return value;
  };
  const stepUpSeconds = seconds("stepUpSeconds", MAX_STEP_UP_SECONDS);
  const expiresInSeconds = seconds("expiresInSeconds", MAX_EXPIRY_SECONDS);
  const summary = snapshotToolApprovalSummary(record.summary, toolId, inputSchemaJson);
  const approvers = snapshotApprovers(record.approvers, toolId);
  const quorum = snapshotQuorum(record.quorum, approvers, toolId);
  const escalation = snapshotEscalation(record.escalation, approvers, expiresInSeconds, toolId);
  return objectFreeze({
    ...(approvers === undefined ? {} : { approvers }),
    ...(quorum === undefined ? {} : { quorum }),
    ...(stepUpSeconds === undefined ? {} : { stepUpSeconds }),
    ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    ...(escalation === undefined ? {} : { escalation }),
    ...(summary === undefined ? {} : { summary }),
  });
}

/**
 * An escalation, checked as the Runs API checks one: it needs approvers named in code, waits 60 seconds to 7 days, and
 * comes before the request expires, so it can happen at all.
 */
function snapshotEscalation(
  value: unknown,
  approvers: readonly ApproverTarget[] | undefined,
  expiresInSeconds: number | undefined,
  toolId: string,
): ToolApprovalEscalation | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || isArray(value)) {
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolId}" approval.escalation must be { afterSeconds, approvers }`,
    });
  }
  const record = value as Record<string, unknown>;
  const keys = objectKeys(record);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (key !== "afterSeconds" && key !== "approvers") {
      throw INVALID_ARGUMENT.create({
        detail: `Tool "${toolId}" approval.escalation has unknown key "${key}"`,
      });
    }
  }
  if (approvers === undefined) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" approval.escalation needs approvers: name who may approve first, for example ${NAME_APPROVERS_FIX}`,
    });
  }
  const afterSeconds = record.afterSeconds;
  if (
    typeof afterSeconds !== "number" || !isInteger(afterSeconds) ||
    afterSeconds < MIN_TOOL_APPROVAL_ESCALATION_SECONDS ||
    afterSeconds > MAX_TOOL_APPROVAL_ESCALATION_SECONDS
  ) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" approval.escalation.afterSeconds must be a whole number of seconds from ${MIN_TOOL_APPROVAL_ESCALATION_SECONDS} to ${MAX_TOOL_APPROVAL_ESCALATION_SECONDS}`,
    });
  }
  const expiry = expiresInSeconds ?? DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS;
  if (afterSeconds >= expiry) {
    throw INVALID_ARGUMENT.create({
      detail: expiresInSeconds === undefined
        ? `Tool "${toolId}" approval.escalation.afterSeconds must be less than the default wait of ${DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS} seconds; set approval.expiresInSeconds to wait longer`
        : `Tool "${toolId}" approval.escalation.afterSeconds must be less than approval.expiresInSeconds`,
    });
  }
  const escalationApprovers = snapshotApprovers(
    record.approvers,
    toolId,
    "approval.escalation.approvers",
  );
  if (escalationApprovers === undefined) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" approval.escalation.approvers must list 1 to ${MAX_TOOL_APPROVERS} approvers from user(), role() or list()`,
    });
  }
  return objectFreeze({ afterSeconds, approvers: escalationApprovers });
}

/** The fix every "names no approvers" error shows. */
const NAME_APPROVERS_FIX = 'approvers: [role("admin")]';

/**
 * @internal Refuse a policy that names nobody. There is no default approver: neither the project's
 * approvers nor the account's Owners and Admins decide a call unless the code names them.
 */
export function assertToolApprovalNamesApprovers(
  policy: ToolApprovalPolicy,
  subject: string,
): void {
  if (policy.approvers !== undefined) return;
  throw INVALID_ARGUMENT.create({ detail: namesNoApproversDetail(subject) });
}

/** @internal Why a policy that names nobody is refused, and the fix: `<subject> names no approvers. …`. */
export function namesNoApproversDetail(subject: string): string {
  return `${subject} names no approvers. There is no default approver: name who may approve, for example ${NAME_APPROVERS_FIX}`;
}

/** The most different approvers a call may require (`quorum`). */
const MAX_QUORUM = 10;

/** A quorum above 1, stored; 1 is the default and left out. It counts the approvers the code names. */
function snapshotQuorum(
  value: unknown,
  approvers: readonly ApproverTarget[] | undefined,
  toolId: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !isInteger(value) || value < 1 || value > MAX_QUORUM) {
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolId}" approval.quorum must be a whole number from 1 to ${MAX_QUORUM}`,
    });
  }
  if (value === 1) return undefined;
  if (approvers === undefined) {
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolId}" approval.quorum needs approvers: name who may approve`,
    });
  }
  return value;
}

/** The policy a tool built with an approval function exposes: gated, its approvers chosen per call. */
const PER_CALL_POLICY: ToolApprovalPolicy = objectFreeze({});

/**
 * @internal Whether a tool's exposed policy is the marker of an approval function. Its tool's own
 * execute decides each call, so a host that wraps the tool must not ask again under the marker.
 */
export function isPerCallToolApprovalPolicy(policy: unknown): boolean {
  return policy === PER_CALL_POLICY;
}

/**
 * A tool's approval as it publishes it with its definition: the static policy it asks under, or `{ perCall: true }`
 * for a tool whose approval function decides each call. A source that runs the tool enforces it; this only describes
 * it, so a host can see that the tool is gated and whom it asks. A policy's `summary` is display text for the request
 * and is not published.
 */
export type ToolApprovalMetadata =
  | { readonly perCall: true }
  | Omit<ToolApprovalPolicy, "summary">;

/** A frozen copy of approver targets, without the array's prototype methods project code could replace. */
function copyApprovers(approvers: readonly ApproverTarget[]): readonly ApproverTarget[] {
  const copy: ApproverTarget[] = [];
  for (let index = 0; index < approvers.length; index++) {
    copy[index] = objectFreeze({ ...approvers[index]! });
  }
  return objectFreeze(copy);
}

/** @internal What a tool with this `approval` publishes about it. */
export function describeToolApproval(policy: ToolApprovalPolicy): ToolApprovalMetadata {
  if (isPerCallToolApprovalPolicy(policy)) return objectFreeze({ perCall: true as const });
  return objectFreeze({
    ...(policy.approvers === undefined ? {} : { approvers: copyApprovers(policy.approvers) }),
    ...(policy.quorum === undefined ? {} : { quorum: policy.quorum }),
    ...(policy.stepUpSeconds === undefined ? {} : { stepUpSeconds: policy.stepUpSeconds }),
    ...(policy.expiresInSeconds === undefined ? {} : { expiresInSeconds: policy.expiresInSeconds }),
    ...(policy.escalation === undefined ? {} : { escalation: copyEscalation(policy.escalation) }),
  });
}

/** A frozen copy of an escalation. */
function copyEscalation(escalation: ToolApprovalEscalation): ToolApprovalEscalation {
  return objectFreeze({
    afterSeconds: escalation.afterSeconds,
    approvers: copyApprovers(escalation.approvers),
  });
}

/**
 * @internal The policy a source's published approval describes: the per-call marker for `{ perCall: true }`, else the
 * static policy, validated as `tool()` validates one. An empty approver list is what gates with nobody in common
 * publish, so it keeps refusing the call. Throws on anything else.
 */
export function readToolApprovalMetadata(value: unknown, toolId: string): ToolApprovalPolicy {
  if (value !== null && typeof value === "object" && !isArray(value)) {
    const keys = objectKeys(value);
    if (keys.length === 1 && keys[0] === "perCall") {
      if ((value as { perCall?: unknown }).perCall !== true) {
        throw INVALID_ARGUMENT.create({ detail: `Tool "${toolId}" approval metadata is invalid` });
      }
      return PER_CALL_POLICY;
    }
    if (objectHasOwn(value, "summary")) {
      throw INVALID_ARGUMENT.create({ detail: `Tool "${toolId}" approval metadata is invalid` });
    }
  }
  const approvers = (value as { approvers?: unknown } | null | undefined)?.approvers;
  const policy = snapshotToolApprovalPolicy(
    isArray(approvers) && approvers.length === 0
      ? { ...(value as ToolApprovalPolicy), approvers: NOBODY }
      : value,
    toolId,
  );
  if (policy === undefined) {
    throw INVALID_ARGUMENT.create({ detail: `Tool "${toolId}" approval metadata is invalid` });
  }
  return policy;
}

/** The approval a tool's source enforces, for tools that run somewhere else (a project's own process). */
const sourceToolApprovals = createPrivateWeakStore<Tool, ToolApprovalPolicy>();

/** @internal Record that `tool`'s source asks for `policy` (or the per-call marker) before it runs a call. */
export function markSourceToolApproval(tool: Tool, policy: ToolApprovalPolicy): void {
  sourceToolApprovals.set(tool, policy);
}

/**
 * @internal The approval `tool`'s source enforces before it runs a call, when it published one. The host does not ask
 * under it itself; agent rules combine with it, so one request covers both.
 */
export function readSourceToolApproval(tool: Tool): ToolApprovalPolicy | undefined {
  return sourceToolApprovals.get(tool);
}

/** The most characters of a policy function's refusal reason the model reads. */
const MAX_DENIED_REASON_LENGTH = 200;
const SENTENCE_END = /[.!?…]$/;

/**
 * @internal A tool's `approval` at definition time: the static policy it exposes, and the function
 * that decides each call when it was given one. A function's tool exposes an empty policy, so hosts
 * and wrappers treat it as gated.
 */
export function snapshotToolApproval(
  approval: unknown,
  toolId: string,
  inputSchemaJson?: JsonSchema,
): { policy: ToolApprovalPolicy | undefined; decide?: ToolApprovalFunction } {
  if (typeof approval === "function") {
    return { policy: PER_CALL_POLICY, decide: approval as ToolApprovalFunction };
  }
  const policy = snapshotToolApprovalPolicy(approval, toolId, inputSchemaJson);
  if (policy !== undefined) assertToolApprovalNamesApprovers(policy, `Tool "${toolId}" approval`);
  return { policy };
}

/** What a call's approval function decided, checked. */
export type ResolvedToolApproval =
  | { kind: "ask"; policy: ToolApprovalPolicy }
  | { kind: "run" }
  | { kind: "refuse"; refusal: ToolApprovalRefusal };

/** The full context of the call an approval function is asked about. */
const approvalCallContexts = createPrivateWeakStore<ToolApprovalContext, ToolExecutionContext>();

/**
 * @internal The context of the call behind `request`, which may hold credentials. The function of a project gets
 * `request` only. The host reads the rest to run that function in another process.
 */
export function readToolApprovalCallContext(
  request: ToolApprovalContext,
): ToolExecutionContext | undefined {
  return approvalCallContexts.get(request);
}

const invalidCalls = createPrivateWeakStore<Error, true>();

/**
 * @internal Mark an error about the call itself, such as input the tool's schema rejects. The call then fails with
 * it, as it does when the host finds the same error, and not with a refusal of the approval function.
 */
export function markInvalidToolCall<T extends Error>(error: T): T {
  invalidCalls.set(error, true);
  return error;
}

const unaskedReasons = createPrivateWeakStore<Error, string>();

/**
 * @internal Mark the error of a function that the host could not ask. The call is refused with `reason`, a sentence
 * that the model reads.
 */
export function markApprovalNotAsked<T extends Error>(error: T, reason: string): T {
  unaskedReasons.set(error, reason);
  return error;
}

/** What an approval function sees of one call. */
function approvalFunctionContext(
  toolName: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
): Parameters<ToolApprovalFunction>[0] {
  return {
    toolName,
    // A copy: the function cannot change the arguments the checker approves and the call runs on.
    input: privateJsonParse(privateJsonStringify(input)!) as Record<string, unknown>,
    ...(context?.userId === undefined ? {} : { userId: context.userId }),
    ...(context?.agentId === undefined ? {} : { agentId: context.agentId }),
    ...(context?.environmentName === undefined ? {} : { environmentName: context.environmentName }),
    ...signalFields(readSignal(context)),
  };
}

/** A denial's reason as one bounded sentence; a generic one when the function gave none. */
function deniedReasonSentence(reason: unknown): string {
  if (typeof reason !== "string" || apply(stringTrim, reason, []) === "") {
    return "its approval policy refused it.";
  }
  const trimmed = apply(stringTrim, reason, []) as string;
  const bounded = trimmed.length > MAX_DENIED_REASON_LENGTH
    ? `${apply(stringSlice, trimmed, [0, MAX_DENIED_REASON_LENGTH])}…`
    : trimmed;
  return apply(regExpTest, SENTENCE_END, [bounded]) ? bounded : `${bounded}.`;
}

/**
 * @internal Run a tool's approval function for one call and check its answer. Fails closed: a
 * function that throws, rejects or answers something that is not a status refuses the call.
 */
export async function resolveToolApproval(
  decide: ToolApprovalFunction,
  toolName: string,
  toolId: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  inputSchemaJson?: JsonSchema,
): Promise<ResolvedToolApproval> {
  const refuse = (reason: string): ResolvedToolApproval => ({
    kind: "refuse",
    refusal: createToolApprovalRefusal(toolName, "denied", undefined, reason),
  });
  let status: unknown;
  try {
    const request = approvalFunctionContext(toolName, input, context);
    if (context) approvalCallContexts.set(request, context);
    status = await decide(request);
  } catch (error) {
    if (error instanceof Error && invalidCalls.get(error)) throw error;
    const reason = error instanceof Error ? unaskedReasons.get(error) : undefined;
    return refuse(reason ?? "its approval policy failed.");
  }
  if (status === "not-required") return { kind: "run" };
  // "required" asked the project's approvers before there was no default approver.
  if (status === "required") return refuse("its approval policy named no approvers.");
  if (status === null || typeof status !== "object" || isArray(status)) {
    return refuse("its approval policy gave no valid answer.");
  }
  const record = status as Record<string, unknown>;
  if (record.denied !== undefined) {
    if (record.denied !== true) return refuse("its approval policy gave no valid answer.");
    return refuse(deniedReasonSentence(record.reason));
  }
  let policy: ToolApprovalPolicy;
  try {
    policy = snapshotToolApprovalPolicy(record, toolId, inputSchemaJson)!;
  } catch {
    return refuse("its approval policy gave no valid answer.");
  }
  if (policy.approvers === undefined) return refuse("its approval policy named no approvers.");
  return { kind: "ask", policy };
}

/**
 * Throws the run's cancellation reason when it was cancelled. An approved call checks it right
 * before running, so a run cancelled while (or just after) the approval was pending never runs it.
 */
export function throwIfRunCancelled(context: ToolExecutionContext | undefined): void {
  const signal = readSignal(context);
  if (signal && apply(signalAborted, signal, [])) throw apply(signalReason, signal, []);
}

/** Where a gated call goes and how its tool names itself and its arguments to the checker. */
export interface ToolApprovalOrigin {
  /** The MCP server the call goes to, when the gated tool comes from an agent's `mcpServers`. */
  mcpServerId?: string;
  /** The tool's title from its definition. */
  title?: unknown;
  /** The tool's input JSON Schema: each top-level property's `title` names that argument. */
  inputSchema?: unknown;
  /** The tool's `sensitiveArguments`: a gate shows their values to the call's approvers only. */
  sensitiveArguments?: readonly string[];
}

/**
 * A call's origin, or a display-only lookup of it that runs only once the call will be asked about (a remote tool's
 * listing, say), so a call that fails locally never waits on it.
 */
export type ToolApprovalOriginSource = ToolApprovalOrigin | (() => Promise<ToolApprovalOrigin>);

/** The longest tool or argument title the Runs API stores. */
export const MAX_TOOL_APPROVAL_TITLE_LENGTH = 200;
const objectDefineProperty = Object.defineProperty;

/**
 * @internal A title the checker can read: a trimmed line of 1 to 200 visible characters, else undefined. A title with
 * a control, bidi or zero-width character is left out, since it could render differently from what it says.
 */
export function toolApprovalTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = apply(stringTrim, value, []) as string;
  return trimmed.length > 0 && trimmed.length <= MAX_TOOL_APPROVAL_TITLE_LENGTH &&
      !hasHiddenCharacters(trimmed)
    ? trimmed
    : undefined;
}

/** @internal Add one title to a map without the array iterator project code could replace. */
export function setToolApprovalTitle(
  titles: Record<string, string>,
  name: string,
  title: string,
): void {
  objectDefineProperty(titles, name, {
    value: title,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function ownValue(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  return objectHasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * @internal The first `title` a tool's metadata declares as its own property, in the order given (MCP metadata first,
 * then the definition, on every approval path). A title inherited
 * from a replaced prototype is not one the tool declared, so it never labels the request.
 */
export function ownToolTitle(...sources: readonly unknown[]): unknown {
  for (let index = 0; index < sources.length; index++) {
    const title = ownValue(sources[index], "title");
    if (title !== undefined) return title;
  }
  return undefined;
}

/** The title each argument the call has declares in the input schema; undefined when none does. */
function argumentTitlesOf(
  inputSchema: unknown,
  input: Record<string, unknown>,
): Readonly<Record<string, string>> | undefined {
  if (inputSchema === null || typeof inputSchema !== "object" || isArray(inputSchema)) {
    return undefined;
  }
  // Own properties only: a title inherited from a replaced prototype is not one the tool declared.
  const properties = ownValue(inputSchema, "properties");
  if (properties === null || typeof properties !== "object" || isArray(properties)) {
    return undefined;
  }
  const titles: Record<string, string> = {};
  let count = 0;
  const names = objectKeys(input);
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    if (!objectHasOwn(properties, name)) continue;
    const property = (properties as Record<string, unknown>)[name];
    if (property === null || typeof property !== "object") continue;
    const title = toolApprovalTitle(ownValue(property, "title"));
    if (title === undefined) continue;
    setToolApprovalTitle(titles, name, title);
    count++;
  }
  return count > 0 ? objectFreeze(titles) : undefined;
}

/** The titles a request shows the checker. Display only: a schema that cannot be read leaves them out. */
function approvalTitles(
  origin: ToolApprovalOrigin | undefined,
  input: Record<string, unknown>,
): Pick<ToolApprovalRequest, "toolTitle" | "argumentTitles"> {
  try {
    if (origin === undefined) return {};
    // Own fields only: an origin a lookup fell back on carries no title, so an inherited one must not stand in.
    const toolTitle = toolApprovalTitle(ownValue(origin, "title"));
    const argumentTitles = argumentTitlesOf(ownValue(origin, "inputSchema"), input);
    return {
      ...(toolTitle === undefined ? {} : { toolTitle }),
      ...(argumentTitles === undefined ? {} : { argumentTitles }),
    };
  } catch {
    return {};
  }
}

function withoutSummary(policy: ToolApprovalPolicy): ToolApprovalPolicy {
  const { summary: _summary, ...rest } = policy;
  return rest;
}

/**
 * Ask the host for a decision. Returns undefined when the call may run, or the refusal the
 * model should see instead. Fails closed when the host has no approval channel.
 */
export async function requireToolApproval(
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  originSource?: ToolApprovalOriginSource,
): Promise<ToolApprovalRefusal | undefined> {
  const gate = context?.requestToolApproval;
  if (typeof gate !== "function") {
    throw PERMISSION_DENIED.create({
      detail: `Tool "${toolName}" requires approval, but this runtime has no approval channel`,
    });
  }
  // Two gates guard this call and name nobody in common: nobody may approve it, so nobody is asked.
  if (policy.approvers !== undefined && policy.approvers.length === 0) {
    return createToolApprovalRefusal(
      toolName,
      "denied",
      undefined,
      "No approver is named by every gate that guards this call.",
    );
  }
  const origin = typeof originSource === "function" ? await originSource() : originSource;
  const publishDataEvent = context?.publishDataEvent;
  // Not display data: a malformed list throws, so a value is never sent unmarked.
  const marked = origin === undefined ? undefined : readSensitiveArguments(origin, toolName);
  const sensitiveArguments = sensitiveArgumentsOf(marked, input);
  const decision = await gate(
    {
      toolName,
      toolCallId: context?.toolCallId,
      input,
      // The summary becomes the request's title, which more people read than its arguments.
      policy: summaryShowsSensitiveArgument(policy.summary, marked)
        ? withoutSummary(policy)
        : policy,
      ...(sensitiveArguments ? { sensitiveArguments } : {}),
      ...(origin?.mcpServerId ? { mcpServerId: origin.mcpServerId } : {}),
      ...approvalTitles(origin, input),
      ...(publishDataEvent ? { publishDataEvent } : {}),
    },
    readSignal(context),
  );
  if (decision.approved === true && decision.outcome === "approved") {
    if (context && isPlatformApproval(decision)) recordApprovedToolCall(context);
    return undefined;
  }
  // A decision that contradicts itself (approved, but not "approved") fails closed as a denial, and
  // both the outcome and its message come from that one normalized value.
  const outcome = decision.outcome === "approved" ? "denied" : decision.outcome;
  return createToolApprovalRefusal(toolName, outcome, decision.comment, decision.reason);
}

/**
 * The refusal the model sees for a call that was not approved. The model gets words it can relay;
 * the checker's identity stays with the host's record.
 */
export function createToolApprovalRefusal(
  toolName: string,
  outcome: ToolApprovalRefusal["outcome"],
  comment?: string,
  reason?: string,
): ToolApprovalRefusal {
  return {
    status: "not_approved",
    outcome,
    tool: toolName,
    ...(comment ? { comment } : {}),
    message: reason
      ? `Nobody could be asked to approve the ${toolName} call: ${reason} It did not run.`
      : refusalMessage(toolName, outcome, comment),
  };
}

function refusalMessage(
  toolName: string,
  outcome: ToolApprovalRefusal["outcome"],
  comment: string | undefined,
): string {
  if (outcome === "expired") return `Nobody approved the ${toolName} call in time. It did not run.`;
  if (outcome === "withdrawn") {
    return `The ${toolName} call was withdrawn before approval. It did not run.`;
  }
  const note = comment ? `: "${comment}".` : ".";
  return `The approver denied the ${toolName} call${note} It did not run.`;
}

/** Whether a parsed JSON value has a field named `__proto__`, at any depth. */
function hasProtoField(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (objectHasOwn(value, "__proto__")) return true;
  const keys = objectKeys(value);
  for (let index = 0; index < keys.length; index++) {
    if (hasProtoField((value as Record<string, unknown>)[keys[index]!])) return true;
  }
  return false;
}

/**
 * One JSON snapshot of a gated call's arguments, read back from JSON. The checker approves this
 * value and the call runs on it, so a caller still holding the arguments cannot change them while
 * the approval is pending, and a value JSON cannot carry (-0, say) never runs as something else.
 * A field named `__proto__` is refused.
 */
export function snapshotToolApprovalArguments(
  toolName: string,
  input: unknown,
): Record<string, unknown> {
  const snapshot = snapshotBoundedJsonValue(input);
  if (
    !snapshot.success || snapshot.value === null || typeof snapshot.value !== "object" ||
    isArray(snapshot.value)
  ) {
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolName}" requires approval, so its arguments must be a JSON object`,
    });
  }
  const args = privateJsonParse(privateJsonStringify(snapshot.value)!) as Record<string, unknown>;
  if (hasProtoField(args)) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolName}" requires approval, so its arguments cannot contain a field named "__proto__"`,
    });
  }
  return args;
}

/** The one-off receiver a host runs a gated execute with; it names the call as `id`. */
type ToolCallReceiver = { readonly id?: unknown };

interface GrantedToolCall {
  toolName: string;
  stepUpSeconds: number | undefined;
  /** How many different approvers approved it; 1 unless the grant's policy asked for more. */
  quorum: number;
  /** The approvers the grant was asked of, by key; undefined when the tool named none. */
  approvers: readonly string[] | undefined;
  /** Who else the grant's request asked once its escalation came, by key, and when. */
  escalation: { afterSeconds: number; approvers: readonly string[] } | undefined;
  input: string;
}

/** What an approval of this call under `policy` records, to compare a later ask of it with. */
function grantOf(
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
): GrantedToolCall {
  return {
    toolName,
    stepUpSeconds: policy.stepUpSeconds,
    quorum: policy.quorum ?? 1,
    approvers: policy.approvers === undefined ? undefined : approverKeys(policy.approvers),
    escalation: policy.escalation === undefined ? undefined : {
      afterSeconds: policy.escalation.afterSeconds,
      approvers: approverKeys(policy.escalation.approvers),
    },
    input: privateJsonStringify(input)!,
  };
}

/**
 * Calls a host already approved, keyed by the one-off receiver the host runs the definition's
 * execute with. Module-private, so project code cannot mark a call approved.
 */
const grantedToolCalls = createPrivateWeakStore<ToolCallReceiver, GrantedToolCall | undefined>();

/**
 * Whether an approval granted under `granted`'s step-up covers a call whose policy is `policy`: the
 * checker signed in at least as recently as the call requires. Expiry and summary only shape how
 * the request is shown and how long it waits, never who may approve it.
 */
function grantCovers(granted: GrantedToolCall, policy: ToolApprovalPolicy): boolean {
  return stepUpCovers(granted.stepUpSeconds, policy) &&
    granted.quorum >= (policy.quorum ?? 1) &&
    approversCover(granted.approvers, policy.approvers) &&
    escalationCovers(granted.escalation, policy);
}

/**
 * Whether everyone a grant's escalation could have added may decide under `policy`: someone `policy` names from the
 * start, or someone its own escalation adds no later than the grant's did.
 */
function escalationCovers(
  granted: GrantedToolCall["escalation"],
  policy: ToolApprovalPolicy,
): boolean {
  if (granted === undefined || policy.approvers === undefined) return true;
  const wantedKeys = approverKeySet(policy.approvers);
  const wanted = policy.escalation;
  if (wanted !== undefined && wanted.afterSeconds <= granted.afterSeconds) {
    for (let index = 0; index < wanted.approvers.length; index++) {
      apply(setAdd, wantedKeys, [approverTargetKey(wanted.approvers[index]!)]);
    }
  }
  for (let index = 0; index < granted.approvers.length; index++) {
    if (!apply(setHas, wantedKeys, [granted.approvers[index]!])) return false;
  }
  return true;
}

function stepUpCovers(granted: number | undefined, policy: ToolApprovalPolicy): boolean {
  if (policy.stepUpSeconds === undefined) return true;
  return granted !== undefined && granted <= policy.stepUpSeconds;
}

/** Whether everyone the grant could have come from is someone `wanted` names. */
function approversCover(
  granted: readonly string[] | undefined,
  wanted: readonly ApproverTarget[] | undefined,
): boolean {
  if (wanted === undefined) return true;
  if (granted === undefined || granted.length === 0) return false;
  const wantedKeys = approverKeySet(wanted);
  for (let index = 0; index < granted.length; index++) {
    if (!apply(setHas, wantedKeys, [granted[index]!])) return false;
  }
  return true;
}

function approverKeySet(approvers: readonly ApproverTarget[]): Set<string> {
  const keys = new NativeSet<string>();
  for (let index = 0; index < approvers.length; index++) {
    apply(setAdd, keys, [approverTargetKey(approvers[index]!)]);
  }
  return keys;
}

function approverKeys(approvers: readonly ApproverTarget[]): string[] {
  const keys: string[] = [];
  for (let index = 0; index < approvers.length; index++) {
    keys[keys.length] = approverTargetKey(approvers[index]!);
  }
  return keys;
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a > b ? a : b;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a < b ? a : b;
}

/** The policy's own fields alone. */
function ownPolicy(policy: ToolApprovalPolicy): ToolApprovalPolicy {
  return objectAssign(objectCreate(null), policy);
}

/**
 * @internal One policy for a call two gates guard: an outer host definition and the gated tool it
 * runs. Each strictness wins (the shorter step-up, the shorter wait and only the approvers both
 * name), so asking once under it satisfies both and the inner gate never opens a second request.
 * An escalation adds only people both gates let decide by then, at the later of their times. The
 * outer summary is shown.
 */
export function combineToolApprovalPolicies(
  outerPolicy: ToolApprovalPolicy,
  innerPolicy: ToolApprovalPolicy,
): ToolApprovalPolicy {
  const outer = ownPolicy(outerPolicy);
  const inner = ownPolicy(innerPolicy);
  const stepUpSeconds = minDefined(outer.stepUpSeconds, inner.stepUpSeconds);
  const expiresInSeconds = minDefined(outer.expiresInSeconds, inner.expiresInSeconds);
  const quorum = maxDefined(outer.quorum, inner.quorum);
  const summary = outer.summary ?? inner.summary;
  const approvers = intersectApprovers(outer.approvers, inner.approvers);
  const escalation = combineEscalations(outer, inner, approvers, expiresInSeconds);
  return objectFreeze({
    ...(approvers === undefined ? {} : { approvers }),
    ...(quorum === undefined ? {} : { quorum }),
    ...(stepUpSeconds === undefined ? {} : { stepUpSeconds }),
    ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    ...(escalation === undefined ? {} : { escalation }),
    ...(summary === undefined ? {} : { summary }),
  });
}

/** Everyone a gate lets decide once its escalation came; undefined when it names nobody, so anyone may. */
function eventualApprovers(policy: ToolApprovalPolicy): readonly ApproverTarget[] | undefined {
  if (policy.approvers === undefined || policy.escalation === undefined) return policy.approvers;
  const eventual: ApproverTarget[] = [];
  for (let index = 0; index < policy.approvers.length; index++) {
    eventual[eventual.length] = policy.approvers[index]!;
  }
  for (let index = 0; index < policy.escalation.approvers.length; index++) {
    eventual[eventual.length] = policy.escalation.approvers[index]!;
  }
  return eventual;
}

/**
 * The escalation of a call two gates guard. Escalating only adds approvers, so it adds only people both gates let
 * decide once their escalations came, and comes when the later of them does. None when it would add nobody, add
 * more than one tool may name, or come only once the combined wait is over.
 */
function combineEscalations(
  outer: ToolApprovalPolicy,
  inner: ToolApprovalPolicy,
  approvers: readonly ApproverTarget[] | undefined,
  expiresInSeconds: number | undefined,
): ToolApprovalEscalation | undefined {
  if (outer.escalation === undefined && inner.escalation === undefined) return undefined;
  if (approvers === undefined || approvers.length === 0) return undefined;
  const eventual = intersectApprovers(eventualApprovers(outer), eventualApprovers(inner));
  if (eventual === undefined) return undefined;
  const already = approverKeySet(approvers);
  const added: ApproverTarget[] = [];
  for (let index = 0; index < eventual.length; index++) {
    const key = approverTargetKey(eventual[index]!);
    if (apply(setHas, already, [key])) continue;
    apply(setAdd, already, [key]);
    added[added.length] = eventual[index]!;
  }
  if (added.length === 0 || added.length > MAX_TOOL_APPROVERS) return undefined;
  const afterSeconds = maxDefined(outer.escalation?.afterSeconds, inner.escalation?.afterSeconds)!;
  if (afterSeconds >= (expiresInSeconds ?? DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS)) {
    return undefined;
  }
  return objectFreeze({ afterSeconds, approvers: objectFreeze(added) });
}

/**
 * @internal Record that `receiver` carries an approved call, so a gated execute it reaches with the
 * same name and arguments, under a policy no stricter, does not ask a second time. Revoke it once
 * the call settles.
 */
export function grantToolCallApproval(
  receiver: ToolCallReceiver,
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
): void {
  grantedToolCalls.set(receiver, grantOf(toolName, policy, input));
}

/**
 * @internal A gate that answers, once and without asking, the first request for this exact call (same name and
 * arguments) under a policy `policy` covers, because that call was already approved under `policy`. Every other
 * request goes to `gate`. It lets an approval given where the agent loop runs cover the tool's own ask when the
 * tool runs elsewhere, such as in a project sandbox.
 */
export function coverToolApprovalGate(
  gate: ToolApprovalGate,
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
): ToolApprovalGate {
  const covered: { grant?: GrantedToolCall } = { grant: grantOf(toolName, policy, input) };
  const covering: ToolApprovalGate = (request, signal) => {
    const grant = covered.grant;
    covered.grant = undefined;
    if (
      grant !== undefined && request.toolName === grant.toolName &&
      grantCovers(grant, request.policy) && privateJsonStringify(request.input) === grant.input
    ) {
      return Promise.resolve({ approved: true, outcome: "approved" as const });
    }
    return gate(request, signal);
  };
  coveredCalls.set(covering, covered);
  return covering;
}

/** The unused approval each covering gate still carries. */
const coveredCalls = createPrivateWeakStore<ToolApprovalGate, { grant?: GrantedToolCall }>();

/**
 * @internal The host itself completed an approved call's arguments, from `before` to `after`, before the tool's source
 * asks. The approval `gate` carries for exactly `before` then covers `after`, so the same call is not asked twice.
 */
export function carryCoveredToolCall(
  gate: unknown,
  toolName: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): void {
  if (typeof gate !== "function") return;
  const covered = coveredCalls.get(gate as ToolApprovalGate);
  const grant = covered?.grant;
  if (grant?.toolName !== toolName || grant.input !== privateJsonStringify(before)) return;
  covered!.grant = { ...grant, input: privateJsonStringify(after)! };
}

/** @internal Withdraw an approval recorded with `grantToolCallApproval`. */
export function revokeToolCallApproval(receiver: ToolCallReceiver): void {
  grantedToolCalls.set(receiver, undefined);
}

/**
 * @internal Ask for a gated call's approval, unless the receiver already carries an approval of
 * this exact call (same name and arguments) under a policy at least as strict. That approval is
 * used once.
 */
export async function askToolCallApproval(
  receiver: unknown,
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  originSource?: ToolApprovalOriginSource,
): Promise<ToolApprovalRefusal | undefined> {
  if (receiver !== null && (typeof receiver === "object" || typeof receiver === "function")) {
    const granted = grantedToolCalls.get(receiver as ToolCallReceiver);
    if (granted !== undefined) {
      revokeToolCallApproval(receiver as ToolCallReceiver);
      if (
        granted.toolName === toolName && grantCovers(granted, policy) &&
        granted.input === privateJsonStringify(input)
      ) {
        return undefined;
      }
    }
  }
  return await requireToolApproval(toolName, policy, input, context, originSource);
}
