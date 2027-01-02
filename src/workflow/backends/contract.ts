/**
 * The contract for a custom workflow backend.
 *
 * Implement `WorkflowBackend` to keep workflow runs in a store of your own, and
 * pass it as `backend` to `createWorkflowClient`. Optional methods add a
 * capability. Use the `has...Support` checks to find out which ones a backend
 * has. This contract can change in a minor release.
 *
 * @beta
 * @module workflow/backend
 * @example Check a backend before you use `waitForEvent` or `delay`
 * ```ts
 * import { MemoryBackend } from "veryfront/workflow";
 * import { hasEventWaitSupport, type WorkflowBackend } from "veryfront/workflow/backend";
 *
 * const backend: WorkflowBackend = new MemoryBackend();
 * if (!hasEventWaitSupport(backend)) throw new Error("Event waits need another backend");
 * ```
 */

export {
  hasChildRunWaitBoundaryUpdateSupport,
  hasEventWaitSupport,
  hasRunObservationSupport,
  hasTerminalRunRetentionSupport,
  hasWorkerSupport,
} from "./types.ts";
export type {
  PersistedPendingApproval,
  PersistedPendingEventWait,
  RunEventDeliveryClaim,
  RunEventEnvelope,
  TerminalRunRetentionBatch,
  TerminalRunRetentionCandidate,
  WithChildRunWaitBoundaryUpdateSupport,
  WithTerminalRunRetentionSupport,
  WorkflowBackend,
  WorkflowQueueDelivery,
  WorkflowRunObservation,
  WorkflowRunObservedState,
  WorkflowRunStateSnapshot,
  WorkflowRunUpdate,
} from "./types.ts";
export type {
  ApprovalDecision,
  Checkpoint,
  PendingApproval,
  RunFilter,
  WorkflowChildRunWaitBoundary,
  WorkflowQueueItem,
} from "../types.ts";
