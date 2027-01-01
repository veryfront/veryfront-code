import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import type { AgentConfig } from "../types.ts";
import type { StreamingToolCall, StreamingToolResult } from "./chat-stream-handler.ts";
import {
  getProviderReplayInvokeAgentToolCallsSchema,
  type ProviderReplayInvokeAgentToolCall,
  type ProviderReplayInvokeAgentToolName,
} from "./runtime-tool-config.ts";
import type { RuntimeGenerateTextResult, RuntimeGenerateToolResult } from "./runtime-tool-types.ts";
import {
  applySkillDelegationOverridesToToolInput,
  isInvokeAgentToolName,
  type SkillDelegationOverrides,
} from "./skill-delegation-overrides.ts";
import { isLoadSkillToolName } from "./skill-policy-enforcement.ts";
import type { ToolExposurePlan } from "./tool-exposure.ts";
import { resolveConfiguredTool } from "./tool-helpers.ts";
import { materializeStreamedToolCall } from "./tool-result-continuation.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicArraySome = Array.prototype.some;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicSetHas = Set.prototype.has;
const ObjectHasOwn = Object.hasOwn;

function intrinsicArraySome<T>(values: readonly T[], predicate: (value: T) => unknown): boolean {
  return IntrinsicReflectApply(IntrinsicArraySome, values, [predicate]) as boolean;
}

export type ProviderReplayDelegationArgsContext = {
  activeSkillDelegationOverrides: SkillDelegationOverrides | undefined;
  toolsConfig: AgentConfig["tools"];
  agentId: string;
  hasToolReplacements: boolean;
};

function applyProviderReplayDelegationOverrides(
  toolName: string,
  args: Record<string, unknown>,
  context: ProviderReplayDelegationArgsContext,
): Record<string, unknown> {
  if (!isInvokeAgentToolName(toolName)) return args;
  return applySkillDelegationOverridesToToolInput(
    toolName,
    args,
    context.hasToolReplacements ? undefined : context.activeSkillDelegationOverrides,
    context.hasToolReplacements
      ? undefined
      : resolveConfiguredTool(context.toolsConfig, toolName, { agentId: context.agentId }) ??
        undefined,
  );
}

export function collectGeneratedParallelInvokeAgentToolCalls(
  toolCalls: RuntimeGenerateTextResult["toolCalls"],
  toolResults: ReadonlyMap<string, RuntimeGenerateToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
  plan: ToolExposurePlan,
  delegationArgsContext: ProviderReplayDelegationArgsContext,
): ProviderReplayInvokeAgentToolCall[] | undefined {
  const calls: ProviderReplayInvokeAgentToolCall[] = [];
  if (!toolCalls) return undefined;
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    const toolCall = toolCalls[index];
    if (
      !toolCall ||
      !IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.toolName as ProviderReplayInvokeAgentToolName,
      ]) ||
      !isToolVisibleForStep(toolCall.toolName, plan) ||
      (!delegationArgsContext.hasToolReplacements && toolResults.has(toolCall.toolCallId)) ||
      !toolCall.input || typeof toolCall.input !== "object" || ArrayIsArray(toolCall.input)
    ) {
      continue;
    }
    const effectiveArgs = applyProviderReplayDelegationOverrides(
      toolCall.toolName,
      toolCall.input as Record<string, unknown>,
      delegationArgsContext,
    );
    pushPrivateArray(calls, {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName as ProviderReplayInvokeAgentToolName,
      toolArgsJson: privateJsonStringify(effectiveArgs),
    });
  }
  return calls.length >= 2 ? getProviderReplayInvokeAgentToolCallsSchema().parse(calls) : undefined;
}

export function collectStreamedParallelInvokeAgentToolCalls(
  toolCalls: readonly StreamingToolCall[],
  toolResults: ReadonlyMap<string, StreamingToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
  shouldContinue: boolean,
  plan: ToolExposurePlan,
  delegationArgsContext: ProviderReplayDelegationArgsContext,
): ProviderReplayInvokeAgentToolCall[] | undefined {
  if (!shouldContinue) return undefined;
  const calls: ProviderReplayInvokeAgentToolCall[] = [];
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    const toolCall = toolCalls[index];
    if (
      !toolCall || toolCall.inputAvailable !== true || toolCall.providerExecuted === true ||
      !isToolVisibleForStep(toolCall.name, plan) ||
      toolResults.has(toolCall.id) ||
      !IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.name as ProviderReplayInvokeAgentToolName,
      ])
    ) {
      continue;
    }
    const materialized = materializeStreamedToolCall(toolCall);
    if (materialized.kind !== "complete") continue;
    const args = "args" in materialized.part ? materialized.part.args : {};
    const effectiveArgs = applyProviderReplayDelegationOverrides(
      toolCall.name,
      args,
      delegationArgsContext,
    );
    pushPrivateArray(calls, {
      toolCallId: toolCall.id,
      toolName: toolCall.name as ProviderReplayInvokeAgentToolName,
      toolArgsJson: privateJsonStringify(effectiveArgs),
    });
  }
  return calls.length >= 2 ? getProviderReplayInvokeAgentToolCallsSchema().parse(calls) : undefined;
}

export type SameTurnSkillDelegationOrder = "prefix" | "interleaved" | undefined;

type SameTurnCallKind = "skip" | "skill" | "delegation" | "other";

interface SameTurnOrderState {
  sawDelegation: boolean;
  sawSkillAfterDelegation: boolean;
  sawSkillBeforeDelegation: boolean;
  sawOtherToolBeforeDelegation: boolean;
}

/** Record one call in the turn; true once a skill load sits between delegations. */
function foldSameTurnCall(state: SameTurnOrderState, kind: SameTurnCallKind): boolean {
  if (kind === "skill") {
    if (state.sawDelegation) state.sawSkillAfterDelegation = true;
    else state.sawSkillBeforeDelegation = true;
  } else if (kind === "delegation") {
    if (state.sawSkillAfterDelegation) return true;
    state.sawDelegation = true;
  } else if (kind === "other" && !state.sawDelegation) {
    state.sawOtherToolBeforeDelegation = true;
  }
  return false;
}

function sameTurnSkillDelegationOrder<T>(
  toolCalls: readonly T[],
  classify: (toolCall: T) => SameTurnCallKind,
): SameTurnSkillDelegationOrder {
  const state: SameTurnOrderState = {
    sawDelegation: false,
    sawSkillAfterDelegation: false,
    sawSkillBeforeDelegation: false,
    sawOtherToolBeforeDelegation: false,
  };
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    if (foldSameTurnCall(state, classify(toolCalls[index]!))) return "interleaved";
  }
  if (!state.sawSkillBeforeDelegation || !state.sawDelegation) return undefined;
  // A deferred boundary holds every forwarded tool end, so another tool that
  // runs before the delegations (for example one that waits on the host)
  // could never complete. Keep that turn on the sequential path.
  return state.sawOtherToolBeforeDelegation ? "interleaved" : "prefix";
}

function isAllowedDelegation(
  toolName: string,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
): boolean {
  return IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
    toolName as ProviderReplayInvokeAgentToolName,
  ]) as boolean;
}

export function generatedSameTurnSkillDelegationOrder(
  toolCalls: RuntimeGenerateTextResult["toolCalls"],
  toolResults: ReadonlyMap<string, RuntimeGenerateToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
): SameTurnSkillDelegationOrder {
  return sameTurnSkillDelegationOrder(toolCalls ?? [], (toolCall) => {
    if (toolResults.has(toolCall.toolCallId)) return "skip";
    if (isLoadSkillToolName(toolCall.toolName)) return "skill";
    return isAllowedDelegation(toolCall.toolName, allowedToolNames) ? "delegation" : "other";
  });
}

export function streamedSameTurnSkillDelegationOrder(
  toolCalls: readonly StreamingToolCall[],
  toolResults: ReadonlyMap<string, StreamingToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
): SameTurnSkillDelegationOrder {
  return sameTurnSkillDelegationOrder(toolCalls, (toolCall) => {
    if (toolCall.inputAvailable !== true) return "skip";
    // Execution folds a streamed load_skill result in call order, so a completed
    // skill call still orders its overrides relative to the delegations.
    if (isLoadSkillToolName(toolCall.name)) return "skill";
    if (toolCall.providerExecuted === true || toolResults.has(toolCall.id)) return "skip";
    return isAllowedDelegation(toolCall.name, allowedToolNames) ? "delegation" : "other";
  });
}

export function isToolVisibleForStep(toolName: string, plan: ToolExposurePlan): boolean {
  return intrinsicArraySome(plan.visible, (tool) => tool.name === toolName);
}
