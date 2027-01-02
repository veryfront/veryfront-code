/**
 * Groups the requests for the URL and credentials of MCP servers, so that an agent whose functions run in
 * another process asks for them together.
 *
 * @module agent/runtime/mcp-ask-scope
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** One listing of an agent's servers, or one request to a single server. */
export interface McpAskScope {
  /** The listing goes on to the agent's other servers. */
  readonly listsAll: boolean;
  /** What is left of the time for the functions. Requests to the servers do not use it up. */
  timeLeftMs: number;
  /** What each agent asked for and did not use yet. Cleared when the scope ends. */
  readonly asked: Map<object, unknown>;
}

/** The time all functions of one scope have together, with the wait for a worker. */
export const MCP_ASK_TIMEOUT_MS = 60_000;

const scopes = new AsyncLocalStorage<McpAskScope>();
// Captured before project code runs, which shares these globals in one process.
const { run, getStore } = AsyncLocalStorage.prototype;
const { apply } = Reflect;

export function getMcpAskScope(): McpAskScope | undefined {
  return apply(getStore, scopes, []);
}

async function runInScope<T>(listsAll: boolean, request: () => Promise<T>): Promise<T> {
  const scope: McpAskScope = {
    listsAll,
    timeLeftMs: MCP_ASK_TIMEOUT_MS,
    asked: new Map(),
  };
  try {
    return await (apply(run, scopes, [scope, request]) as Promise<T>);
  } finally {
    // Work that outlives the request keeps the scope, and not the credentials in it.
    scope.asked.clear();
  }
}

/** Run `list`, which lists several servers one after the other. It joins a listing around it. */
export function withMcpListingScope<T>(list: () => Promise<T>): Promise<T> {
  return getMcpAskScope()?.listsAll ? list() : runInScope(true, list);
}

/** Run the listing of one server. It joins the listing of several servers around it. */
export function withMcpServerListingScope<T>(list: () => Promise<T>): Promise<T> {
  return getMcpAskScope()?.listsAll ? list() : runInScope(false, list);
}

/** Run one tool call, which asks only for the server it goes to. */
export function withMcpCallScope<T>(call: () => Promise<T>): Promise<T> {
  return runInScope(false, call);
}
