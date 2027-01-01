import { mapPrivateArray, pushPrivateArray } from "#veryfront/security/private-array.ts";
import type { ToolDefinition } from "#veryfront/tool";
import type { AgentConfig } from "../types.ts";
import type { ToolExposurePlan } from "./tool-exposure.ts";
import { createToolResultContext, type ToolResultContext } from "./tool-result-context.ts";
import {
  createToolResultReadDefinition,
  GET_TOOL_RESULT_TOOL_NAME,
} from "./tool-result-context-tools.ts";

const IntrinsicArraySome = Array.prototype.some;
const IntrinsicReflectApply = Reflect.apply;

function intrinsicArraySome<T>(values: readonly T[], predicate: (value: T) => unknown): boolean {
  return IntrinsicReflectApply(IntrinsicArraySome, values, [predicate]) as boolean;
}

function hasToolResultContextEnabled(
  config: Pick<AgentConfig, "toolResultContext">,
): boolean {
  return config.toolResultContext === true ||
    (typeof config.toolResultContext === "object" && config.toolResultContext !== null);
}

export function createActiveToolResultContext(input: {
  config: Pick<AgentConfig, "tools" | "toolResultContext">;
  hasToolReplacements?: boolean;
  supportsToolCalling?: boolean;
}): ToolResultContext | undefined {
  if (
    input.config.tools === false || input.supportsToolCalling === false ||
    input.hasToolReplacements ||
    !hasToolResultContextEnabled(input.config)
  ) {
    return undefined;
  }
  return createToolResultContext({
    limits: typeof input.config.toolResultContext === "object" &&
        input.config.toolResultContext !== null
      ? input.config.toolResultContext
      : undefined,
  });
}

function toolResultReaderHasNameConflict(plan: ToolExposurePlan): boolean {
  return intrinsicArraySome(plan.authorized, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME) ||
    intrinsicArraySome(plan.visible, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME) ||
    intrinsicArraySome(plan.deferred, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME);
}

export function canExposeToolResultReader(input: {
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): boolean {
  return input.context !== undefined &&
    (input.context.size > 0 || input.plan.proxy === true) &&
    !toolResultReaderHasNameConflict(input.plan);
}

export function assertToolResultReaderNameAvailable(input: {
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): void {
  if (input.context === undefined || !toolResultReaderHasNameConflict(input.plan)) {
    return;
  }
  throw new Error(toolResultReaderUnavailableError());
}

export function withToolResultReaderTool(
  tools: readonly ToolDefinition[],
  exposeReader: boolean,
): ToolDefinition[] {
  const visible = mapPrivateArray(tools, (tool) => tool);
  if (exposeReader) pushPrivateArray(visible, createToolResultReadDefinition());
  return visible;
}

// Reserve the reader's slot whenever references can be created: a result
// produced later in the step still makes the reader required at conversion.
export function getToolResultReaderReservedSlots(context: ToolResultContext | undefined): number {
  return context === undefined ? 0 : 1;
}

/** Names provider schema capping must keep: the result reader and authored startup tools. */
export function getRequiredRuntimeToolNames(
  exposeReader: boolean,
  bootstrapToolNames: readonly string[],
): readonly string[] | undefined {
  const reader = exposeReader ? [GET_TOOL_RESULT_TOOL_NAME] : undefined;
  if (bootstrapToolNames.length === 0) return reader;
  return reader === undefined ? bootstrapToolNames : [...reader, ...bootstrapToolNames];
}

export function shouldHandleToolResultRead(input: {
  toolName: string;
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): boolean {
  return input.toolName === GET_TOOL_RESULT_TOOL_NAME &&
    input.context !== undefined &&
    input.context.size > 0 &&
    !toolResultReaderHasNameConflict(input.plan);
}

export function shouldBlockToolResultReadName(input: {
  toolName: string;
  context: ToolResultContext | undefined;
}): boolean {
  return input.toolName === GET_TOOL_RESULT_TOOL_NAME &&
    input.context !== undefined &&
    input.context.size > 0;
}

export function toolResultReaderUnavailableError(): string {
  return `Tool "${GET_TOOL_RESULT_TOOL_NAME}" is reserved for framework tool-result references but cannot be used because another tool with that name is in scope`;
}
