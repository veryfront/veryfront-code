import { replacePrivateRegExp, testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import type { ToolDiscoveryMetadata } from "#veryfront/tool";
import { hasTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  appToolGroups,
  compactPlatformQuery,
  isPlatformResourceGroup,
  platformToolRanges,
  toolGroupPrefix,
} from "./tool-group.ts";
import { parseIntegrationToolIdentity } from "#veryfront/integrations/source-policy.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import {
  concatPrivateArrays,
  filterPrivateArray,
  joinPrivateArray,
  mapPrivateArray,
  slicePrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  privateTextEndsWith,
  privateTextLastIndexOf,
  privateTextSlice,
  privateTextStartsWith,
  privateTextTrim,
  privateTextTrimEnd,
} from "#veryfront/security/private-text.ts";

const RUNTIME_TOOL_INVENTORY_HEADER = "Current run tool inventory:";
const RUNTIME_TOOL_INVENTORY_FOOTER =
  `Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.`;
const RUNTIME_EMPTY_TOOL_INVENTORY_GUIDANCE =
  "No tools are available in this run. Tool discovery and tool execution are unavailable. Do not fabricate tool calls, tool results, or veryfront__tool_search calls. If the user requests an action that requires a tool, explain that the action is unavailable.";
/**
 * Footer used when veryfront__tool_search is callable. The strict footer above
 * would forbid loading any tool the base prompt or a skill names, which is
 * exactly what deferred loading asks the model to do.
 */
const RUNTIME_TOOL_SEARCH_INVENTORY_FOOTER = `The tools listed above are callable now.
An authorized tool that is not listed above, such as a deferred tool below or a tool named by the base prompt or a skill, can be loaded by name with veryfront__tool_search before you call it.
Do not call a tool before it is loaded. Do not invent tools: a tool that veryfront__tool_search cannot load is not available in this run.`;
const RUNTIME_PROXY_TOOL_SEARCH_INVENTORY_FOOTER =
  `The tools listed above are callable directly now.
Discover an authorized deferred tool with veryfront__tool_search query or names, then call veryfront__tool_call with its exact name and input matching the returned signature. Do not call server-side deferred functions directly.
Tools returned as direct calls, including native tools, forms, skill loaders and agent delegates, retain their own call identity. An undiscovered tool is not available through the proxy.`;
const RUNTIME_PROXY_DEFERRED_TOOL_FOOTER =
  "Discover a deferred function before calling it through veryfront__tool_call. Use direct calls only when discovery says they are direct.";

function proxyDiscoveryGuidance(text: string): string {
  let result = replacePrivateRegExp(
    /Authorized but not loaded\. You cannot call these until they are loaded:/g,
    text,
    "Authorized tools for discovery:",
  );
  result = replacePrivateRegExp(
    /then call the loaded tool\./g,
    result,
    "then use veryfront__tool_call with its exact name and matching input, unless discovery marks it direct.",
  );
  result = replacePrivateRegExp(/load before calling/g, result, "discover before proxy calls");
  result = replacePrivateRegExp(/load with query/g, result, "discover with query");
  result = replacePrivateRegExp(/To load a whole group/g, result, "To discover a whole group");
  return replacePrivateRegExp(
    /Load a deferred tool before calling it\./g,
    result,
    RUNTIME_PROXY_DEFERRED_TOOL_FOOTER,
  );
}

/**
 * Footer written by older runtimes when veryfront__tool_search was callable.
 * Stored or flattened instructions can still end with it, so it must keep
 * terminating an inventory or the next step would append a second one.
 */
const LEGACY_RUNTIME_TOOL_SEARCH_INVENTORY_FOOTER =
  `${RUNTIME_TOOL_INVENTORY_FOOTER}\nAdditional authorized tools may be deferred.`;

const RUNTIME_DEFERRED_TOOL_HEADER =
  "Authorized but not loaded. You cannot call these until they are loaded:";
const RUNTIME_DEFERRED_TOOL_FOOTER = "Load a deferred tool before calling it.";
const MAX_DEFERRED_TOOL_SUMMARIES = 20;
const MAX_DEFERRED_TOOL_DESCRIPTION_LENGTH = 240;

/** A tool the model may load but cannot yet call. */
export interface DeferredToolSummary {
  readonly name: string;
  readonly description?: string;
  readonly discovery?: ToolDiscoveryMetadata;
}

function getRuntimeToolInventoryFooter(toolNames: readonly string[], proxy = false): string {
  if (toolNames.length === 0) {
    return `${RUNTIME_TOOL_INVENTORY_FOOTER}\n${RUNTIME_EMPTY_TOOL_INVENTORY_GUIDANCE}`;
  }
  if (!somePrivateArray(toolNames, (name) => name === "veryfront__tool_search")) {
    return RUNTIME_TOOL_INVENTORY_FOOTER;
  }
  return proxy ? RUNTIME_PROXY_TOOL_SEARCH_INVENTORY_FOOTER : RUNTIME_TOOL_SEARCH_INVENTORY_FOOTER;
}

const RUNTIME_EMPTY_TOOL_INVENTORY_FOOTER =
  `${RUNTIME_TOOL_INVENTORY_FOOTER}\n${RUNTIME_EMPTY_TOOL_INVENTORY_GUIDANCE}`;

// Keep the map bounded without hiding short catalog keys after the first twenty.
const RESOURCE_GROUP_TEXT_LIMIT = 2_560;
const LIST_HINT_TEXT_LIMIT = 384;

interface ToolGroupSummary {
  prefix: string;
  count: number;
  subgroup: string | undefined;
  displayed: boolean;
  listName: string | undefined;
}

function countToolGroup(
  groups: ToolGroupSummary[],
  prefix: string,
  subgroup?: string,
): ToolGroupSummary {
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]!;
    if (group.prefix === prefix) {
      group.count++;
      if (group.subgroup !== subgroup) group.subgroup = undefined;
      return group;
    }
  }
  const group = { prefix, count: 1, subgroup, listName: undefined, displayed: false };
  groups[groups.length] = group;
  return group;
}

function groupLine(group: ToolGroupSummary, namespace: boolean, compact: boolean): string {
  const label = group.subgroup ? `, ${group.subgroup}` : "";
  if (compact) return `${compactPlatformQuery(group.prefix)} (${group.count}${label})`;
  const count = `${group.count} tool${group.count === 1 ? "" : "s"}`;
  return namespace
    ? `- ${group.prefix}: ${count}; load with query: "${group.prefix}".`
    : `- query: "${group.prefix}" (${count}${label})`;
}

function renderToolGroups(
  groups: readonly ToolGroupSummary[],
  kind: "namespace" | "resource" | "app" | "platform range",
  compact = false,
): string {
  if (groups.length === 0) return "";
  const lines: string[] = [];
  let length = 0;
  let displayed = 0;
  for (; displayed < groups.length; displayed++) {
    const group = groups[displayed]!;
    if (kind === "namespace" && displayed === 20) break;
    const line = groupLine(group, kind === "namespace", compact);
    const nextLength = length + line.length + 1;
    if (kind !== "namespace" && nextLength > RESOURCE_GROUP_TEXT_LIMIT) break;
    group.displayed = true;
    length = nextLength;
    lines[displayed] = line;
  }
  const hasListHints = kind === "resource" && addListHints(groups, lines, length);
  const omitted = groups.length - displayed;
  const remaining = omitted ? `\n${omitted} additional ${kind} groups are omitted.` : "";
  const guide = compact ? "copy query before the count" : "load before calling";
  let heading = `Authorized tool ${kind} groups (${guide}):`;
  if (compact && hasListHints) {
    heading = `Authorized tool resource groups:
For questions about which resources exist or are defined, prefer the "list only" tool over inspecting files. First call veryfront__tool_search with only {"names":["<exact list only name>"]}, then call the loaded tool. To load a whole group, pass its key before the count as query.`;
  }
  return `\n\n${heading}\n\n${joinPrivateArray(lines, "\n")}${remaining}`;
}

// Spend only spare space on shortcuts. Never displace a group or its fallback summary.
function addListHints(
  groups: readonly ToolGroupSummary[],
  lines: string[],
  length: number,
): boolean {
  const budget = Math.min(LIST_HINT_TEXT_LIMIT, RESOURCE_GROUP_TEXT_LIMIT - length);
  let spare = budget;
  for (let i = 0; i < lines.length && spare > 0; i++) {
    const group = groups[i]!;
    if (!group.listName || group.count < 2) continue;
    const hint = `, list only: "${group.listName}"`;
    if (hint.length > spare) continue;
    lines[i] += hint;
    spare -= hint.length;
  }
  return spare < budget;
}

function renderSubgroups(
  catalogs: Map<string, string[]>,
  kind: "app" | "platform range",
  compact = false,
) {
  const subgroups: ToolGroupSummary[] = [];
  const split = kind === "app" ? appToolGroups : platformToolRanges;
  for (const [prefix, names] of catalogs) {
    const groups = split(prefix, names);
    for (let i = 0; i < groups.length; i++) {
      subgroups[subgroups.length] = {
        ...groups[i]!,
        subgroup: undefined,
        listName: undefined,
        displayed: false,
      };
    }
  }
  return renderToolGroups(subgroups, kind, compact);
}

// These platform helpers are registered even without a mail connection. A helper
// alone is not an app group. Keep it in the count when a provider tool is present.
function isLoneMailHelper(
  tool: DeferredToolSummary,
  catalog: readonly DeferredToolSummary[],
  visibleToolNames: readonly string[],
) {
  if (
    (tool.name !== "gmail__upload_attachment" && tool.name !== "outlook__upload_attachment") ||
    !hasTrustedPlatformPolicyToolDefinition(tool)
  ) return false;
  const provider = parseIntegrationToolIdentity(tool.name)!.integration;
  return !somePrivateArray(
    catalog,
    (other) =>
      other.name !== tool.name &&
      parseIntegrationToolIdentity(other.name)?.integration === provider,
  ) && !somePrivateArray(
    visibleToolNames,
    (name) => name !== tool.name && parseIntegrationToolIdentity(name)?.integration === provider,
  );
}

function countResourceToolGroup(
  tool: DeferredToolSummary,
  prefix: string,
  platform: Map<string, string[]>,
  resources: ToolGroupSummary[],
): ToolGroupSummary {
  const names = platform.get(prefix) ?? [];
  names[names.length] = tool.name;
  platform.set(prefix, names);
  const subgroup = readToolDiscoveryMetadata(tool)?.subgroup;
  // Only include short, plain catalog labels on the same line as the query.
  const label = subgroup && testPrivateRegExp(/^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/, subgroup)
    ? subgroup
    : undefined;
  const group = countToolGroup(resources, prefix, label);
  // A resource may also have narrower listings such as list_eval_runs.
  // Offer only the exact resource listing present in this deferred catalog.
  if (privateTextStartsWith(tool.name, "veryfront__list_")) {
    const key = privateTextSlice(prefix, 0, -2);
    const resource = privateTextSlice(key, privateTextLastIndexOf(key, "__") + 2);
    const id = replacePrivateRegExp(/-/g, resource, "_");
    if (tool.name === `veryfront__list_${id}`) group.listName = tool.name;
  }
  return group;
}

function createToolGroupMap(
  deferredTools: readonly DeferredToolSummary[],
  visibleToolNames: readonly string[],
) {
  const mapped = filterPrivateArray(
    deferredTools,
    (tool) => !isLoneMailHelper(tool, deferredTools, visibleToolNames),
  );
  const toolGroups: (ToolGroupSummary | undefined)[] = [];
  const namespaces: ToolGroupSummary[] = [];
  const resources: ToolGroupSummary[] = [];
  const platform = createPrivateMap<string, string[]>();
  const apps = createPrivateMap<string, string[]>();
  for (let index = 0; index < mapped.length; index++) {
    const tool = mapped[index]!;
    const identity = parseIntegrationToolIdentity(tool.name);
    toolGroups[index] = identity
      ? countToolGroup(namespaces, `${identity.integration}__`)
      : undefined;
    if (identity && identity.integration !== "veryfront") {
      const ids = apps.get(identity.integration) ?? [];
      ids[ids.length] = identity.toolId;
      apps.set(identity.integration, ids);
    }
    const prefix = toolGroupPrefix(tool);
    if (prefix && isPlatformResourceGroup(prefix)) {
      toolGroups[index] = countResourceToolGroup(tool, prefix, platform, resources);
    }
  }
  const compact = resources.length > MAX_DEFERRED_TOOL_SUMMARIES;
  const map = renderToolGroups(namespaces, "namespace") +
    renderToolGroups(resources, "resource", compact) +
    renderSubgroups(apps, "app") + renderSubgroups(platform, "platform range", compact);
  // For broad catalogs, reserve descriptions for tools without a displayed
  // query. A generic namespace does not replace an omitted resource entry.
  const summaries = deferredTools.length <= MAX_DEFERRED_TOOL_SUMMARIES
    ? deferredTools
    : filterPrivateArray(mapped, (_, index) => !toolGroups[index]?.displayed);
  return { map, summaries };
}

/** Standalone discovery advertises group queries without copying tool descriptions. */
export function withDeferredToolGroups(
  instructions: string | ChatSystemMessage[],
  deferredTools: readonly DeferredToolSummary[],
  visibleToolNames: readonly string[] = [],
  options: { proxy?: boolean } = {},
): string | ChatSystemMessage[] {
  const { map } = createToolGroupMap(deferredTools, visibleToolNames);
  if (!map) return instructions;
  const guidance = options.proxy
    ? RUNTIME_PROXY_TOOL_SEARCH_INVENTORY_FOOTER
    : "Use veryfront__tool_search with a listed query before calling a deferred tool.";
  const renderedMap = options.proxy ? proxyDiscoveryGuidance(map) : map;
  if (typeof instructions === "string") return `${instructions}\n\n${guidance}${renderedMap}`;
  return concatPrivateArrays(instructions, [{ role: "system", content: guidance + renderedMap }]);
}

/**
 * Render the deferred catalog.
 *
 * Kept out of the callable list on purpose. The footer above it tells the model
 * that the listed tools are callable now, so a deferred name mixed in would
 * invite a direct call that cannot succeed before the tool is loaded. Descriptions are included
 * because a bare name gives the model nothing to match a task against, which is
 * the whole reason an unloaded tool is worth mentioning at all.
 */
function createDeferredToolSection(
  deferredTools: readonly DeferredToolSummary[],
  visibleToolNames: readonly string[],
): string {
  const { map, summaries } = createToolGroupMap(deferredTools, visibleToolNames);
  const displayedToolCount = Math.min(summaries.length, MAX_DEFERRED_TOOL_SUMMARIES);
  const entries = joinPrivateArray(
    mapPrivateArray(
      slicePrivateArray(summaries, 0, displayedToolCount),
      (tool) => {
        const description = tool.description === undefined
          ? undefined
          : tool.description.length > MAX_DEFERRED_TOOL_DESCRIPTION_LENGTH
          ? `${privateTextSlice(tool.description, 0, MAX_DEFERRED_TOOL_DESCRIPTION_LENGTH)}...`
          : tool.description;
        return description === undefined || description.length === 0
          ? `- ${tool.name}`
          : `- ${tool.name}: ${description}`;
      },
    ),
    "\n",
  );
  const omittedCount = summaries.length - displayedToolCount;
  const omittedGuidance = omittedCount > 0
    ? `\n\n${omittedCount} additional authorized deferred tools are omitted from this prompt.`
    : "";

  const descriptions = entries ? `\n\n${entries}${omittedGuidance}` : "";
  return `\n\n${RUNTIME_DEFERRED_TOOL_HEADER}${descriptions}${map}\n\n${RUNTIME_DEFERRED_TOOL_FOOTER}`;
}

function createRuntimeToolInventoryMessage(
  toolNames: readonly string[],
  deferredTools: readonly DeferredToolSummary[],
  proxy = false,
): ChatSystemMessage {
  const toolList = toolNames.length > 0
    ? joinPrivateArray(mapPrivateArray(toolNames, (toolName) => `- ${toolName}`), "\n")
    : "- none";
  const deferredSection = deferredTools.length > 0
    ? createDeferredToolSection(deferredTools, toolNames)
    : "";

  return {
    role: "system",
    content: `${RUNTIME_TOOL_INVENTORY_HEADER}

${toolList}

${getRuntimeToolInventoryFooter(toolNames, proxy)}${
      proxy ? proxyDiscoveryGuidance(deferredSection) : deferredSection
    }`,
  };
}

function removeFlattenedRuntimeToolInventory(instructions: string): string {
  const headerIndex = privateTextLastIndexOf(instructions, RUNTIME_TOOL_INVENTORY_HEADER);
  if (headerIndex < 0) {
    return instructions;
  }

  const inventory = privateTextSlice(instructions, headerIndex);
  // A deferred section, when present, is the last thing written, so it carries
  // the terminator. Missing it here would leave the previous inventory in place
  // and append a second one on the next step.
  const terminatesInventory = privateTextEndsWith(inventory, RUNTIME_TOOL_INVENTORY_FOOTER) ||
    privateTextEndsWith(inventory, RUNTIME_EMPTY_TOOL_INVENTORY_FOOTER) ||
    privateTextEndsWith(inventory, RUNTIME_TOOL_SEARCH_INVENTORY_FOOTER) ||
    privateTextEndsWith(inventory, LEGACY_RUNTIME_TOOL_SEARCH_INVENTORY_FOOTER) ||
    privateTextEndsWith(inventory, RUNTIME_DEFERRED_TOOL_FOOTER) ||
    privateTextEndsWith(inventory, RUNTIME_PROXY_TOOL_SEARCH_INVENTORY_FOOTER) ||
    privateTextEndsWith(inventory, RUNTIME_PROXY_DEFERRED_TOOL_FOOTER);
  if (
    !privateTextStartsWith(inventory, `${RUNTIME_TOOL_INVENTORY_HEADER}\n\n- `) ||
    !terminatesInventory
  ) {
    return instructions;
  }

  return privateTextTrimEnd(privateTextSlice(instructions, 0, headerIndex));
}

function removeStructuredRuntimeToolInventory(
  message: ChatSystemMessage,
): ChatSystemMessage | undefined {
  const content = removeFlattenedRuntimeToolInventory(message.content);
  if (content === message.content) {
    return message;
  }
  return content.length > 0 ? { ...message, content } : undefined;
}

/** Returns whether instructions already carry a hosted runtime tool inventory. */
export function hasRuntimeToolInventory(
  instructions: string | readonly ChatSystemMessage[],
): boolean {
  return typeof instructions === "string"
    ? removeFlattenedRuntimeToolInventory(instructions) !== instructions
    : somePrivateArray(
      instructions,
      (message) => removeFlattenedRuntimeToolInventory(message.content) !== message.content,
    );
}

/**
 * Applies runtime tool inventory.
 *
 * `deferredTools` names capabilities the model is authorized to use but cannot
 * call yet. Listing them is what keeps an authorized tool from being invisible:
 * a tool absent from both the provider tool list and this inventory cannot even
 * be searched for, because the model has no reason to believe it exists.
 */
export function withRuntimeToolInventory(
  instructions: string | readonly ChatSystemMessage[],
  toolNames: readonly string[],
  deferredTools: readonly DeferredToolSummary[] = [],
  options: { proxy?: boolean } = {},
): ChatSystemMessage[] {
  const inventoryMessage = createRuntimeToolInventoryMessage(
    toolNames,
    deferredTools,
    options.proxy,
  );
  if (typeof instructions === "string") {
    const baseInstructions = removeFlattenedRuntimeToolInventory(instructions);
    return baseInstructions.length > 0
      ? [{ role: "system", content: baseInstructions }, inventoryMessage]
      : [inventoryMessage];
  }

  const baseInstructions = filterPrivateArray(
    mapPrivateArray(instructions, removeStructuredRuntimeToolInventory),
    (message): message is ChatSystemMessage => message !== undefined,
  );
  return concatPrivateArrays(baseInstructions, [inventoryMessage]);
}

/** Flatten system instructions helper. */
export function flattenSystemInstructions(instructions: readonly ChatSystemMessage[]): string {
  return joinPrivateArray(
    filterPrivateArray(
      mapPrivateArray(instructions, (message) => privateTextTrim(message.content)),
      (content) => content.length > 0,
    ),
    "\n\n",
  );
}
