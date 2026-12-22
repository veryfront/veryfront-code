/**
 * Resolve app-mode chat metadata only when the configured route confirms its identity.
 * @module react/components/chat/chat/hooks/use-app-mode-agent
 */
import * as React from "react";
import {
  AGENT_CHECK_HEADER,
  AGENT_CHECK_ID_HEADER,
  isAgentNotFoundResponse,
} from "#veryfront/agent/ag-ui/agent-check.ts";
import { useAppAgent } from "#veryfront/agent/react/use-app-agent.ts";
import {
  CHAT_UNAVAILABLE_MESSAGE,
  useChatAgent,
  type UseChatAgentResult,
} from "./use-chat-agent.ts";

/** Resolve display metadata without changing which agent a request runs. */
export function useAppModeAgent(
  api: string,
  agentId: string | undefined,
): UseChatAgentResult {
  const resolve = agentId === undefined;
  const { agent: appAgent, isLoading } = useAppAgent({ enabled: resolve });
  const [checked, setChecked] = React.useState<
    {
      api: string;
      id: string | null;
      missing: boolean;
    } | null
  >(null);

  React.useEffect(() => {
    if (!resolve) return;
    const controller = new AbortController();
    void (async () => {
      let id: string | null = null;
      let missing = false;
      try {
        const response = await fetch(api, {
          method: "POST",
          headers: { accept: "application/json", [AGENT_CHECK_HEADER]: "1" },
          signal: controller.signal,
        });
        missing = await isAgentNotFoundResponse(response);
        if (response.status === 204) id = response.headers.get(AGENT_CHECK_ID_HEADER);
      } catch {
        // A legacy or unavailable route cannot attest an identity. Keep chat usable.
      }
      if (!controller.signal.aborted) setChecked({ api, id, missing });
    })();
    return () => controller.abort();
  }, [api, resolve]);

  const answer = resolve && checked?.api === api ? checked : null;
  // Public metadata describes this chat only if the route confirms the same id.
  // Inline, unlisted, legacy and unavailable routes never borrow another agent's identity.
  const listedAgent = appAgent && answer?.id === encodeURIComponent(appAgent.id) ? appAgent : null;
  const chatAgent = useChatAgent(api, agentId, resolve ? listedAgent : null);
  return {
    ...chatAgent,
    agentInitializing: (resolve && (isLoading || answer === null)) || chatAgent.agentInitializing,
    unavailable: answer?.missing ? CHAT_UNAVAILABLE_MESSAGE : chatAgent.unavailable,
  };
}
