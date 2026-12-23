import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import type { RemoteToolSource } from "#veryfront/tool";

const remoteToolSourceStorage = createPrivateAsyncLocalStorage<RemoteToolSource[]>();

/** Return the exact request-scoped remote tool sources active at this runtime boundary. */
export function getActiveRuntimeRemoteToolSources(): RemoteToolSource[] | undefined {
  return remoteToolSourceStorage.getStore();
}

/** Establish the exact remote tool sources available to nested local execution. */
export function runWithExactRuntimeRemoteToolSources<T>(
  sources: RemoteToolSource[],
  fn: () => T,
): T {
  return remoteToolSourceStorage.run(sources, fn);
}

/** Preserve the active source boundary when this runtime has no boundary of its own. */
export function runWithRuntimeRemoteToolSources<T>(
  sources: RemoteToolSource[] | undefined,
  fn: () => T,
): T {
  return sources === undefined ? fn() : remoteToolSourceStorage.run(sources, fn);
}

const inlineMcpServersBlockedStorage = createPrivateAsyncLocalStorage<true>();

/**
 * Whether the run this code executes in blocks inline MCP servers: the `mcpServers` with an HTTP transport an agent
 * declares in its own code. A Cloud project sets this per run; a delegated child agent inherits it.
 */
export function isInlineMcpServersBlockedInContext(): boolean {
  return inlineMcpServersBlockedStorage.getStore() === true;
}

/** Run `fn` with inline MCP servers blocked for it and every agent it invokes, or as is when `blocked` is false. */
export function runWithInlineMcpServersBlocked<T>(blocked: boolean, fn: () => T): T {
  return blocked ? inlineMcpServersBlockedStorage.run(true, fn) : fn();
}
