/**
 * Account visibility and listing of an agent definition.
 *
 * `visibility` says whether a Production deploy publishes the agent to the
 * account (`"account"`, the default) or keeps it in its project (`"project"`).
 * `listed: false` marks a sub-agent: it is never listed or shared in the
 * account, whatever `visibility` says.
 *
 * @module
 */
import { CONFIG_INVALID } from "#veryfront/errors";

/** Agent visibility values accepted in an agent definition. */
export const AGENT_VISIBILITY_VALUES = ["account", "project"] as const;

/** Whether a Production deploy publishes the agent to the account or keeps it in the project. */
export type AgentVisibility = typeof AGENT_VISIBILITY_VALUES[number];

/** Visibility of an agent definition that does not set one. */
export const DEFAULT_AGENT_VISIBILITY: AgentVisibility = "account";

const arrayIncludes = Array.prototype.includes;

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Validate an agent definition's `visibility` value.
 *
 * @param value - The raw value from TypeScript config or Markdown frontmatter.
 * @param agentId - The agent id named in the error.
 * @returns The value, or `undefined` when it is not set.
 * @throws CONFIG_INVALID when the value is set and is not `"account"` or `"project"`.
 */
export function parseAgentVisibility(
  value: unknown,
  agentId?: string,
): AgentVisibility | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && Reflect.apply(arrayIncludes, AGENT_VISIBILITY_VALUES, [value])) {
    return value as AgentVisibility;
  }
  throw CONFIG_INVALID.create({
    detail: `Agent ${agentId ? `"${agentId}" ` : ""}"visibility" must be "account" or "project", ` +
      `got ${describeValue(value)}.`,
  });
}

/**
 * Validate an agent definition's `listed` value.
 *
 * @param value - The raw value from TypeScript config or Markdown frontmatter.
 * @param agentId - The agent id named in the error.
 * @returns The value, or `undefined` when it is not set.
 * @throws CONFIG_INVALID when the value is set and is not a boolean.
 */
export function parseAgentListed(value: unknown, agentId?: string): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw CONFIG_INVALID.create({
    detail: `Agent ${agentId ? `"${agentId}" ` : ""}"listed" must be true or false, ` +
      `got ${describeValue(value)}.`,
  });
}

/** Resolve an agent's visibility, defaulting to `"account"`. */
export function resolveAgentVisibility(config: { visibility?: AgentVisibility }): AgentVisibility {
  return config.visibility ?? DEFAULT_AGENT_VISIBILITY;
}

/** Whether an agent is listed in the account. Sub-agents set `listed: false`. */
export function isAgentListed(config: { listed?: boolean }): boolean {
  return config.listed !== false;
}
