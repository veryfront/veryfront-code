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
   * The app offers no agent to answer with. A project API worker holds no
   * agent registry, so this is also what every id looks like there, and the
   * request is handed to the host rather than refused.
   */
  | { kind: "unresolved" }
  /** The id names an agent the app does not offer, so the request is refused. */
  | { kind: "refused" };

/**
 * Resolve the agent for an AG-UI request whose route named none.
 *
 * With no id, the app's first agent answers — the only one for the starter,
 * and `agents/` order for an app that grew a second. With an id, the request
 * gets that agent as long as the app offers it.
 *
 * An id the app no longer defines falls back to the app's own agents instead
 * of answering 404. That is the renamed-agent case this whole path exists
 * for: a stored conversation keeps the id it was started with, and a route
 * that names no agent is by definition "whichever agent this app offers".
 * An id the app deliberately hides is refused, not fallen back from.
 */
export function resolveAppAgent(requestedAgentId: string | undefined): AppAgentResolution {
  // A realm without a registry, such as a project API worker, answers the
  // registry reads by throwing. That is an unresolved agent, not a failure:
  // the request is handed to the host, which holds the agents.
  try {
    const agentIds = getAppAgentIds();

    if (requestedAgentId !== undefined) {
      const requested = getAgent(requestedAgentId);
      if (requested) {
        return isAppAgent(requested) ? { kind: "agent", agent: requested } : { kind: "refused" };
      }
    }

    if (agentIds.length === 0) return { kind: "unresolved" };
    const agent = getAgent(agentIds[0]!);
    return agent ? { kind: "agent", agent } : { kind: "unresolved" };
  } catch {
    return { kind: "unresolved" };
  }
}
