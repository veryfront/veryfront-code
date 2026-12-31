import type { WorkflowBackend } from "./types.ts";

/**
 * A backend that can save the end of one step together with the start of the next. Internal: it is
 * not part of `WorkflowBackend`, which projects can implement.
 */
export interface JoinsSettledSaves {
  /** Whether the save may be joined at this boundary; see `DAGExecutorConfig`. */
  canJoinSettledSave?: (runId: string) => boolean;
}

export function canJoinSettledSave(backend: WorkflowBackend, runId: string): boolean {
  return (backend as WorkflowBackend & JoinsSettledSaves).canJoinSettledSave?.(runId) === true;
}
