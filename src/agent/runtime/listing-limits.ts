/**
 * Tighter listing limits for the MCP servers of an agent that a project worker describes.
 *
 * @module agent/runtime/listing-limits
 */

import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { RemoteMCPListLimits } from "#veryfront/tool/remote-mcp.ts";
import type { AgentMcpServerConfig } from "../types.ts";

/** A list of a hundred tools usually takes a few hundred kilobytes. */
export const WORKER_MCP_LIST_LIMITS: RemoteMCPListLimits = {
  pageBytes: 2 * 1024 * 1024,
  totalCharacters: 4 * 1024 * 1024,
};

const limits = createPrivateWeakStore<AgentMcpServerConfig, RemoteMCPListLimits>();

/** List the tools of this server with the limits for project workers. */
export function limitWorkerMcpListing(server: AgentMcpServerConfig): void {
  limits.set(server, WORKER_MCP_LIST_LIMITS);
}

/** Keep the limits of `server` for a changed copy of it. */
export function keepMcpListLimits<Server extends AgentMcpServerConfig>(
  server: AgentMcpServerConfig,
  copy: Server,
): Server {
  const own = limits.get(server);
  if (own) limits.set(copy, own);
  return copy;
}

export function getMcpListLimits(server: AgentMcpServerConfig): RemoteMCPListLimits | undefined {
  return limits.get(server);
}
