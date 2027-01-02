import type { ToolCall } from "../types.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";
import { forEachPrivateArray } from "#veryfront/security/private-array.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import type { SensitiveToolInputs } from "./sensitive-tool-inputs.ts";
import {
  isProxyDirectToolDefinition,
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposurePlan,
} from "./tool-exposure.ts";
import { readToolSearchArg } from "./framework-tool-search.ts";
import { GET_TOOL_RESULT_TOOL_NAME } from "./tool-result-context-tools.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicSetHas = Set.prototype.has;

export function discoveryExecutionCall(call: ToolCall | undefined): ToolCall | undefined {
  if (call?.name !== TOOL_CALL_TOOL_NAME) return call;
  const target = readToolSearchArg(call.args, "name");
  return typeof target === "string" ? { ...call, name: target } : call;
}

export function proxyInputRecoveryError(
  name: string,
  args: Record<string, unknown>,
  plan: ToolExposurePlan,
  sensitive: SensitiveToolInputs,
  id: string,
): string | undefined {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME) return undefined;
  try {
    sensitive.exactInput(id, name, args);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

export function resolveProxyTarget(
  name: string,
  args: Record<string, unknown>,
  plan: ToolExposurePlan,
  sensitive: SensitiveToolInputs,
  id: string,
) {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME) return undefined;
  try {
    return proxyToolTarget(name, sensitive.exactInput(id, name, args), plan);
  } catch {
    return undefined;
  }
}

/** Resolve only discovered server tools, retaining the provider envelope separately. */
function proxyToolTarget(name: string, args: Record<string, unknown>, plan: ToolExposurePlan) {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME || isProxyWithoutHooks(args)) return undefined;
  const target = readToolSearchArg(args, "name");
  const input = readToolSearchArg(args, "input");
  if (
    typeof target !== "string" || !input || typeof input !== "object" || ArrayIsArray(input) ||
    isProxyWithoutHooks(input)
  ) return undefined;
  if (
    target === TOOL_CALL_TOOL_NAME || target === TOOL_SEARCH_TOOL_NAME ||
    target === GET_TOOL_RESULT_TOOL_NAME
  ) return undefined;
  let definition: ToolDefinition | undefined;
  forEachPrivateArray(plan.authorized, (tool) => {
    if (tool.name === target) definition = tool;
  });
  if (
    !definition || isRuntimeProviderSchemaHiddenTool(definition) ||
    isProxyDirectToolDefinition(definition)
  ) return undefined;
  if (
    !(plan.bootstrapToolNames &&
      IntrinsicReflectApply(IntrinsicSetHas, plan.bootstrapToolNames, [target])) &&
    !IntrinsicReflectApply(IntrinsicSetHas, plan.loadedToolNames, [target])
  ) return undefined;
  return { name: target, input: input as Record<string, unknown>, definition };
}
