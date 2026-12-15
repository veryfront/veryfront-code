import { serverLogger } from "#veryfront/utils";
import { reapTerminalRuns, type WorkflowBackend } from "#veryfront/workflow";

/** Finished workflow runs are deleted from the runtime store after this long. */
export const WORKFLOW_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const BATCH_LIMIT = 100;
const MAX_BATCHES = 5;

/**
 * Delete finished runs older than the retention window from one project's store.
 *
 * Run state has no TTL, so without this the runtime Valkey grows until it
 * refuses writes. Cleanup never fails the run that triggered it.
 *
 * @returns Number of runs deleted.
 */
export async function reapExpiredWorkflowRuns(
  backend: WorkflowBackend,
  nowMs: number,
): Promise<number> {
  const completedBefore = new Date(nowMs - WORKFLOW_RUN_RETENTION_MS);
  let deleted = 0;
  try {
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const result = await reapTerminalRuns(backend, { completedBefore, limit: BATCH_LIMIT });
      if (!result.supported) break;
      deleted += result.deleted;
      if (!result.hasMore) break;
    }
  } catch (error) {
    serverLogger.warn("[workflow-run-retention] Failed to delete expired workflow runs", {
      deleted,
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
  return deleted;
}
