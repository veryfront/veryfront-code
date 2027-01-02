import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { concatPrivateArrays, pushPrivateArray } from "#veryfront/security/private-array.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { readOwnDataProperty } from "./data-property-descriptor.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import type { AgentSystem } from "../types.ts";
import { isProxyDirectToolDefinition, type ToolExposurePlan } from "./tool-exposure.ts";
import { withProxyToolInputs, withToolSignatures } from "./tool-signature.ts";
import { privateTextCharCodeAt } from "#veryfront/security/private-text.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";

const Row = Uint16Array;
const fill = Uint16Array.prototype.fill;
const apply = Reflect.apply;
const sort = Array.prototype.sort;

function nameOf(tool: ToolDefinition): string | undefined {
  try {
    const name = readOwnDataProperty(tool, "name", "tool");
    return typeof name === "string" && name.length <= 256 &&
        testPrivateRegExp(/^[A-Za-z0-9_.:-]+$/, name)
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

function compactSignature(name: string, tool: ToolDefinition): string | undefined {
  const [match] = withToolSignatures([{ name, description: "", status: "available" as const }], [
    tool,
  ], []);
  return match?.signature;
}

const MAX_RESTORED_FUNCTIONS = 10;

/** Keep the reminder local to the provider request and recheck availability on each step. */
export function withRestoredProxyTools(prompt: AgentSystem, plan: ToolExposurePlan): AgentSystem {
  const names = plan.restoredToolNames;
  if (!plan.proxy || !names?.length) return prompt;
  const functions = createPrivateMap<string, ToolDefinition>();
  for (let i = 0; i < plan.deferred.length; i++) {
    const tool = plan.deferred[i]!;
    const name = nameOf(tool);
    if (
      name && plan.loadedToolNames.has(name) && !isProxyDirectToolDefinition(tool) &&
      !isRuntimeProviderSchemaHiddenTool(tool)
    ) {
      functions.set(name, tool);
    }
  }
  let lines = "";
  let count = 0;
  for (let i = names.length - 1; i >= 0 && count < MAX_RESTORED_FUNCTIONS; i--) {
    const name = names[i]!;
    const tool = functions.get(name);
    if (!tool) continue;
    lines += `\n- ${name}${compactSignature(name, tool) ?? ""}`;
    count++;
  }
  if (!lines) return prompt;
  const content =
    `Already discovered in this conversation. You can use veryfront__tool_call with { name, input } for these functions without another search:${lines}`;
  return typeof prompt === "string"
    ? `${prompt}\n\n${content}`
    : concatPrivateArrays(prompt, [{ role: "system", content }]);
}

/** Expected inputs without schema defaults, descriptions or values. */
export function proxyInputGuidance(tool: ToolDefinition): string {
  const name = nameOf(tool);
  if (!name) return "The target input contract cannot be summarized.";
  const [match] = withProxyToolInputs(
    [{ name, description: "", status: "available" as const }],
    [tool],
    [],
  );
  if (match?.signature) return `Expected input: ${name}${match.signature}.`;
  return match?.inputs
    ? `Expected input for ${name}: ${match.inputs}.`
    : "The target requires its full server-side input contract; no compact signature is available.";
}

// Four-edit band bounds typo matching independently of catalog schema sizes.
function distance(left: string, right: string): number {
  if (Math.abs(left.length - right.length) > 4) return 5;
  let previous = new Row(right.length + 1);
  apply(fill, previous, [5]);
  for (let j = 0; j <= Math.min(right.length, 4); j++) previous[j] = j;
  for (let i = 1; i <= left.length; i++) {
    const current = new Row(right.length + 1);
    apply(fill, current, [5]);
    current[0] = i;
    let best = 5;
    for (let j = Math.max(1, i - 4); j <= Math.min(right.length, i + 4); j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! +
          (privateTextCharCodeAt(left, i - 1) === privateTextCharCodeAt(right, j - 1) ? 0 : 1),
      );
      best = Math.min(best, current[j]!);
    }
    if (best > 4) return 5;
    previous = current;
  }
  return previous[right.length]!;
}

/** Suggest current discoverable server names without loading or authorizing them. */
export function proxyUnknownToolGuidance(
  name: string,
  authorized: readonly ToolDefinition[],
): string {
  const fallback = "Search the current authorized catalog before calling a tool.";
  if (!name || name.length > 256) return fallback;
  const nearby: { name: string; distance: number }[] = [];
  const seen = createPrivateSet<string>();
  for (let i = 0; i < Math.min(authorized.length, 4096); i++) {
    let tool: ToolDefinition;
    try {
      tool = readOwnDataProperty(authorized, i, "catalog") as ToolDefinition;
      if (
        !nameOf(tool) || isRuntimeProviderSchemaHiddenTool(tool) ||
        isProxyDirectToolDefinition(tool)
      ) continue;
    } catch {
      continue;
    }
    const candidate = nameOf(tool);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const edits = distance(name, candidate);
    if (edits <= 4) pushPrivateArray(nearby, { name: candidate, distance: edits });
  }
  apply(sort, nearby, [
    (a: { name: string; distance: number }, b: { name: string; distance: number }) => {
      if (a.distance !== b.distance) return a.distance - b.distance;
      if (a.name === b.name) return 0;
      return a.name < b.name ? -1 : 1;
    },
  ]);
  let names = "";
  for (let i = 0; i < Math.min(3, nearby.length); i++) {
    names += `${i ? ", " : ""}${nearby[i]!.name}`;
  }
  return names
    ? `Closest authorized names: ${names}. Search the exact name before calling it.`
    : fallback;
}
