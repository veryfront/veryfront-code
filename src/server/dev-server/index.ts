/**
 * Server Dev Server
 *
 * @module server/dev-server
 */

export { DevServer } from "./server.ts";
export { OptimizedFileWatcher } from "./file-watcher.ts";
export type {
  DevServerHandler,
  DevServerOptions,
  FileWatcherMetrics,
  RouteDirectory,
} from "./types.ts";

import { sealPlatformRemoteMCPToolSourceFactory } from "#veryfront/tool/platform-source-claim.ts";
import type { DevServerOptions } from "./types.ts";
import type { DevServer } from "./server.ts";

/** Starts dev server. */
export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
  // Close the platform MCP source claim before any project code can load.
  sealPlatformRemoteMCPToolSourceFactory();
  const { DevServer } = await import("./server.ts");
  const server = new DevServer(options);
  await server.start();
  return server;
}
