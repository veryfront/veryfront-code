import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { Agent } from "./types.ts";
import type { readOwnAgentVisibility } from "./agent-visibility.ts";

type Sharing = ReturnType<typeof readOwnAgentVisibility>;
const snapshots = createPrivateWeakStore<object, { config: object; sharing: Sharing }>();
const getOwnConfigDescriptor = Object.getOwnPropertyDescriptor;

/** @internal Record the factory snapshot without importing the project runtime. */
export function recordAgentSharingSnapshot(agent: Agent, sharing: Sharing): void {
  snapshots.set(agent, { config: agent.config, sharing });
}

/** @internal Read only the original agent and config snapshot. */
export function readAgentSharingSnapshot(agent: Agent): Sharing | undefined {
  const saved = snapshots.get(agent);
  if (saved && getOwnConfigDescriptor(agent, "config")?.value === saved.config) {
    return saved.sharing;
  }
}
