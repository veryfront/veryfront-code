import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  createSearchKnowledgeTool,
  normalizedProjectKnowledgeScopeGrantsAnyPath,
  normalizeProjectKnowledgeScopeSelector,
} from "#veryfront/knowledge/index.ts";
import { claimFrameworkKnowledgeMarker } from "#veryfront/knowledge/hosted-source-scope.ts";
import type { AgentConfig } from "../types.ts";
import type { RemoteToolSource, Tool } from "#veryfront/tool";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { somePrivateArray } from "#veryfront/security/private-array.ts";

const ObjectHasOwn = Object.hasOwn;

const markFrameworkKnowledgeOptions = claimFrameworkKnowledgeMarker();
const agentKnowledgeSources = createPrivateWeakStore<RemoteToolSource, true>();
const agentKnowledgeTools = createPrivateWeakStore<object, true>();

/** @internal Mark a source as the framework-owned scoped knowledge capability. */
function markAgentKnowledgeSource(source: RemoteToolSource): RemoteToolSource {
  agentKnowledgeSources.set(source, true);
  return markTrustedPlatformSource(source);
}

/** @internal Mark a tool as the framework-owned scoped knowledge capability. */
function markAgentKnowledgeTool(tool: Tool): Tool {
  agentKnowledgeTools.set(tool, true);
  return markTrustedHostToolProvenance(tool);
}

/** @internal Check framework knowledge ownership without trusting a source id. */
export function isAgentKnowledgeSource(source: RemoteToolSource): boolean {
  return agentKnowledgeSources.get(source) === true;
}

/** @internal Check framework knowledge tool ownership without trusting a tool id. */
export function isAgentKnowledgeTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null &&
    agentKnowledgeTools.get(tool) === true;
}

/** @internal Preserve framework knowledge ownership through host-created wrappers. */
export function inheritAgentKnowledgeSource(
  source: RemoteToolSource,
  wrapper: RemoteToolSource,
): RemoteToolSource {
  return isAgentKnowledgeSource(source) ? markAgentKnowledgeSource(wrapper) : wrapper;
}

/** Whether authored knowledge grants enable the framework retrieval capability. */
export function isKnowledgeEnabled(selector: AgentConfig["knowledge"]): boolean {
  if (selector === undefined) return false;
  return normalizedProjectKnowledgeScopeGrantsAnyPath(
    normalizeProjectKnowledgeScopeSelector(selector),
  );
}

/**
 * Build a run-scoped capability without registering it in a shared catalog.
 *
 * `agentId` names the agent in a knowledge scope error; pass the resolved id
 * when the caller generated one for a config that omits it.
 */
export function createAgentKnowledgeTool(config: AgentConfig, agentId = config.id) {
  if (!isKnowledgeEnabled(config.knowledge)) return undefined;
  return markAgentKnowledgeTool(
    createSearchKnowledgeTool(
      markFrameworkKnowledgeOptions({
        id: "veryfront__search_knowledge",
        scope: config.knowledge,
        agentId,
      }),
    ),
  );
}

/** Preserve tools:true discovery while adding the agent's own knowledge capability. */
export function createAgentKnowledgeSource(
  config: AgentConfig,
  agentId = config.id,
): RemoteToolSource | undefined {
  if (config.tools !== true) return undefined;
  const knowledgeTool = createAgentKnowledgeTool(config, agentId);
  if (!knowledgeTool) return undefined;
  return markAgentKnowledgeSource({
    id: "framework-knowledge",
    async listTools() {
      return [toolToProviderDefinition(knowledgeTool)];
    },
    executeTool(name, input, context) {
      if (name !== knowledgeTool.id) throw new Error("Unknown framework knowledge tool");
      return Promise.resolve(knowledgeTool.execute(input, context));
    },
  });
}

const AGENT_KNOWLEDGE_TOOL_NAME = "veryfront__search_knowledge";

/**
 * @internal The framework knowledge search name when the agent's own catalog
 * carries it by provenance: the scoped local tool the factory adds to a tool
 * record, or the framework knowledge source behind `tools: true`. A project
 * tool or remote source using the same name never qualifies.
 */
export function resolveTrustedKnowledgeToolName(
  tools: AgentConfig["tools"],
  remoteToolSources: readonly RemoteToolSource[] | undefined,
): typeof AGENT_KNOWLEDGE_TOOL_NAME | undefined {
  if (
    typeof tools === "object" && tools !== null &&
    ObjectHasOwn(tools, AGENT_KNOWLEDGE_TOOL_NAME) &&
    isAgentKnowledgeTool((tools as Record<string, unknown>)[AGENT_KNOWLEDGE_TOOL_NAME])
  ) {
    return AGENT_KNOWLEDGE_TOOL_NAME;
  }
  if (
    remoteToolSources !== undefined && somePrivateArray(remoteToolSources, isAgentKnowledgeSource)
  ) {
    return AGENT_KNOWLEDGE_TOOL_NAME;
  }
  return undefined;
}
