import { useMemo } from "react";
import type { AgentMetadata } from "./use-agent-metadata.ts";
import { useAgents } from "./use-agents.ts";

/** Options accepted by {@link useAppAgent}. */
export interface UseAppAgentOptions {
  /**
   * Pick this agent instead of resolving one. An id the project does not
   * expose resolves to `null`, the same as an app with no agent.
   */
  agentId?: string;
  /** When `false`, the request is skipped and the hook stays idle. Defaults to `true`. */
  enabled?: boolean;
}

/** Result returned from {@link useAppAgent}. */
export interface UseAppAgentResult {
  /** The resolved agent, or `null` while it loads and when none resolves. */
  agent: AgentMetadata | null;
  /** Every agent the app offers, sorted by name. Drives a switcher. */
  agents: AgentMetadata[];
  /** `true` while the agents request is in flight. */
  isLoading: boolean;
  /** The last request error, or `null`. */
  error: Error | null;
  /** Re-run the request. */
  refetch: () => void;
}

/**
 * Resolve the agent the app chats with, so app code does not repeat an agent
 * id it would have to keep in step with `agents/`.
 *
 * An app with one agent gets that agent whatever its id. An app with several
 * gets the first by name, and `agents` carries the rest for a switcher (see
 * `<ChatAgentPicker>`). Sub-agents marked `listed: false` are left out, as in
 * `GET /api/agents`.
 *
 * `<Chat>` resolves the same way when it is given no `agentId`, so a page
 * needs this hook only for what sits outside the chat, such as the tab title:
 *
 * ```tsx
 * const { agent } = useAppAgent();
 * return (
 *   <>
 *     <Head><title>{agent?.name ?? "Chat"}</title></Head>
 *     <Chat className="h-screen" />
 *   </>
 * );
 * ```
 */
export function useAppAgent(options: UseAppAgentOptions = {}): UseAppAgentResult {
  const { agentId, enabled = true } = options;
  const { agents, isLoading, error, refetch } = useAgents({ enabled });

  const agent = useMemo(() => pickAppAgent(agents, agentId), [agents, agentId]);

  return { agent, agents, isLoading, error, refetch };
}

/**
 * Pick the app's agent out of the agents it offers: the named one, else the
 * only one, else the first of several (the list is sorted by name).
 */
export function pickAppAgent(
  agents: AgentMetadata[],
  agentId?: string,
): AgentMetadata | null {
  if (agentId !== undefined) {
    return agents.find((agent) => agent.id === agentId) ?? null;
  }
  return agents[0] ?? null;
}
