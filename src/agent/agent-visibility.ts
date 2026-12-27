import { CONFIG_INVALID } from "#veryfront/errors";
import type { AgentConfig } from "./types.ts";
import type { UndeclaredAgentSettings } from "./runtime-agent-config.ts";

/** @deprecated Preserved for compatibility. The account publication controls availability. */
export type AgentVisibility = NonNullable<UndeclaredAgentSettings["visibility"]>;

/** The visibility an agent has when its definition does not set one. */
export const DEFAULT_AGENT_VISIBILITY: AgentVisibility = "account";

/**
 * Validate an authored `visibility` value. `undefined` stays unset, so the
 * definition keeps the difference between an omitted and an explicit value.
 */
export function parseAgentVisibility(
  value: unknown,
  agentId: string | undefined,
): AgentVisibility | undefined {
  if (value === undefined || value === "account" || value === "project") return value;
  throw CONFIG_INVALID.create({
    detail: `Agent${agentId ? ` "${agentId}"` : ""} "visibility" must be "account" or "project".`,
  });
}

/** Validate an authored `listed` value. `undefined` stays unset. */
export function parseAgentListed(value: unknown, agentId: string | undefined): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw CONFIG_INVALID.create({
    detail: `Agent${agentId ? ` "${agentId}"` : ""} "listed" must be true or false.`,
  });
}

/** Read the deprecated field for compatibility, applying the `"account"` default. */
export function resolveAgentVisibility(config: { visibility?: AgentVisibility }): AgentVisibility {
  return config.visibility ?? DEFAULT_AGENT_VISIBILITY;
}

/** Resolve whether people can pick the agent directly; sub-agents set `listed: false`. */
export function resolveAgentListed(config: { listed?: boolean }): boolean {
  return config.listed ?? true;
}

/**
 * Read `visibility` and `listed` from a definition's own data properties only.
 * An inherited value (a polluted prototype), a getter or a non-enumerable field
 * is never trusted: an inherited or non-enumerable value is ignored, an accessor is rejected.
 * The result is validated and frozen, so no later read can see another value.
 */
export function readOwnAgentVisibility(
  config: Pick<AgentConfig, "listed"> & Pick<UndeclaredAgentSettings, "visibility">,
  agentId: string | undefined,
): Readonly<{ visibility?: AgentVisibility; listed?: boolean }> {
  const own = (key: "visibility" | "listed"): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(config, key);
    if (!descriptor?.enumerable) return undefined;
    if (!Object.hasOwn(descriptor, "value")) {
      const label = agentId ? `Agent "${agentId}"` : "Agent";
      throw CONFIG_INVALID.create({
        detail: `${label} "${key}" must be a plain value.`,
      });
    }
    return descriptor.value;
  };
  const visibility = parseAgentVisibility(own("visibility"), agentId);
  const listed = parseAgentListed(own("listed"), agentId);
  // Null prototype, both keys explicit: a polluted Object.prototype cannot
  // supply a value for an omitted field.
  const snapshot = Object.create(null) as { visibility?: AgentVisibility; listed?: boolean };
  snapshot.visibility = visibility;
  snapshot.listed = listed;
  return Object.freeze(snapshot);
}

/** Replace `visibility` and `listed` with the validated own values, read-only. */
export function lockAgentSharing<T extends object>(
  target: T,
  sharing: ReturnType<typeof readOwnAgentVisibility>,
): T {
  for (const key of ["visibility", "listed"] as const) {
    // Descriptors also read inherited flags. Pin both flags even when the
    // spread already created a writable field, and keep omitted fields hidden.
    const descriptor = {
      __proto__: null,
      value: sharing[key],
      enumerable: sharing[key] !== undefined,
      writable: false,
      configurable: false,
    };
    Object.defineProperty(target, key, descriptor);
  }
  return target;
}
