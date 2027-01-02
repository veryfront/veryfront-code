/**
 * Integration calls of project code that runs apart from its server.
 *
 * A project worker has no credential. It sends these calls through the server,
 * which decides who is calling and what the call may reach.
 *
 * @module integrations/host-integration-tools
 */

import type { RemoteIntegrationToolDiscoveryResult } from "./remote-tools.ts";

/** @internal What a project worker asks of its server. Only the name and the arguments travel. */
export interface HostIntegrationTools {
  run(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown>;
  list(signal: AbortSignal | undefined): Promise<RemoteIntegrationToolDiscoveryResult>;
}

let hostIntegrationTools: HostIntegrationTools | undefined;

/** @internal Send the integration calls of this process through its server. A project worker calls this once. */
export function enableHostIntegrationTools(tools: HostIntegrationTools | undefined): void {
  hostIntegrationTools = tools;
}

/** @internal The server's integration calls, in a project worker only. */
export function getHostIntegrationTools(): HostIntegrationTools | undefined {
  return hostIntegrationTools;
}
