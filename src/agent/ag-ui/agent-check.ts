/**
 * The agent check: a request that asks an AG-UI route whether it has an agent
 * to run, without running it.
 *
 * `createAgUiHandler` answers a `POST` that carries this header before it
 * reads the body: `204` with its percent-encoded id in `x-agent-id` when the
 * route has an agent, and the same
 * `404 { "error": "Agent not found" }` a real request gets when it has none.
 * `<Chat>` sends it once when agent metadata says the agent does not exist, so
 * a page whose route cannot answer says so instead of accepting messages.
 *
 * Browser-safe: no imports.
 *
 * @module agent/ag-ui/agent-check
 */

/**
 * Request header that marks an agent check. Its value is not read. The name
 * stays outside the `x-veryfront-` namespace, which is reserved for
 * infrastructure and removed from a request before route code sees it.
 */
export const AGENT_CHECK_HEADER = "x-agent-check";

/** Percent-encoded id of the agent that answers this route, returned on a successful check. */
export const AGENT_CHECK_ID_HEADER = "x-agent-id";

/** The `error` of the `404` body an AG-UI route and agent metadata answer for a missing agent. */
export const AGENT_NOT_FOUND_RESPONSE_ERROR = "Agent not found";

/** Whether `request` is an agent check. */
export function isAgentCheckRequest(request: Request): boolean {
  return request.headers.has(AGENT_CHECK_HEADER);
}

/** Whether `response` is the answer for a missing agent. */
export async function isAgentNotFoundResponse(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "error" in body &&
      body.error === AGENT_NOT_FOUND_RESPONSE_ERROR;
  } catch {
    return false;
  }
}
