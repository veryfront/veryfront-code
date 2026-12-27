import type { Agent } from "#veryfront/agent/types.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import type { DiscoveryResult } from "./types.ts";
import { isNormalizedAgentEntrypointPath } from "./agent-entrypoint-path.ts";

// Keep source identity with the discovery generation. A different project can
// register the same ID while a cached result is still in use.
type Inventory = Map<string, { path: string; agent: Agent }>;
const sources = createPrivateWeakStore<DiscoveryResult, Inventory | undefined>();

/** @internal Only a directory scan can supply a release inventory. */
export function beginAgentInventory(result: DiscoveryResult): void {
  sources.set(result, createPrivateMap());
}

/** @internal A duplicate invalidates the inventory even if discovery keeps the first agent. */
export function recordAgentSource(
  result: DiscoveryResult,
  id: string,
  file: string,
  baseDir: string,
): void {
  const inventory = sources.get(result);
  if (!inventory) return;
  const agent = result.agents.get(id);
  const local = file.startsWith("file://") ? file.slice(7) : file;
  const prefix = baseDir ? `${baseDir}/` : "";
  const path = local.slice(prefix.length);
  if (
    !agent || inventory.has(id) || !local.startsWith(prefix) ||
    !isNormalizedAgentEntrypointPath(path)
  ) {
    sources.set(result, undefined);
    return;
  }
  inventory.set(id, { path, agent });
}

/** @internal Withhold evidence when the agent phase did not complete. */
export function finishAgentInventory(result: DiscoveryResult, complete: boolean): void {
  if (!complete) sources.set(result, undefined);
}

/** @internal Read only the original agent registered for each path. */
export function discoveredAgentSources(result: DiscoveryResult) {
  const inventory = sources.get(result);
  if (!inventory || inventory.size !== result.agents.size) return;
  for (const [id, entry] of inventory) {
    if (result.agents.get(id) !== entry.agent) return;
  }
  return inventory;
}
