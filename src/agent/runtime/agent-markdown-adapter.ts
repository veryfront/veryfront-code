import { agent } from "../factory.ts";
import type { Agent, AgentConfig } from "../types.ts";
import type { RuntimeAgentMarkdownDefinition } from "./agent-definition.ts";
import { AGENT_DELEGATE_TOOL_PREFIX } from "./agent-delegation-names.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

const markdownDefinitionByAgent = createPrivateWeakStore<Agent, RuntimeAgentMarkdownDefinition>();

/** Definition for create runtime agent from markdown. */
export function createRuntimeAgentFromMarkdownDefinition(
  definition: RuntimeAgentMarkdownDefinition,
): Agent {
  // `tools:` is a binding selector resolved at invocation time by the
  // owner-aware resolver: `true` binds all visible tools; a list binds each
  // entry (own short name first, then exact global id). The factory adds the
  // scoped tools derived from `delegates` for both code and markdown agents.
  // `deniedTools` names rebuild as explicit `false` entries: the positive
  // selector cannot express a denial, and dropping them would let the factory
  // re-add runtime-essential skill tools the agent author switched off.
  const deniedToolEntries: Array<[string, false]> = (definition.deniedTools ?? []).map(
    (name) => [name, false as const],
  );
  const failClosedUnrestrictedSelector = definition.tools === true && deniedToolEntries.length > 0;
  const selectedToolMap: Record<string, boolean> = {
    ...(definition.tools !== undefined && definition.tools !== true && definition.tools !== false
      ? Object.fromEntries(definition.tools.map((name) => [name, true as const]))
      : {}),
    ...Object.fromEntries(deniedToolEntries),
  };
  // AgentConfig cannot express "all except". When an unrestricted serialized
  // selector also carries denials, retain the false-only map and fail closed.
  const selectedTools: boolean | Record<string, boolean> | undefined = definition.tools === false
    ? false
    : definition.tools === true &&
        !failClosedUnrestrictedSelector
    ? true
    : Object.keys(selectedToolMap).length > 0
    ? selectedToolMap
    : undefined;
  const deniedToolNames = new Set(definition.deniedTools ?? []);
  const providerTools = definition.providerTools?.filter(
    (toolName) => !deniedToolNames.has(toolName),
  );
  const delegates = definition.delegates?.filter(
    (delegateId) =>
      !failClosedUnrestrictedSelector &&
      !deniedToolNames.has(`${AGENT_DELEGATE_TOOL_PREFIX}${delegateId}`),
  );

  const runtimeAgent: Agent = agent({
    id: definition.id,
    name: definition.name,
    description: definition.description,
    ...(definition.visibility === undefined ? {} : { visibility: definition.visibility }),
    ...(definition.listed === undefined ? {} : { listed: definition.listed }),
    ...(definition.avatarUrl ? { avatarUrl: definition.avatarUrl } : {}),
    system: definition.system ?? definition.instructions,
    ...(definition.model ? { model: definition.model } : {}),
    ...(definition.temperature === undefined ? {} : { temperature: definition.temperature }),
    ...(definition.parallelToolCalls === undefined
      ? {}
      : { parallelToolCalls: definition.parallelToolCalls }),
    ...(definition.maxSteps === undefined ? {} : { maxSteps: definition.maxSteps }),
    ...(definition.maxStepOutputTokens === undefined
      ? {}
      : { maxStepOutputTokens: definition.maxStepOutputTokens }),
    ...(definition.answers === undefined ? {} : { answers: definition.answers }),
    ...(providerTools ? { providerTools } : {}),
    ...(failClosedUnrestrictedSelector
      ? { skills: false as const }
      : definition.skills === undefined
      ? {}
      : { skills: definition.skills }),
    ...(delegates === undefined ? {} : { delegates }),
    ...(definition.mcpServers === undefined ? {} : { mcpServers: definition.mcpServers }),
    ...(selectedTools !== undefined &&
        (typeof selectedTools === "boolean" || Object.keys(selectedTools).length > 0)
      ? { tools: selectedTools }
      : {}),
    ...(definition.toolLoading === undefined ? {} : { toolLoading: definition.toolLoading }),
    ...(definition.bootstrapTools === undefined
      ? {}
      : { bootstrapTools: definition.bootstrapTools }),
    ...(definition.optionalBootstrapTools === undefined
      ? {}
      : { optionalBootstrapTools: definition.optionalBootstrapTools }),
    ...(definition.bootstrapSkill === undefined
      ? {}
      : { bootstrapSkill: definition.bootstrapSkill }),
    ...(definition.toolResultContext === undefined
      ? {}
      : { toolResultContext: definition.toolResultContext }),
    ...(definition.knowledge === undefined ? {} : { knowledge: definition.knowledge }),
    ...(definition.knowledgeSearchFirst === undefined
      ? {}
      : { knowledgeSearchFirst: definition.knowledgeSearchFirst }),
    ...(definition.security === undefined ? {} : { security: definition.security }),
    ...(definition.toolApproval === undefined
      ? {}
      : { toolApproval: definition.toolApproval as AgentConfig["toolApproval"] }),
    ...(definition.actsForPeople === undefined
      ? {}
      : { actsForPeople: definition.actsForPeople as AgentConfig["actsForPeople"] }),
  });

  markdownDefinitionByAgent.set(runtimeAgent, definition);
  return runtimeAgent;
}

/** Definition for get runtime agent markdown. */
export function getRuntimeAgentMarkdownDefinition(
  runtimeAgent: Agent,
): RuntimeAgentMarkdownDefinition | null {
  return markdownDefinitionByAgent.get(runtimeAgent) ?? null;
}

/** Check whether a runtime agent uses markdown configuration. */
export function isRuntimeAgentMarkdownAgent(runtimeAgent: Agent): boolean {
  return markdownDefinitionByAgent.get(runtimeAgent) !== undefined;
}

/**
 * Carry the markdown definition of `source` over to a wrapped copy of the
 * agent, so per-request clones keep the definition's fail-closed policy.
 */
export function inheritRuntimeAgentMarkdownDefinition(source: Agent, target: Agent): void {
  const definition = markdownDefinitionByAgent.get(source);
  if (definition && target !== source) markdownDefinitionByAgent.set(target, definition);
}
