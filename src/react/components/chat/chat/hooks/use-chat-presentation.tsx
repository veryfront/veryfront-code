/**
 * `useChatPresentation`: what an app-mode `<Chat>` shows of its agent — the
 * empty state, the prompt-suggestion chips and the header identity — folded
 * from the resolved agent and whatever the consumer passed.
 *
 * A consumer-supplied value always wins; these are defaults, not overrides.
 *
 * @module react/components/chat/chat/hooks/use-chat-presentation
 */
import * as React from "react";
import {
  type AgentMetadata,
  getAgentPromptSuggestionItems,
} from "#veryfront/agent/react/use-agent-metadata.ts";
import type { ChatProps } from "../chat-props.ts";
import { AgentAvatar } from "../composition/agent-avatar.tsx";

/** What an app-mode chat renders of its agent. */
export interface ChatPresentation {
  emptyState: ChatProps["emptyState"];
  suggestions: ChatProps["suggestions"];
  agent: ChatProps["agent"];
}

/**
 * Fold the resolved agent into the presentation props `<ControlledChat>` takes.
 *
 * @param agent The agent the chat resolved, or `null` while it loads.
 * @param overrides What the consumer passed for the same three props.
 */
export function useChatPresentation(
  agent: AgentMetadata | null,
  overrides: Pick<ChatProps, "agent" | "emptyState" | "suggestions">,
): ChatPresentation {
  const { agent: userAgent, emptyState, suggestions } = overrides;

  // Agent-driven empty state: avatar + name, shown once the agent resolves
  // (the skeleton covers the load, so the generic "What can I help with?"
  // placeholder never flashes).
  const derivedEmptyState = React.useMemo(() => {
    if (emptyState) return emptyState;
    if (!agent) return undefined;
    return {
      icon: (
        <AgentAvatar
          name={agent.name}
          avatarUrl={agent.avatarUrl ?? undefined}
          className="size-12"
        />
      ),
      title: agent.name,
    };
  }, [emptyState, agent]);

  // Chips show the short `title`; the click sends the full `prompt`.
  const suggestionItems = React.useMemo(
    () => getAgentPromptSuggestionItems(agent),
    [agent],
  );

  return {
    emptyState: derivedEmptyState,
    suggestions: suggestions ?? (suggestionItems.length > 0 ? suggestionItems : undefined),
    agent: agent || userAgent
      ? {
        ...(agent
          ? {
            name: agent.name,
            avatarUrl: agent.avatarUrl ?? undefined,
            description: agent.description ?? undefined,
          }
          : {}),
        ...userAgent,
      }
      : undefined,
  };
}
