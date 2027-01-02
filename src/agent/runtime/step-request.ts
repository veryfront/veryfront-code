import type { AgentConfig, AgentSystem, Message } from "../types.ts";
import type { ModelRuntime } from "#veryfront/provider";
import { filterPrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { isLocalModelRuntime } from "#veryfront/provider/runtime-inspection.ts";
import {
  readVeryfrontCloudModelFacts,
  type VeryfrontCloudSurfaceId,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { getRuntimeToolSchemaTarget } from "./runtime-tool-config.ts";
import { convertToTextGenerationRuntimeRequestMessages } from "./text-generation-runtime-message-converter.ts";
import { convertToolsToRuntimeTools } from "./model-tool-converter.ts";
import {
  canExposeToolResultReader,
  getRequiredRuntimeToolNames,
  withToolResultReaderTool,
} from "./tool-result-reader-exposure.ts";
import { withIntegrationToolDiscoveryStatus } from "./agent-runtime-step.ts";
import { withAgentRunRuntimeContext } from "./run-runtime-context.ts";
import {
  type DeferredToolSummary,
  flattenSystemInstructions,
  hasRuntimeToolInventory,
  withDeferredToolGroups,
  withRuntimeToolInventory,
} from "./tool-inventory.ts";
import { withRestoredProxyTools } from "./tool-proxy-guidance.ts";
import {
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposurePlan,
} from "./tool-exposure.ts";
import type { ToolResultContext } from "./tool-result-context.ts";
import { startupModelTools } from "./startup-model-tools.ts";

const IntrinsicArrayFilter = Array.prototype.filter;
const IntrinsicSet = Set;
const IntrinsicSetAdd = Set.prototype.add;
const IntrinsicSetHas = Set.prototype.has;
const IntrinsicReflectApply = Reflect.apply;
const ObjectHasOwn = Object.hasOwn;
const ObjectKeys = Object.keys;

function collectVisibleToolNames(tools: readonly { name: string }[]): Set<string> {
  const names = new IntrinsicSet<string>();
  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index];
    if (tool !== undefined) IntrinsicReflectApply(IntrinsicSetAdd, names, [tool.name]);
  }
  return names;
}

function filterVisibleProviderTools(
  providerTools: readonly string[],
  visibleToolNames: ReadonlySet<string>,
): string[] {
  return IntrinsicReflectApply(IntrinsicArrayFilter, providerTools, [
    (toolName: string) =>
      IntrinsicReflectApply(IntrinsicSetHas, visibleToolNames, [toolName]) as boolean,
  ]) as string[];
}
/**
 * The model and wire surface whose provider tool rules apply this step. A
 * built Veryfront Cloud model's own facts win; a model runtime without them
 * (an executor proxy) uses the target trusted preparation resolved only for
 * the same effective model. Per-request overrides keep their own provider rules.
 */
export function resolveStepToolSchemaOptions(
  config: AgentConfig,
  languageModel: ModelRuntime,
  effectiveModel: string,
): { toolSchemaModel?: string; wireSurface?: VeryfrontCloudSurfaceId } {
  const surface = readVeryfrontCloudModelFacts(languageModel)?.surface;
  if (surface !== undefined) return { wireSurface: surface };
  const target = getRuntimeToolSchemaTarget(config);
  if (target?.model === undefined || target.model !== effectiveModel) return {};
  return target.wireSurface === undefined
    ? { toolSchemaModel: target.model }
    : { toolSchemaModel: target.model, wireSurface: target.wireSurface };
}

type RuntimeStepRequestInput = {
  messages: Message[];
  plan: ToolExposurePlan;
  toolResultContext: ToolResultContext | undefined;
  supportsToolCalling: boolean;
  agentWriteFinalResponseToolGuardEnabled: boolean;
  providerTools: Parameters<typeof filterVisibleProviderTools>[0];
  model: string;
  languageModel: ModelRuntime;
  /** Provider tool-schema rules for this step's model and wire surface. */
  toolSchemaOptions: ReturnType<typeof resolveStepToolSchemaOptions>;
  broadCatalog: boolean;
  baseSystemPrompt: Parameters<typeof synchronizeRuntimeToolInventory>[0];
  integrationToolDiscovery: Parameters<typeof withIntegrationToolDiscoveryStatus>[1];
  runRuntimeContext: Parameters<typeof withAgentRunRuntimeContext>[1];
  /** Authored startup tools provider schema capping must keep. */
  bootstrapToolNames: readonly string[];
};

/** Assemble the exact provider request one model step would send for a plan and messages. */
export function assembleRuntimeStepRequest(input: RuntimeStepRequestInput) {
  const exposeToolResultReader = canExposeToolResultReader({
    plan: input.plan,
    context: input.toolResultContext,
  });
  const tools = withToolResultReaderTool(input.plan.visible, exposeToolResultReader);
  const visibleToolNames = collectVisibleToolNames(tools);
  const stepProviderTools = input.supportsToolCalling &&
      !input.agentWriteFinalResponseToolGuardEnabled
    ? filterVisibleProviderTools(input.providerTools, visibleToolNames)
    : [];
  const modelTools = startupModelTools(tools, input.plan.bootstrapToolNames);
  const runtimeTools = convertToolsToRuntimeTools(modelTools, {
    model: input.model,
    ...input.toolSchemaOptions,
    providerTools: stepProviderTools,
    requiredToolNames: getRequiredRuntimeToolNames(
      exposeToolResultReader,
      input.bootstrapToolNames,
    ),
  });
  const deferred = input.agentWriteFinalResponseToolGuardEnabled
    ? filterPrivateArray(
      input.plan.deferred,
      (tool) => shouldHideProjectToolAfterAgentWriteSuccess(tool.name),
    )
    : input.plan.deferred;
  const systemPrompt = withIntegrationToolDiscoveryStatus(
    synchronizeRuntimeToolInventory(input.baseSystemPrompt, runtimeTools, deferred, {
      proxy: input.plan.proxy,
    }),
    input.integrationToolDiscovery,
  );
  // A standalone agent has no hosted inventory. Add its map to this request only
  // so the next step rebuilds it from the tools that are still deferred.
  const providerPrompt = input.broadCatalog && runtimeTools &&
      ObjectHasOwn(runtimeTools, TOOL_SEARCH_TOOL_NAME) &&
      !hasRuntimeToolInventory(input.baseSystemPrompt)
    ? withDeferredToolGroups(systemPrompt, deferred, ObjectKeys(runtimeTools), {
      proxy: input.plan.proxy,
    })
    : systemPrompt;
  return {
    tools,
    runtimeTools,
    systemPrompt,
    providerSystemPrompt: withAgentRunRuntimeContext(
      runtimeTools && ObjectHasOwn(runtimeTools, TOOL_CALL_TOOL_NAME)
        ? withRestoredProxyTools(providerPrompt, input.plan)
        : providerPrompt,
      input.runRuntimeContext,
    ),
    // A server-local runtime fetches attachments from this machine, where a
    // loopback or private-network URL resolves; only a remote provider needs
    // the URL to be reachable from the internet.
    providerMessages: convertToTextGenerationRuntimeRequestMessages(input.messages, {
      requireInternetReachableAttachments: !isLocalModelRuntime(input.languageModel),
    }),
  };
}

export const AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES = createPrivateSet([
  "create_agent",
  "update_agent",
]);

export function shouldHideProjectToolAfterAgentWriteSuccess(toolName: string): boolean {
  return AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES.has(toolName);
}

function synchronizeRuntimeToolInventory(
  systemPrompt: AgentSystem,
  runtimeTools: Record<string, unknown> | undefined,
  deferredTools: readonly DeferredToolSummary[] = [],
  options: { proxy?: boolean } = {},
): AgentSystem {
  if (!hasRuntimeToolInventory(systemPrompt)) {
    return systemPrompt;
  }
  const instructions = withRuntimeToolInventory(
    systemPrompt,
    Object.keys(runtimeTools ?? {}).sort(compareStrings),
    deferredTools,
    options,
  );
  return typeof systemPrompt === "string" ? flattenSystemInstructions(instructions) : instructions;
}
