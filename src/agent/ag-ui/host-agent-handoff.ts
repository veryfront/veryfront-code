/**
 * Hand an AG-UI agent request from a project API worker back to its host.
 *
 * The host discovers a project's agents and registers them in its own realm,
 * next to their tools, model credentials and per-request inference admission.
 * A project API worker runs the route module but has no agent registry, so
 * `createAgUiHandler(agentId)` cannot resolve the agent there. Inside an API
 * worker it returns a placeholder response tagged with a handoff instead. The
 * worker reports the handoff in place of the placeholder, and the host runs
 * the agent for the same request in that request's project scope, streaming
 * the AG-UI response from the host.
 *
 * Only the worker script enables handoff. Everywhere else, and whenever a
 * route reads or wraps the placeholder instead of returning it, the
 * placeholder is an ordinary 404 "Agent not found" response.
 *
 * @module agent/ag-ui/host-agent-handoff
 */

import type { HostAgentBeforeStream } from "./host-agent-before-stream.ts";

const apply = Reflect.apply;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const weakMapDelete = WeakMap.prototype.delete;
const objectFreeze = Object.freeze;
const createJsonResponse = Response.json.bind(Response);

/** An agent request the host must run on behalf of a project API worker. */
export interface HostAgentHandoff {
  /**
   * The agent the route named. Absent when the route named none: the host
   * then resolves the app's agent for this request, and refuses an id the app
   * does not offer.
   */
  readonly agentId?: string;
  /** The request the route passed to the AG-UI handler, body unread. */
  readonly request: Request;
  /** Handler context, resolved in the worker before the handoff. */
  readonly context?: Record<string, unknown>;
  /** What the route's `beforeStream` returned, when it has one. */
  readonly beforeStream?: HostAgentBeforeStream;
}

export const HOST_AGENT_ADMISSION = "agent-admission";

interface AgentAdmission {
  agentId?: string;
  requestedAgentId?: string;
  model?: string;
}

type CheckAgent = (input: AgentAdmission) => Promise<unknown>;
let checkAgent: CheckAgent | undefined;
const handoffs = new NativeWeakMap<object, HostAgentHandoff>();

/** Enable handoff for this realm. Only the project worker script calls this. */
export function enableHostAgentHandoff(check: CheckAgent): void {
  checkAgent = check;
}

/** Whether an unresolved agent id should be handed to the host. */
export function isHostAgentHandoffEnabled(): boolean {
  return checkAgent !== undefined;
}

/** Check the host registry before invoking project callbacks in the worker. */
export async function checkHostAgent(input: AgentAdmission): Promise<Response | string[]> {
  const result = await checkAgent!(input);
  if (Array.isArray(result) && result.every((name) => typeof name === "string")) return result;
  const { body, status, headers } = result as {
    body: string;
    status: number;
    headers: HeadersInit;
  };
  return new Response(body, { status, headers });
}

/**
 * Create the placeholder response a route returns for a handed-off agent.
 * Its status and body match the response for an unknown agent, so a route
 * that does not return it unchanged sees the same result as before.
 */
export function createHostAgentHandoffResponse(handoff: HostAgentHandoff): Response {
  const response = createJsonResponse({ error: "Agent not found" }, { status: 404 });
  apply(weakMapSet, handoffs, [
    response,
    objectFreeze({
      ...(handoff.agentId === undefined ? {} : { agentId: handoff.agentId }),
      request: handoff.request,
      ...(handoff.context === undefined ? {} : { context: handoff.context }),
      ...(handoff.beforeStream === undefined ? {} : { beforeStream: handoff.beforeStream }),
    }),
  ]);
  return response;
}

/** Claim the handoff a route response carries, at most once. */
export function takeHostAgentHandoff(value: unknown): HostAgentHandoff | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  const handoff = apply(weakMapGet, handoffs, [value]) as HostAgentHandoff | undefined;
  if (handoff) apply(weakMapDelete, handoffs, [value]);
  return handoff;
}
