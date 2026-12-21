/**
 * `useChatAgent`: the agent behind an app-mode `<Chat agentId>`. Loads its
 * metadata and works out whether any agent can answer the chat at all.
 *
 * @module react/components/chat/chat/hooks/use-chat-agent
 */
import * as React from "react";
import { csrfMutationHeaders } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import { AGENT_CHECK_HEADER, isAgentNotFoundResponse } from "#veryfront/agent/ag-ui/agent-check.ts";
import { type AgentMetadata, useAgentMetadata } from "#veryfront/agent/react/use-agent-metadata.ts";
import { AGENT_NOT_FOUND } from "#veryfront/errors/error-registry/agent.ts";
import { isVeryfrontErrorInstance } from "#veryfront/errors/types.ts";

/** The line a chat shows when no agent can answer it. */
export const CHAT_UNAVAILABLE_MESSAGE = "This chat isn't available right now.";

/** Result of `useChatAgent`. */
export interface UseChatAgentResult {
  agent: AgentMetadata | null;
  /**
   * App mode owns the loading signal: from the very first paint until the
   * agent resolves (or errors) the chat renders its skeleton, never an idle
   * placeholder first. Keyed off "agent not yet here" rather than the metadata
   * hook's `isLoading` flag so there is no one-frame gap on mount. It also
   * covers the agent check, so a composer that is about to lock never flashes.
   */
  agentInitializing: boolean;
  /** Set when no agent can answer the chat: the line to show in its place. */
  unavailable: string | undefined;
}

/**
 * Ask the chat route itself whether it has an agent. Agent metadata alone is
 * no proof: a route built from an inline `agent()` answers without a
 * registered id. The agent check runs nothing on the route.
 */
async function chatRouteHasNoAgent(api: string, signal: AbortSignal): Promise<boolean> {
  try {
    return await isAgentNotFoundResponse(
      await fetch(api, {
        method: "POST",
        headers: csrfMutationHeaders(api, {
          headers: { accept: "application/json", [AGENT_CHECK_HEADER]: "1" },
        }),
        signal,
      }),
    );
  } catch {
    return false;
  }
}

/** Load the chat's agent and decide whether the chat can be answered. */
export function useChatAgent(api: string, agentId: string | undefined): UseChatAgentResult {
  const { agent, error } = useAgentMetadata(agentId);
  // Metadata says the project has no such agent; the chat route has the last word.
  const suspected = Boolean(agentId) && isVeryfrontErrorInstance(error) &&
    error.slug === AGENT_NOT_FOUND.slug;
  const key = `${api}\n${agentId ?? ""}`;
  const [checked, setChecked] = React.useState<{ key: string; missing: boolean } | null>(null);

  React.useEffect(() => {
    if (!suspected) return;
    const abortController = new AbortController();
    void chatRouteHasNoAgent(api, abortController.signal).then((missing) => {
      if (abortController.signal.aborted) return;
      if (missing) {
        // Name the cause for whoever can fix it; the line on the page stays general.
        console.warn(
          `[Veryfront] <Chat agentId="${agentId}"> has no agent to answer it: ` +
            `GET /api/agents/${agentId} and POST ${api} both answered 404 "Agent not found". ` +
            "Use the id of an agent the project defines, in the page and in the AG-UI route.",
        );
      }
      setChecked({ key, missing });
    });
    return () => abortController.abort();
  }, [suspected, api, agentId, key]);

  // The check's answer for this route and agent, once it is in.
  const answer = suspected && checked?.key === key ? checked : null;
  const checking = suspected && answer === null;
  return {
    agent,
    agentInitializing: Boolean(agentId) && !agent && (!error || checking),
    unavailable: answer?.missing ? CHAT_UNAVAILABLE_MESSAGE : undefined,
  };
}
