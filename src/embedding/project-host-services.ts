/**
 * Host services for the project code of one isolated request.
 *
 * @module embedding/project-host-services
 */

import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import { HOST_RAG_STORE_SERVICE } from "./host-rag-store.ts";

/**
 * Services a project worker may call while it runs one request.
 *
 * The services act inside `projectDir`, so they exist only for a project the
 * host serves from its own local directory. A hosted runtime can serve many
 * projects from one base directory; there the directory does not identify the
 * project, and no service is offered. Call this in the request's async context.
 */
export function createProjectHostServices(
  projectDir: string,
  isLocalProject: boolean | undefined,
): WorkerHostServices | undefined {
  if (isLocalProject !== true) return undefined;
  // A service runs from a worker message, outside the request's async
  // context. Restore it so the store resolves credentials for this request.
  const runInRequestContext = AsyncLocalStorage.snapshot();
  return {
    [HOST_RAG_STORE_SERVICE]: (call, { signal }) =>
      runInRequestContext(async () => {
        const { runHostRagStoreCall } = await import("./host-rag-store-executor.ts");
        return await runHostRagStoreCall(projectDir, call, signal);
      }),
  };
}
