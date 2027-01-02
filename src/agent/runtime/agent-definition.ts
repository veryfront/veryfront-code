import { extract, test as hasFrontmatter } from "#std/front-matter/yaml.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import { buildAgentCallContext } from "./call-context.ts";
import { resolveModelProviderOptionKey } from "./model-resolution.ts";
import type { RuntimeSkillDefinition } from "./skill-metadata.ts";
import type { RuntimeSkillLoaderToolName } from "./skill-prompt.ts";
import { CANONICAL_LOAD_SKILL_TOOL_ID, LOAD_SKILL_TOOL_ID } from "../platform-tool-names.ts";
import { normalizeAgentDelegateIds } from "./agent-delegation-names.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import {
  type AgentSecurityConfig,
  normalizeAgentSecurityConfig,
  readAgentSecurityConfig,
} from "../agent-security-config.ts";
import { parseAgentListed, parseAgentVisibility } from "../agent-visibility.ts";
import {
  copyActsForPeopleDeclaration,
  snapshotActsForPeople,
} from "#veryfront/tool/acts-for-person.ts";
import {
  type EagerLoadingConfigFields,
  normalizeEagerLoadingConfig,
} from "../eager-loading-config.ts";

const objectSetPrototypeOf = Object.setPrototypeOf;

/** Zod schema for get runtime agent thinking config. */
export const getRuntimeAgentThinkingConfigSchema = defineSchema((v) =>
  v.object({
    enabled: v.boolean(),
    budgetTokens: v.number().positive().optional(),
  })
);

/** Configuration used by runtime agent thinking. */
export type RuntimeAgentThinkingConfig = InferSchema<
  ReturnType<typeof getRuntimeAgentThinkingConfigSchema>
>;

/** Schema for which calls to one MCP server's tools wait for human approval. */
export const getRuntimeAgentMcpToolApprovalSchema = defineSchema((v) =>
  v.union([
    v.literal("never"),
    v.literal("always"),
    v.object({ tools: v.array(v.string().min(1)) }).strict(),
  ])
);

const getMcpApproversSchema = defineSchema((v) =>
  v.array(
    v.union([
      v.object({
        kind: v.literal("user"),
        userId: v.string().regex(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        ),
      }).strict(),
      v.object({
        kind: v.literal("role"),
        role: v.enum(["owner", "admin", "developer", "member"] as const),
      }).strict(),
      v.object({
        kind: v.literal("list"),
        name: v.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
      }).strict(),
    ]),
  ).min(1).max(20)
);

/**
 * Schema for approver settings of gated MCP tool calls. It mirrors a local tool's `approval` policy
 * without `summary`; the runtime re-validates it with the same rules when the server is configured.
 */
export const getRuntimeAgentMcpToolApprovalPolicySchema = defineSchema((v) =>
  v.object({
    approvers: getMcpApproversSchema().optional(),
    stepUpSeconds: v.number().int().min(1).max(86_400).optional(),
    quorum: v.number().int().min(1).max(10).optional(),
    expiresInSeconds: v.number().int().min(1).max(7 * 86_400).optional(),
    escalation: v.object({
      afterSeconds: v.number().int().min(60).max(7 * 86_400),
      approvers: getMcpApproversSchema(),
    }).strict().optional(),
  }).strict()
);

const getRuntimeAgentMcpToolPolicySchema = defineSchema((v) =>
  v.object({
    allow: v.array(v.string().min(1)).optional(),
    deny: v.array(v.string().min(1)).optional(),
    approval: getRuntimeAgentMcpToolApprovalSchema().optional(),
    approvalPolicy: getRuntimeAgentMcpToolApprovalPolicySchema().optional(),
  })
);

/** Schema for a first-party MCP preset that is safe to serialize with an agent definition. */
export const getRuntimeAgentMcpServerConfigSchema = defineSchema((v) =>
  v.union([
    v.object({
      kind: v.literal("veryfront-api"),
      id: v.string().min(1).optional(),
      toolPolicy: getRuntimeAgentMcpToolPolicySchema().optional(),
    }).strict(),
    v.object({
      kind: v.literal("veryfront-studio"),
      id: v.string().min(1).optional(),
      required: v.boolean().optional(),
      toolPolicy: getRuntimeAgentMcpToolPolicySchema().optional(),
    }).strict(),
  ])
);

/** First-party MCP preset carried over the hosted agent-definition boundary. */
export type RuntimeAgentMcpServerConfig = InferSchema<
  ReturnType<typeof getRuntimeAgentMcpServerConfigSchema>
>;

/** Schema for a structured system message carried over the hosted boundary. */
const getRuntimeAgentSystemMessageSchema = defineSchema<ChatSystemMessage>(
  (v): Schema<ChatSystemMessage> =>
    v.object({
      role: v.literal("system"),
      content: v.string(),
      providerOptions: v.record(v.string(), getJsonValueSchema()).optional(),
    }).strict() as Schema<ChatSystemMessage>,
);

function isReadableSecurity(value: unknown): boolean {
  try {
    readAgentSecurityConfig(value);
    return true;
  } catch {
    return false;
  }
}

const getStepOutputTokensSchema = defineSchema((v) =>
  v.number().int().positive().max(Number.MAX_SAFE_INTEGER)
);

/** Zod schema for get runtime agent markdown definition. */
export const getRuntimeAgentMarkdownDefinitionSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    name: v.string().min(1),
    description: v.string(),
    /** @deprecated Ignored. The account publication controls availability. */
    visibility: v.union([v.literal("account"), v.literal("project")]).optional(),
    listed: v.boolean().optional(),
    avatarUrl: v.string().url().optional(),
    instructions: v.string(),
    system: v.array(getRuntimeAgentSystemMessageSchema()).optional(),
    thinking: getRuntimeAgentThinkingConfigSchema().optional(),
    model: v.string().min(1).optional(),
    temperature: v.number().min(0).max(2).optional(),
    parallelToolCalls: v.boolean().optional(),
    maxSteps: v.number().optional(),
    maxStepOutputTokens: getStepOutputTokensSchema().optional(),
    /** The answers a workflow step asks the agent for (`AgentConfig.answers`). */
    answers: v.array(v.string().min(1)).optional(),
    providerTools: v.array(v.string().min(1)).optional(),
    skills: v.union([
      v.boolean(),
      v.string().min(1),
      v.array(v.string().min(1)),
      v.record(v.string().min(1), v.boolean()),
    ]).optional(),
    tools: v.union([v.boolean(), v.array(v.string().min(1))]).optional(),
    toolLoading: v.union([v.literal("eager"), v.literal("deferred"), v.literal("proxy")])
      .optional(),
    bootstrapTools: v.array(v.string().min(1).max(512)).max(16).optional(),
    optionalBootstrapTools: v.array(v.string().min(1).max(512)).max(16).optional(),
    bootstrapSkill: v.string().min(1).max(256).optional(),
    toolResultContext: v.union([
      v.boolean(),
      v.object({
        maxInlineBytes: v.number().int().positive().max(1_048_576).optional(),
        previewBytes: v.number().int().positive().max(1_048_576).optional(),
        maxSectionBytes: v.number().int().min(4).max(1_048_576).optional(),
        maxStoredResults: v.number().int().positive().max(1_024).optional(),
      }).strict(),
    ]).optional(),
    knowledge: v.union([
      v.boolean(),
      v.string().min(1).max(4_096),
      v.array(v.string().min(1).max(4_096)).max(1_024),
      v.record(v.string().min(1).max(4_096), v.boolean()).refine(
        (selector) => Object.keys(selector).length <= 1_024,
        "Knowledge selector exceeds 1024 entries",
      ),
    ]).optional(),
    knowledgeSearchFirst: v.boolean().optional(),
    /** Authored protections. See `AgentSecurityConfig`. */
    security: v.unknown().refine(
      isReadableSecurity,
      'Agent "security.output.filterStreamedPII" must be true or false.',
    ).transform((value): AgentSecurityConfig | undefined =>
      readAgentSecurityConfig(value).config || undefined
    ).optional(),
    /** Agent-wide tool approval rules; the runtime checks each rule in full when the agent runs. */
    toolApproval: v.array(
      v.object({
        tools: v.array(v.string().min(1).max(128)).min(1).max(100).optional(),
        serverResolvedAliases: v.array(v.string().min(1).max(128)).min(1).max(2).optional(),
        destructive: v.literal(true).optional(),
        approvers: v.array(
          v.union([
            v.object({ kind: v.literal("user"), userId: v.string().min(1).max(256) }).strict(),
            v.object({ kind: v.literal("role"), role: v.string().min(1).max(64) }).strict(),
            v.object({ kind: v.literal("list"), name: v.string().min(1).max(64) }).strict(),
          ]),
        ).max(100).optional(),
        stepUpSeconds: v.number().int().positive().optional(),
        quorum: v.number().int().min(1).max(10).optional(),
        expiresInSeconds: v.number().int().positive().optional(),
        escalation: v.object({
          afterSeconds: v.number().int().positive(),
          approvers: v.array(
            v.union([
              v.object({ kind: v.literal("user"), userId: v.string().min(1).max(256) }).strict(),
              v.object({ kind: v.literal("role"), role: v.string().min(1).max(64) }).strict(),
              v.object({ kind: v.literal("list"), name: v.string().min(1).max(64) }).strict(),
            ]),
          ).max(100),
        }).strict().optional(),
      }).strict(),
    ).min(1).max(50).optional(),
    /**
     * Tool names an agent author explicitly switched off with `false`. The
     * positive `tools` selector cannot express a denial, so hosted preparation
     * would otherwise re-add runtime-essential skill tools the author denied.
     * Combining this field with `tools: true` fails closed and disables all
     * project tools; request client tools the agent does not deny still reach
     * the model. List the allowed tools explicitly when denials are needed.
     */
    deniedTools: v.array(v.string().min(1)).optional(),
    delegates: v.array(v.string().min(1)).optional(),
    mcpServers: v.array(getRuntimeAgentMcpServerConfigSchema()).optional(),
    /**
     * Preview, not yet active: delegated capabilities the agent may use for the person a run acts
     * for. `agent()` checks each name and its group when the definition becomes an agent.
     */
    actsForPeople: v.object({
      read: v.array(v.string().min(1).max(128)).max(64).optional(),
      write: v.array(v.string().min(1).max(128)).max(64).optional(),
      sensitive: v.array(v.string().min(1).max(128)).max(64).optional(),
      /** Scopes of the account's delegated audiences, keyed by audience URI, in the same tiers. */
      audiences: v.record(
        v.string().min(1).max(2048),
        v.object({
          read: v.array(v.string().min(1).max(128)).max(64).optional(),
          write: v.array(v.string().min(1).max(128)).max(64).optional(),
          sensitive: v.array(v.string().min(1).max(128)).max(64).optional(),
        }).strict(),
      ).optional(),
    }).strict().optional(),
  })
);

export { DEFAULT_RUNTIME_AGENT_CONTEXT_MARKER } from "./call-context.ts";

/** Definition for runtime agent markdown. */
export type RuntimeAgentMarkdownDefinition = InferSchema<
  ReturnType<typeof getRuntimeAgentMarkdownDefinitionSchema>
>;

/** Zod schema for get parse runtime agent markdown definition input. */
export const getParseRuntimeAgentMarkdownDefinitionInputSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    content: v.string(),
  })
);

/** Input payload for parse runtime agent markdown definition. */
export type ParseRuntimeAgentMarkdownDefinitionInput = InferSchema<
  ReturnType<typeof getParseRuntimeAgentMarkdownDefinitionInputSchema>
>;

/** Input payload for create runtime agent system messages. */
export type CreateRuntimeAgentSystemMessagesInput = {
  agent: RuntimeAgentMarkdownDefinition;
  runtimeBlocks?: readonly string[];
  skills?: readonly RuntimeSkillDefinition[];
  availableToolNames?: readonly string[];
  environmentContext?: string;
  runtimeContextMarker?: string;
};

function parseThinking(value: unknown): RuntimeAgentThinkingConfig | undefined {
  if (typeof value === "number" && value > 0) {
    return { enabled: true, budgetTokens: value };
  }
  if (value === false) {
    return { enabled: false };
  }
  if (value === true) {
    return { enabled: true };
  }
  return undefined;
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw CONFIG_INVALID.create({
      detail: `Agent frontmatter "${field}" must be an array of non-empty strings.`,
    });
  }

  return value.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw CONFIG_INVALID.create({
        detail: `Agent frontmatter "${field}" entry ${index + 1} must be a non-empty string.`,
      });
    }
    return entry.trim();
  });
}

function parseCapabilitySelector(value: unknown, field: string): true | string[] {
  if (value === true) {
    return true;
  }
  return parseStringArray(value, field);
}

function parseToolSelector(value: unknown): { tools: boolean | string[]; deniedTools: string[] } {
  if (value === false) return { tools: false, deniedTools: [] };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { tools: parseCapabilitySelector(value, "tools"), deniedTools: [] };
  }
  const tools: string[] = [];
  const deniedTools: string[] = [];
  for (const [name, enabled] of Object.entries(value)) {
    if (!name.trim() || typeof enabled !== "boolean") {
      throw CONFIG_INVALID.create({
        detail: 'Agent frontmatter "tools" must contain boolean bindings.',
      });
    }
    (enabled ? tools : deniedTools).push(name.trim());
  }
  return { tools, deniedTools };
}

function parseDelegates(value: unknown): string[] {
  return parseStringArray(value, "delegates");
}

function readOptionalAlias(attrs: Record<string, unknown>, kebab: string, camel: string): unknown {
  if (Object.hasOwn(attrs, kebab) && Object.hasOwn(attrs, camel)) {
    throw CONFIG_INVALID.create({
      detail: `Agent frontmatter must use only one of "${kebab}" or "${camel}".`,
    });
  }
  return Object.hasOwn(attrs, kebab) ? attrs[kebab] : attrs[camel];
}

function parseMcpServers(value: unknown): RuntimeAgentMcpServerConfig[] {
  if (!Array.isArray(value)) {
    throw CONFIG_INVALID.create({
      detail: 'Agent frontmatter "mcp-servers" must be an array of MCP server configurations.',
    });
  }
  return value.map((server) => getRuntimeAgentMcpServerConfigSchema().parse(server));
}

function readStepOutputTokens(attrs: Record<string, unknown>): unknown {
  return readOptionalAlias(attrs, "max-step-output-tokens", "maxStepOutputTokens");
}

/** Read the settings the structured agent document leaves in its Markdown source. */
export function parseRuntimeAgentMarkdownSourceFields(
  agentId: string,
  content: string,
  projectId?: string,
): Pick<RuntimeAgentMarkdownDefinition, "security" | "maxStepOutputTokens"> {
  if (!hasFrontmatter(content)) return {};
  let attrs: Record<string, unknown>;
  try {
    attrs = extract<Record<string, unknown>>(content).attrs;
  } catch {
    if (/max-step-output-tokens|maxStepOutputTokens/.test(content)) {
      throw CONFIG_INVALID.create({ detail: "Cannot read maxStepOutputTokens from invalid YAML." });
    }
    // Mask when frontmatter that cannot be read mentions the setting.
    return content.includes("filterStreamedPII")
      ? { security: { output: { filterStreamedPII: true } } }
      : {};
  }
  const security = normalizeAgentSecurityConfig(attrs?.security, agentId, projectId);
  const ceiling = readStepOutputTokens(attrs ?? {});
  return {
    ...(security ? { security } : {}),
    ...(ceiling === undefined
      ? {}
      : { maxStepOutputTokens: getStepOutputTokensSchema().parse(ceiling) }),
  };
}

/** Definition for parse runtime agent markdown. */
export function parseRuntimeAgentMarkdownDefinition(
  input: ParseRuntimeAgentMarkdownDefinitionInput,
): RuntimeAgentMarkdownDefinition {
  const parsedInput = getParseRuntimeAgentMarkdownDefinitionInputSchema().parse(input);
  const { attrs, body } = extract<Record<string, unknown>>(parsedInput.content);
  const name = typeof attrs.name === "string" && attrs.name.trim() ? attrs.name : parsedInput.id;
  const description = typeof attrs.description === "string" ? attrs.description : "";
  const visibility = parseAgentVisibility(attrs.visibility, parsedInput.id);
  const listed = parseAgentListed(attrs.listed, parsedInput.id);
  const avatarUrl = typeof attrs["avatar-url"] === "string" && attrs["avatar-url"].trim()
    ? attrs["avatar-url"]
    : typeof attrs.avatarUrl === "string" && attrs.avatarUrl.trim()
    ? attrs.avatarUrl
    : typeof attrs.avatar_url === "string" && attrs.avatar_url.trim()
    ? attrs.avatar_url
    : undefined;
  const model = typeof attrs.model === "string" && attrs.model.trim() ? attrs.model : undefined;
  const thinking = parseThinking(attrs.thinking);
  const temperature = typeof attrs.temperature === "number" ? attrs.temperature : undefined;
  const parallelToolCalls = readOptionalAlias(attrs, "parallel-tool-calls", "parallelToolCalls");
  const maxSteps = typeof attrs["max-steps"] === "number" ? attrs["max-steps"] : undefined;
  const maxStepOutputTokens = readStepOutputTokens(attrs);
  const answers = Object.hasOwn(attrs, "answers")
    ? parseStringArray(attrs.answers, "answers")
    : undefined;
  const providerTools = Object.hasOwn(attrs, "provider-tools")
    ? parseStringArray(attrs["provider-tools"], "provider-tools")
    : undefined;
  const skills = Object.hasOwn(attrs, "skills")
    ? Array.isArray(attrs.skills) ? parseStringArray(attrs.skills, "skills") : attrs.skills
    : undefined;
  const knowledge = Object.hasOwn(attrs, "knowledge") ? attrs.knowledge : undefined;
  const knowledgeSearchFirst = readOptionalAlias(
    attrs,
    "knowledge-search-first",
    "knowledgeSearchFirst",
  );
  // `security: false` has no effect in frontmatter: Markdown agents keep the default protections.
  const security = normalizeAgentSecurityConfig(attrs.security, parsedInput.id);
  const toolLoading = readOptionalAlias(attrs, "tool-loading", "toolLoading");
  const toolApproval = readOptionalAlias(attrs, "tool-approval", "toolApproval");
  if (
    Array.isArray(toolApproval) &&
    toolApproval.some((rule) =>
      rule !== null && typeof rule === "object" && Object.hasOwn(rule, "serverResolvedAliases")
    )
  ) {
    throw new Error(
      "serverResolvedAliases is private hosted metadata, not authored approval input",
    );
  }
  // The serialized definition keeps the startup field names; `eager-*` keys
  // resolve to them here, and a key set under both names must agree.
  const { bootstrapTools, optionalBootstrapTools, bootstrapSkill } = normalizeEagerLoadingConfig({
    eagerTools: readOptionalAlias(attrs, "eager-tools", "eagerTools"),
    optionalEagerTools: readOptionalAlias(attrs, "optional-eager-tools", "optionalEagerTools"),
    eagerSkills: readOptionalAlias(attrs, "eager-skills", "eagerSkills"),
    bootstrapTools: readOptionalAlias(attrs, "bootstrap-tools", "bootstrapTools"),
    optionalBootstrapTools: readOptionalAlias(
      attrs,
      "optional-bootstrap-tools",
      "optionalBootstrapTools",
    ),
    bootstrapSkill: readOptionalAlias(attrs, "bootstrap-skill", "bootstrapSkill"),
  } as EagerLoadingConfigFields);
  const toolResultContext = readOptionalAlias(attrs, "tool-result-context", "toolResultContext");
  const toolSelection = Object.hasOwn(attrs, "tools") ? parseToolSelector(attrs.tools) : undefined;
  const tools = toolSelection?.tools;
  if (Object.hasOwn(attrs, "denied-tools") && Object.hasOwn(attrs, "deniedTools")) {
    throw CONFIG_INVALID.create({
      detail: 'Agent frontmatter must use only one of "denied-tools" or "deniedTools".',
    });
  }
  const explicitDeniedTools = Object.hasOwn(attrs, "denied-tools")
    ? parseStringArray(attrs["denied-tools"], "denied-tools")
    : Object.hasOwn(attrs, "deniedTools")
    ? parseStringArray(attrs.deniedTools, "deniedTools")
    : undefined;
  const deniedTools = toolSelection?.deniedTools.length
    ? [...new Set([...(explicitDeniedTools ?? []), ...toolSelection.deniedTools])]
    : explicitDeniedTools;
  const delegates = normalizeAgentDelegateIds(
    parsedInput.id,
    Object.hasOwn(attrs, "delegates") ? parseDelegates(attrs.delegates) : undefined,
  );
  if (tools === true && delegates?.length) {
    throw CONFIG_INVALID.create({
      detail:
        `Agent frontmatter for "${parsedInput.id}" cannot combine delegates with tools: true. ` +
        "Declare the required tools by name so delegate capabilities remain explicit.",
    });
  }
  if (Object.hasOwn(attrs, "mcp-servers") && Object.hasOwn(attrs, "mcpServers")) {
    throw CONFIG_INVALID.create({
      detail: 'Agent frontmatter must use only one of "mcp-servers" or "mcpServers".',
    });
  }
  const mcpServers = Object.hasOwn(attrs, "mcp-servers")
    ? parseMcpServers(attrs["mcp-servers"])
    : Object.hasOwn(attrs, "mcpServers")
    ? parseMcpServers(attrs.mcpServers)
    : undefined;

  const actsForPeopleValue = readOptionalAlias(attrs, "acts-for-people", "actsForPeople");
  const actsForPeople = snapshotActsForPeople(actsForPeopleValue, parsedInput.id);

  const definition = {
    id: parsedInput.id,
    name,
    description,
    ...(visibility === undefined ? {} : { visibility }),
    ...(listed === undefined ? {} : { listed }),
    ...(avatarUrl ? { avatarUrl } : {}),
    instructions: body.trim(),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(temperature === undefined ? {} : { temperature }),
    ...(parallelToolCalls === undefined ? {} : { parallelToolCalls }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxStepOutputTokens === undefined ? {} : { maxStepOutputTokens }),
    ...(answers === undefined ? {} : { answers }),
    ...(providerTools ? { providerTools } : {}),
    ...(skills === undefined ? {} : { skills }),
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(knowledgeSearchFirst === undefined ? {} : { knowledgeSearchFirst }),
    ...(security ? { security } : {}),
    ...(toolApproval === undefined ? {} : { toolApproval }),
    ...(toolLoading === undefined ? {} : { toolLoading }),
    ...(bootstrapTools === undefined ? {} : { bootstrapTools }),
    ...(optionalBootstrapTools === undefined ? {} : { optionalBootstrapTools }),
    ...(bootstrapSkill === undefined ? {} : { bootstrapSkill }),
    ...(toolResultContext === undefined ? {} : { toolResultContext }),
    ...(tools === undefined ? {} : { tools }),
    ...(deniedTools === undefined ? {} : { deniedTools }),
    ...(delegates === undefined ? {} : { delegates }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(actsForPeople === undefined
      ? {}
      : { actsForPeople: copyActsForPeopleDeclaration(actsForPeople) }),
  };
  objectSetPrototypeOf(definition, null);
  return getRuntimeAgentMarkdownDefinitionSchema().parse(definition);
}

/**
 * Apply the closed `tools: false` selector to a serialized agent definition,
 * mirroring the factory: no startup tools or skill, no knowledge, delegates,
 * skills or MCP servers, no tool-result reader, and eager loading (deferred
 * loading would synthesize a callable `tool_search`). Any other selector is
 * returned unchanged. Hosted construction paths that do not go through the
 * factory must apply this before reading those fields.
 */
export function applyClosedRuntimeToolSelector<T extends ClosableRuntimeToolSelectorFields>(
  definition: T,
): T {
  if (definition.tools !== false) return definition;
  const closed = { ...definition };
  delete closed.bootstrapTools;
  delete closed.optionalBootstrapTools;
  delete closed.bootstrapSkill;
  delete closed.knowledge;
  delete closed.delegates;
  return Object.assign(
    closed,
    {
      skills: false,
      mcpServers: [],
      toolResultContext: false,
      toolLoading: "eager",
    } as const,
  );
}

/** Fields a closed `tools: false` selector clears or pins. */
type ClosableRuntimeToolSelectorFields = {
  tools?: unknown;
  skills?: unknown;
  mcpServers?: unknown;
  toolResultContext?: unknown;
  toolLoading?: unknown;
  bootstrapTools?: unknown;
  optionalBootstrapTools?: unknown;
  bootstrapSkill?: unknown;
  knowledge?: unknown;
  delegates?: unknown;
};

const reflectApply = Reflect.apply;
const arrayIncludes = Array.prototype.includes;

/** Name the loader that tool exposure bootstraps: canonical when authorized, else local. */
function resolveSkillLoaderToolName(
  availableToolNames: readonly string[] | undefined,
): RuntimeSkillLoaderToolName | undefined {
  if (availableToolNames === undefined) return undefined;
  if (reflectApply(arrayIncludes, availableToolNames, [CANONICAL_LOAD_SKILL_TOOL_ID]) === true) {
    return CANONICAL_LOAD_SKILL_TOOL_ID;
  }
  if (reflectApply(arrayIncludes, availableToolNames, [LOAD_SKILL_TOOL_ID]) === true) {
    return LOAD_SKILL_TOOL_ID;
  }
  return undefined;
}

/**
 * Create runtime agent system messages.
 *
 * Assembly is delegated to {@link buildAgentCallContext}, which deduplicates:
 * a runtime block whose leading tag already appears as a complete element in
 * the agent's instructions is dropped rather than emitted twice.
 */
export function createRuntimeAgentSystemMessages(
  input: CreateRuntimeAgentSystemMessagesInput,
): ChatSystemMessage[] {
  const anthropicProviderAlias = resolveModelProviderOptionKey(input.agent.model);
  const instructions = Array.isArray(input.agent.system) && input.agent.system.length === 0
    ? input.agent.instructions
    : input.agent.system ?? input.agent.instructions;
  const skillLoaderToolName = resolveSkillLoaderToolName(input.availableToolNames);
  return buildAgentCallContext({
    instructions,
    ...(anthropicProviderAlias ? { anthropicProviderAlias } : {}),
    ...(input.runtimeContextMarker === undefined
      ? {}
      : { runtimeContextMarker: input.runtimeContextMarker }),
    ...(input.runtimeBlocks === undefined ? {} : { extraBlocks: input.runtimeBlocks }),
    ...(input.skills === undefined ||
        (input.availableToolNames !== undefined && skillLoaderToolName === undefined)
      ? {}
      : { skills: input.skills }),
    ...(skillLoaderToolName === undefined ? {} : { skillLoaderToolName }),
    ...(input.environmentContext === undefined
      ? {}
      : { environmentContext: input.environmentContext }),
  });
}
