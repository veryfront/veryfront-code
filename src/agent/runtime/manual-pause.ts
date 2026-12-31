import type { TrustedSkillLoadResultRef } from "./skill-policy-enforcement.ts";
import type { SkillDelegationOverrides } from "./skill-delegation-overrides.ts";
import type { SavedPermanentToolFailure } from "./permanent-tool-failures.ts";
import {
  isValidRuntimeSkillModel,
  MAX_RUNTIME_SKILL_MODEL_LENGTH,
  MAX_RUNTIME_SKILL_STEPS,
  MAX_RUNTIME_SKILL_THINKING_TOKENS,
} from "./skill-metadata.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import { snapshotBoundedParsedJsonValue } from "#veryfront/schemas/json-value.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { getToolCallSchema } from "../schemas/index.ts";
import type { Message, ToolCall } from "../types.ts";
import type { RuntimeGenerateUsage } from "./runtime-tool-types.ts";

/** Private continuation at a settled model/tool boundary, never agent configuration. */
export interface AgentPauseCheckpoint {
  version: 1;
  nextStep: number;
  messages: Message[];
  toolCalls: ToolCall[];
  usage: RuntimeGenerateUsage & {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  latestAssistantText: string;
  completed: boolean;
  finishReason?: string;
  recoveredEmptyResponse: boolean;
  startupSkillLoaded?: boolean;
  /** The user turn's first model call has not run yet (search-first still applies). */
  searchFirstPending?: boolean;
  recoveredInterruptedLocalToolBatch: boolean;
  resumeToolCallExecuted?: boolean;
  agentWriteFinalResponseToolGuardEnabled?: boolean;
  interruptedLocalToolBatchRecoveryStep?: number;
  interruptedLocalToolBatchRecoveryText?: string;
  runtimeGeneratedMessageIds?: string[];
  providerMetadata?: { messageId: string; metadata: Record<string, unknown> }[];
  hasSubmittedFormInput?: boolean;
  activeSkillDelegationOverrides?: SkillDelegationOverrides;
  /** Skill load results that were runtime-trusted when the checkpoint was written. */
  trustedSkillLoadResultIds?: string[];
  trustedSkillLoadResultRefs?: TrustedSkillLoadResultRef[];
  toolExposureCheckpoint?: { version: 1 | 2; loadedToolNames: string[] };
  /** Tools that failed for good in the run; they stay refused after the resume. */
  permanentToolFailures?: SavedPermanentToolFailure[];
}

export interface AgentManualPause {
  load(): Promise<unknown>;
  /** Check whether a pause is requested before snapshotting a bounded continuation. */
  requested?(): Promise<boolean>;
  acknowledge(checkpoint: AgentPauseCheckpoint): Promise<boolean>;
  /** Report original paused-turn persistence to the private settlement owner. */
  persisted?(succeeded: boolean): void;
  /** Retire an oversized resumed continuation only when no pause is requested. */
  release?(): Promise<boolean>;
  /**
   * Refuse a requested pause whose continuation is over the stored bound. True when the
   * control plane withdrew the request and the agent continues; false falls back to `release`.
   */
  refuse?(continuationBytes: number): Promise<boolean>;
}

/** The largest continuation a pause boundary stores. */
export const MAX_AGENT_PAUSE_CHECKPOINT_BYTES = 2 * 1024 * 1024;

/** UTF-8 size of a continuation as it would be stored, or undefined when it cannot be encoded. */
export function measureAgentPauseContinuationBytes(value: unknown): number | undefined {
  try {
    const encoded = privateJsonStringify(value);
    return encoded === undefined ? undefined : utf8ByteLength(encoded);
  } catch {
    return undefined;
  }
}

export const getAgentPauseCheckpointSchema = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    nextStep: v.number().int().nonnegative().max(9_007_199_254_740_991),
    // Provider blocks and runtime-generated message metadata must survive unchanged.
    messages: v.array(
      v.object({
        id: v.string().min(1),
        role: v.enum(["user", "assistant", "system", "tool"] as const),
        parts: v.array(v.record(v.string(), getJsonValueSchema())),
      }).passthrough(),
    ),
    toolCalls: v.array(getToolCallSchema()),
    usage: v.object({
      promptTokens: v.number().nonnegative().refine(Number.isFinite),
      completionTokens: v.number().nonnegative().refine(Number.isFinite),
      totalTokens: v.number().nonnegative().refine(Number.isFinite),
      inputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      outputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      reasoningTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      cachedInputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      cacheReadInputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      cacheCreationInputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      cacheCreation1hInputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      billableInputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      billableOutputTokens: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** Internal provider cost in USD, not a customer charge. Report usage with `costCredits`. */
      costUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** Internal provider input cost in USD. Report usage with `costCredits`. */
      providerInputCostUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** Internal provider output cost in USD. Report usage with `costCredits`. */
      providerOutputCostUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** Internal provider cost in USD. Report usage with `costCredits`. */
      providerCostUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** @deprecated No longer populated. Report usage with `costCredits`. */
      veryfrontInputChargeUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** @deprecated No longer populated. Report usage with `costCredits`. */
      veryfrontOutputChargeUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** @deprecated No longer populated. Report usage with `costCredits`. */
      veryfrontChargeUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      /** @deprecated No longer populated. Report usage with `costCredits`. */
      veryfrontBilledUsd: v.number().nonnegative().refine(Number.isFinite).optional(),
      costCredits: v.number().nonnegative().refine(Number.isFinite).optional(),
      costSource: v.enum(["gateway", "missing", "partial"] as const).optional(),
      billingMode: v.enum(["direct", "deferred"] as const).optional(),
      usageCaptureStatus: v.enum(["complete", "partial", "missing"] as const).optional(),
    }).strict(),
    latestAssistantText: v.string(),
    completed: v.boolean(),
    finishReason: v.string().optional(),
    recoveredEmptyResponse: v.boolean(),
    startupSkillLoaded: v.boolean().optional(),
    searchFirstPending: v.boolean().optional(),
    recoveredInterruptedLocalToolBatch: v.boolean(),
    resumeToolCallExecuted: v.boolean().optional(),
    agentWriteFinalResponseToolGuardEnabled: v.boolean().optional(),
    interruptedLocalToolBatchRecoveryStep: v.number().int().nonnegative().optional(),
    interruptedLocalToolBatchRecoveryText: v.string().optional(),
    runtimeGeneratedMessageIds: v.array(v.string().min(1)).optional(),
    providerMetadata: v.array(
      v.object({
        messageId: v.string().min(1),
        metadata: v.record(v.string(), getJsonValueSchema()),
      }).strict(),
    ).optional(),
    hasSubmittedFormInput: v.boolean().optional(),
    activeSkillDelegationOverrides: v.object({
      model: v.string().max(MAX_RUNTIME_SKILL_MODEL_LENGTH).refine(isValidRuntimeSkillModel)
        .optional(),
      thinking: v.union([
        v.literal(false),
        v.number().int().positive().max(MAX_RUNTIME_SKILL_THINKING_TOKENS),
      ]).optional(),
      maxSteps: v.number().int().positive().max(MAX_RUNTIME_SKILL_STEPS).optional(),
    }).strict().optional(),
    trustedSkillLoadResultIds: v.array(v.string().min(1)).optional(),
    trustedSkillLoadResultRefs: v.array(
      v.object({
        messageIndex: v.number().int().nonnegative(),
        messageId: v.string().min(1),
        partIndex: v.number().int().nonnegative(),
        toolCallId: v.string().min(1),
      }).strict(),
    ).optional(),
    toolExposureCheckpoint: v.object({
      version: v.union([v.literal(1), v.literal(2)]),
      loadedToolNames: v.array(v.string().min(1)),
    }).strict().optional(),
    permanentToolFailures: v.array(
      v.object({
        key: v.string().min(1),
        toolName: v.string().min(1),
        message: v.string(),
      }).strict(),
    ).optional(),
  }).strict()
);

export function parseAgentPauseCheckpoint(value: unknown): AgentPauseCheckpoint {
  const encoded = privateJsonStringify(value);
  const maxBytes = MAX_AGENT_PAUSE_CHECKPOINT_BYTES;
  if (encoded === undefined || utf8ByteLength(encoded) > maxBytes) {
    throw new TypeError("Invalid agent pause checkpoint");
  }
  const snapshot = snapshotBoundedParsedJsonValue(privateJsonParse(encoded), maxBytes);
  if (!snapshot.success) throw new TypeError("Invalid agent pause checkpoint");
  return getAgentPauseCheckpointSchema().parse(snapshot.value) as AgentPauseCheckpoint;
}

const paused = new WeakSet<object>();
const add = WeakSet.prototype.add;
const has = WeakSet.prototype.has;
const apply = Reflect.apply;

export function agentManualPauseBoundary(): Error {
  const error = new Error("Agent reached its manual pause boundary");
  apply(add, paused, [error]);
  return error;
}

export function isAgentManualPauseBoundary(error: unknown): boolean {
  return typeof error === "object" && error !== null && apply(has, paused, [error]);
}
