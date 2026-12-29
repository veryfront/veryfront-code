import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

// A protocol constraint, independent of permission or approval policy. Some tools
// reconcile the provider's original call envelope during their execution.
const directIdentity = createPrivateWeakStore<object, true>();

/** Retain this tool's own provider call identity in schema-free loading modes. */
export function markDirectToolIdentity<T extends object>(tool: T): T {
  directIdentity.set(tool, true);
  return tool;
}

/** Read private protocol provenance without trusting a public name or field. */
export function hasDirectToolIdentity(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && directIdentity.get(tool) === true;
}

/** Carry the protocol constraint across the tool-to-provider definition boundary. */
export function inheritDirectToolIdentity<T extends object>(source: unknown, target: T): T {
  return hasDirectToolIdentity(source) ? markDirectToolIdentity(target) : target;
}
