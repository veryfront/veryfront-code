/**
 * Resolve the agent an app chats with when its code names none.
 *
 * A single-agent app should not repeat its agent's id in the page, the AG-UI
 * route and the tab title: renaming the agent then breaks the published chat.
 * `createAgUiHandler()` without an id, and `<Chat>` without an `agentId`,
 * resolve the agent from what the project registers instead.
 *
 * The app's agents are the listed ones. A sub-agent (`listed: false`) is not
 * picked directly here, exactly as it is left out of `GET /api/agents`; it
 * stays callable as a delegate.
 *
 * @module agent/ag-ui/app-agent
 */
import { getAgent, getAllAgentIds } from "../composition/index.ts";
import type { Agent } from "../types.ts";

/** Whether this agent is one the app offers people directly. */
export function isAppAgent(agent: Agent | undefined): agent is Agent {
  return Boolean(agent) && agent?.config.listed !== false;
}

/** Ids of the agents the app offers, in registration order. */
export function getAppAgentIds(): string[] {
  return getAllAgentIds().filter((id) => isAppAgent(getAgent(id)));
}

/** What resolving the app's agent produced. */
export type AppAgentResolution =
  /** The agent to run this request with. */
  | { kind: "agent"; agent: Agent }
  /**
   * No agent here answers for the id. A project API worker holds no agent
   * registry, so this is also what an unresolved id looks like there, and the
   * request is handed to the host rather than refused.
   */
  | { kind: "unresolved" }
  /** The id names an agent the app does not offer, so the request is refused. */
  | { kind: "refused" }
  /** The app offers several agents and the request named none of them. */
  | { kind: "ambiguous"; agentIds: string[] };

/**
 * Resolve the agent for an AG-UI request whose route named none.
 *
 * With an id, the request gets that agent as long as the app offers it. With
 * no id, the app's only agent answers; several leave the choice to the
 * request, so it must name one.
 */
export function resolveAppAgent(requestedAgentId: string | undefined): AppAgentResolution {
  // A realm without a registry, such as a project API worker, answers the
  // registry reads by throwing. That is an unresolved agent, not a failure:
  // the request is handed to the host, which holds the agents.
  try {
    if (requestedAgentId !== undefined) {
      const agent = getAgent(requestedAgentId);
      if (!agent) return { kind: "unresolved" };
      return isAppAgent(agent) ? { kind: "agent", agent } : { kind: "refused" };
    }

    const agentIds = getAppAgentIds();
    if (agentIds.length === 0) return { kind: "unresolved" };
    if (agentIds.length > 1) return { kind: "ambiguous", agentIds };

    const agent = getAgent(agentIds[0]!);
    return agent ? { kind: "agent", agent } : { kind: "unresolved" };
  } catch {
    return { kind: "unresolved" };
  }
}
