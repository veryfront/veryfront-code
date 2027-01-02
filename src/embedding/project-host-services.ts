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
 * For a project the host serves from its own local directory, the store is the
 * file inside `projectDir`. A hosted runtime can serve many projects from one
 * base directory; there the directory does not identify the project, so the
 * store is the Veryfront Cloud store of the project and token that the request
 * itself carries. Call this in the request's async context.
 */
export function createProjectHostServices(
  projectDir: string,
  isLocalProject: boolean | undefined,
): WorkerHostServices {
  // A service runs from a worker message, outside the request's async
  // context. Restore it so the store resolves credentials for this request.
  const runInRequestContext = AsyncLocalStorage.snapshot();
  if (isLocalProject === true) {
    return {
      [HOST_RAG_STORE_SERVICE]: (call, { signal }) =>
        runInRequestContext(async () => {
          const { runHostRagStoreCall } = await import("./host-rag-store-executor.ts");
          return await runHostRagStoreCall(projectDir, call, signal);
        }),
    };
  }
  // One runner counts the calls of this request.
  let runner:
    | Promise<
      ReturnType<
        typeof import("./host-cloud-rag-store-executor.ts").createHostCloudRagStoreRunner
      >
    >
    | undefined;
  return {
    [HOST_RAG_STORE_SERVICE]: (call, { signal }) =>
      runInRequestContext(async () => {
        runner ??= import("./host-cloud-rag-store-executor.ts").then((module) =>
          module.createHostCloudRagStoreRunner()
        );
        return await (await runner)(call, signal);
      }),
  };
}
