/**
 * Tool approval (maker-checker).
 *
 * A tool declared with `approval` never runs until a person other than the one who started
 * the run approves that exact call. The host supplies the approval channel through the tool
 * execution context; without one the tool refuses to run.
 */
import { INVALID_ARGUMENT, PERMISSION_DENIED } from "#veryfront/errors";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { isContractSchema } from "#veryfront/schemas/schema-input.ts";
import type { ToolExecutionContext } from "./types.ts";
import { snapshotToolApprovalSummary } from "./approval-summary.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** How a tool asks for approval before it runs. */
export interface ToolApprovalPolicy {
  /** Require a checker who signed in within this many seconds. */
  stepUpSeconds?: number;
  /** How long the call waits for a decision. The platform default is 30 minutes. */
  expiresInSeconds?: number;
  /**
   * One line the checker reads instead of `Approve <tool>`, filled from the call's arguments:
   * `"Transfer {amount} {currency} to {recipient}"`. Each `{name}` must be a top-level argument the
   * input schema declares; one argument fills at most 60 characters. When an argument is missing or
   * not a string, finite number or boolean, the title stays `Approve <tool>` and a warning is logged.
   */
  summary?: string;
}

/** One gated call, as shown to the checker. */
export interface ToolApprovalRequest {
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  policy: ToolApprovalPolicy;
}

/** The checker's decision. */
export interface ToolApprovalDecision {
  approved: boolean;
  /** Why the call did not run: a checker denied it, nobody decided in time, or it was withdrawn. */
  outcome: "approved" | "denied" | "expired" | "withdrawn";
  checker?: { type: string; id: string };
  comment?: string;
  approvalId?: string;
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
const isArray = Array.isArray;
const isInteger = Number.isInteger;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const signalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!.get!;
const apply = Reflect.apply;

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
    if (key !== "stepUpSeconds" && key !== "expiresInSeconds" && key !== "summary") {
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
  return objectFreeze({
    ...(stepUpSeconds === undefined ? {} : { stepUpSeconds }),
    ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    ...(summary === undefined ? {} : { summary }),
  });
}

/**
 * Throws the run's cancellation reason when it was cancelled. An approved call checks it right
 * before running, so a run cancelled while (or just after) the approval was pending never runs it.
 */
export function throwIfRunCancelled(context: ToolExecutionContext | undefined): void {
  const signal = context?.abortSignal;
  if (signal && apply(signalAborted, signal, [])) throw apply(signalReason, signal, []);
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
): Promise<ToolApprovalRefusal | undefined> {
  const gate = context?.requestToolApproval;
  if (typeof gate !== "function") {
    throw PERMISSION_DENIED.create({
      detail: `Tool "${toolName}" requires approval, but this runtime has no approval channel`,
    });
  }
  const decision = await gate(
    { toolName, toolCallId: context?.toolCallId, input, policy },
    context?.abortSignal,
  );
  if (decision.approved === true && decision.outcome === "approved") return undefined;
  // A decision that contradicts itself (approved, but not "approved") fails closed as a denial, and
  // both the outcome and its message come from that one normalized value.
  const outcome = decision.outcome === "approved" ? "denied" : decision.outcome;
  return createToolApprovalRefusal(toolName, outcome, decision.comment);
}

/**
 * The refusal the model sees for a call that was not approved. The model gets words it can relay;
 * the checker's identity stays with the host's record.
 */
export function createToolApprovalRefusal(
  toolName: string,
  outcome: ToolApprovalRefusal["outcome"],
  comment?: string,
): ToolApprovalRefusal {
  return {
    status: "not_approved",
    outcome,
    tool: toolName,
    ...(comment ? { comment } : {}),
    message: refusalMessage(toolName, outcome, comment),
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

/**
 * One JSON snapshot of a gated call's arguments, read back from JSON. The checker approves this
 * value and the call runs on it, so a caller still holding the arguments cannot change them while
 * the approval is pending, and a value JSON cannot carry (-0, say) never runs as something else.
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
  return privateJsonParse(privateJsonStringify(snapshot.value)!) as Record<string, unknown>;
}

/** The one-off receiver a host runs a gated execute with; it names the call as `id`. */
type ToolCallReceiver = { readonly id?: unknown };

interface GrantedToolCall {
  toolName: string;
  stepUpSeconds: number | undefined;
  input: string;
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
function grantCovers(granted: number | undefined, policy: ToolApprovalPolicy): boolean {
  if (policy.stepUpSeconds === undefined) return true;
  return granted !== undefined && granted <= policy.stepUpSeconds;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a < b ? a : b;
}

/**
 * @internal One policy for a call two gates guard: an outer host definition and the gated tool it
 * runs. Each strictness wins (the shorter step-up and the shorter wait), so asking once under it
 * satisfies both and the inner gate never opens a second request. The outer summary is shown.
 */
export function combineToolApprovalPolicies(
  outer: ToolApprovalPolicy,
  inner: ToolApprovalPolicy,
): ToolApprovalPolicy {
  const stepUpSeconds = minDefined(outer.stepUpSeconds, inner.stepUpSeconds);
  const expiresInSeconds = minDefined(outer.expiresInSeconds, inner.expiresInSeconds);
  const summary = outer.summary ?? inner.summary;
  return objectFreeze({
    ...(stepUpSeconds === undefined ? {} : { stepUpSeconds }),
    ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    ...(summary === undefined ? {} : { summary }),
  });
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
  grantedToolCalls.set(receiver, {
    toolName,
    stepUpSeconds: policy.stepUpSeconds,
    input: privateJsonStringify(input)!,
  });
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
): Promise<ToolApprovalRefusal | undefined> {
  if (receiver !== null && (typeof receiver === "object" || typeof receiver === "function")) {
    const granted = grantedToolCalls.get(receiver as ToolCallReceiver);
    if (granted !== undefined) {
      revokeToolCallApproval(receiver as ToolCallReceiver);
      if (
        granted.toolName === toolName && grantCovers(granted.stepUpSeconds, policy) &&
        granted.input === privateJsonStringify(input)
      ) {
        return undefined;
      }
    }
  }
  return await requireToolApproval(toolName, policy, input, context);
}
