/**
 * `useAppModeAgent`: which agent an app-mode `<Chat>` shows, and whether any
 * agent can answer it.
 *
 * With an `agentId` from app code this is just that agent's metadata. Without
 * one the chat resolves the agent the app exposes, so a page does not repeat
 * an id it would have to keep in step with `agents/` — the bug this exists
 * for is a renamed agent leaving `<Chat agentId="assistant">` pointing at
 * nothing.
 *
 * Resolution decides the *identity* the chat shows, never the agent the
 * request runs: an unbound AG-UI route resolves the app's agent server-side
 * from the same registry, and a bound one answers as the agent it names. The
 * chat therefore sends no resolved id, and cannot show one agent while
 * another answers.
 *
 * @module react/components/chat/chat/hooks/use-app-mode-agent
 */
import { useAppAgent } from "#veryfront/agent/react/use-app-agent.ts";
import { useChatAgent, type UseChatAgentResult } from "./use-chat-agent.ts";

/**
 * Resolve the agent behind an app-mode chat.
 *
 * @param api The chat's AG-UI route, asked whether it has an agent at all.
 * @param agentId The id app code named, or `undefined` to resolve the app's.
 */
export function useAppModeAgent(
  api: string,
  agentId: string | undefined,
): UseChatAgentResult {
  const resolve = agentId === undefined;
  const { agent: appAgent, agents: appAgents, isLoading } = useAppAgent({ enabled: resolve });

  // `useAppAgent` resolves only an unambiguous agent, so with several this is
  // `null` and the chat shows no identity, exactly as it did before resolution
  // existed: guessing one would claim an identity the route need not answer as.
  const listedAgent = resolve ? appAgent : null;
  // The app exposes nothing to resolve. The route has the last word — it may
  // still hold an inline `agent()` — so this only suspects, it does not decide.
  const suspectMissing = resolve && !isLoading && appAgents.length === 0;

  const chatAgent = useChatAgent(api, agentId, listedAgent, suspectMissing);
  return {
    ...chatAgent,
    agentInitializing: (resolve && isLoading) || chatAgent.agentInitializing,
  };
}
