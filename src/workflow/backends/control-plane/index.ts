/**
 * Keeps the progress of one workflow run in the control plane.
 *
 * The control plane gives a run to one execution at a time and refuses every other one, so the
 * run's state can live in memory here and only its changes need saving. A change counts once the
 * save is confirmed: callers wait for it, and so do reads that follow it.
 *
 * @module workflow/backends/control-plane
 */

import type { JoinsSettledSaves } from "../settled-save.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import type { Checkpoint, WorkflowChildRunWaitBoundary, WorkflowRun } from "../../types.ts";
import { loadMemoryRunState, MemoryBackend, readMemoryRunState } from "../memory.ts";
import type { WorkflowBackend, WorkflowRunUpdate } from "../types.ts";
import {
  entryName,
  fromProgressEntries,
  toProgressEntries,
  WORKFLOW_PROGRESS_FORMAT,
  type WorkflowProgressEntry,
} from "./run-state-entries.ts";

export interface SavedWorkflowProgress {
  /** 0 when nothing was saved yet. */
  version: number;
  format: number | null;
  entries: WorkflowProgressEntry[];
}

export interface WorkflowProgressCommit {
  baseVersion: number;
  format: number;
  put: WorkflowProgressEntry[];
  delete: { kind: string; key: string }[];
}

/** Where the progress is saved. `commit` retries on its own until it knows the outcome. */
export interface WorkflowProgressStore {
  load(): Promise<SavedWorkflowProgress>;
  commit(changes: WorkflowProgressCommit): Promise<{ version: number }>;
}

/** This execution no longer owns the run: it was cancelled, ended, or given to another execution. */
export class WorkflowProgressOwnershipLostError extends Error {
  constructor() {
    super("This execution no longer owns the workflow run");
    this.name = "WorkflowProgressOwnershipLostError";
  }
}

export interface ControlPlaneWorkflowBackendConfig {
  store: WorkflowProgressStore;
  runId: string;
  /** Credential of this execution. It replaces the one of the execution that saved the progress. */
  token: string;
  memory?: ConstructorParameters<typeof MemoryBackend>[0];
}

const TERMINAL: ReadonlySet<WorkflowRun["status"]> = new Set(["completed", "failed", "cancelled"]);

function endsRun(patch: WorkflowRunUpdate): boolean {
  return patch.status !== undefined && TERMINAL.has(patch.status);
}

/**
 * The answer to an ending that could not be saved because the run belongs to someone else. A
 * cancelled execution may finish cleanly. For any other ending the answer is "not applied", so
 * that the workflow's completion and error callbacks do not run for it.
 */
function unsavedEnding(patch: WorkflowRunUpdate): boolean {
  return patch.status === "cancelled";
}

function onlyHeartbeat(patch: WorkflowRunUpdate): boolean {
  const fields = Object.keys(patch);
  return fields.length === 1 && fields[0] === "heartbeatAt";
}

/**
 * Backend for one dispatched run. It has no queue and no retention: the control plane dispatches
 * runs and deletes their progress.
 */
export class ControlPlaneWorkflowBackend implements WorkflowBackend, JoinsSettledSaves {
  readonly supportsRunPatchKeyMerge = true;
  /** Set by the owner of the execution, which knows when the run may stop at a boundary. */
  canJoinSettledSave?: (runId: string) => boolean;
  readonly #config: ControlPlaneWorkflowBackendConfig;
  #memory: MemoryBackend;
  /** Last confirmed value of every entry. */
  #saved = new Map<string, WorkflowProgressEntry>();
  #version = 0;
  #ownershipLost = false;
  /** Operations run one at a time, so a save never misses or overtakes a change. */
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(config: ControlPlaneWorkflowBackendConfig) {
    this.#config = config;
    this.#memory = new MemoryBackend(config.memory);
  }

  /** Read what an earlier execution saved. */
  static async open(
    config: ControlPlaneWorkflowBackendConfig,
  ): Promise<ControlPlaneWorkflowBackend> {
    const backend = new ControlPlaneWorkflowBackend(config);
    const saved = await config.store.load();
    if (saved.format !== null && saved.format > WORKFLOW_PROGRESS_FORMAT) {
      throw ORCHESTRATION_ERROR.create({
        detail: `The saved workflow progress has format ${saved.format}; ` +
          `this server reads up to format ${WORKFLOW_PROGRESS_FORMAT}`,
      });
    }
    backend.#version = saved.version;
    for (const entry of saved.entries) backend.#saved.set(entryName(entry), entry);
    if (saved.entries.length > 0) backend.#loadSaved();
    return backend;
  }

  #loadSaved(): void {
    loadMemoryRunState(
      this.#memory,
      fromProgressEntries(this.#saved.values(), this.#config.token),
    );
  }

  #inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #read<T>(operation: (memory: MemoryBackend) => Promise<T>): Promise<T> {
    return this.#inOrder(() => operation(this.#memory));
  }

  /**
   * Apply a change and save it. With `whenLost`, the change ends the run: it is then applied here
   * even after this server lost the run, so that nothing keeps waiting for it, and `whenLost` is
   * the answer. The control plane has its own outcome.
   */
  #change<T>(
    operation: (memory: MemoryBackend) => Promise<T>,
    whenLost?: { answer: T },
  ): Promise<T> {
    return this.#inOrder(async () => {
      if (this.#ownershipLost) {
        if (whenLost) {
          await operation(this.#memory);
          return whenLost.answer;
        }
        throw this.#ownershipLostError();
      }
      const result = await operation(this.#memory);
      try {
        await this.#save();
      } catch (error) {
        if (error instanceof WorkflowProgressOwnershipLostError) {
          this.#ownershipLost = true;
          if (whenLost) return whenLost.answer;
          throw this.#ownershipLostError(error);
        }
        // Not saved, for example because a step result is too large. Forget it here too, so the run
        // can still be saved as failed.
        this.#memory = new MemoryBackend(this.#config.memory);
        if (this.#saved.size > 0) this.#loadSaved();
        throw error;
      }
      return result;
    });
  }

  #ownershipLostError(cause?: Error) {
    return ORCHESTRATION_ERROR.create({
      detail: `Lost execution ownership for run "${this.#config.runId}"`,
      ...(cause ? { cause } : {}),
    });
  }

  async #save(): Promise<void> {
    const state = readMemoryRunState(this.#memory, this.#config.runId);
    if (state === null) return;
    const current = new Map(toProgressEntries(state).map((entry) => [entryName(entry), entry]));
    const put = [...current].filter(([name, entry]) => this.#saved.get(name)?.value !== entry.value)
      .map(([, entry]) => entry);
    const deleted = [...this.#saved].filter(([name]) => !current.has(name))
      .map(([, { kind, key }]) => ({ kind, key }));
    if (put.length === 0 && deleted.length === 0) return;
    const { version } = await this.#config.store.commit({
      baseVersion: this.#version,
      format: WORKFLOW_PROGRESS_FORMAT,
      put,
      delete: deleted,
    });
    this.#version = version;
    this.#saved = current;
  }

  // Locks and heartbeats guard against other executions. The control plane does that, so they stay
  // here, and never wait for a save: one that is delayed would end the run.
  readonly #locks = new MemoryBackend();

  acquireLock(runId: string, duration: number) {
    return this.#locks.acquireLock(runId, duration);
  }
  releaseLock(runId: string, lockId?: string) {
    return this.#locks.releaseLock(runId, lockId);
  }
  extendLock(runId: string, duration: number, lockId?: string) {
    return this.#ownershipLost
      ? Promise.resolve(false)
      : this.#locks.extendLock(runId, duration, lockId);
  }
  isLocked(runId: string) {
    return this.#locks.isLocked(runId);
  }

  prepareNodeStatesForPersistence(
    runId: string | undefined,
    nodeStates: WorkflowRun["nodeStates"],
  ) {
    return this.#memory.prepareNodeStatesForPersistence(runId, nodeStates);
  }

  createRun(run: WorkflowRun): Promise<void> {
    if (run.id !== this.#config.runId) {
      return Promise.reject(
        ORCHESTRATION_ERROR.create({ detail: "This backend keeps one workflow run only" }),
      );
    }
    return this.#change(async (memory) => {
      if (await memory.getRun(run.id)) {
        throw ORCHESTRATION_ERROR.create({
          detail: `Workflow run "${run.id}" already has saved progress`,
        });
      }
      await memory.createRun(run);
    });
  }
  getRun(runId: string) {
    return this.#read((memory) => memory.getRun(runId));
  }
  updateRun(runId: string, patch: WorkflowRunUpdate) {
    if (onlyHeartbeat(patch)) return Promise.resolve();
    return this.#change(
      (memory) => memory.updateRun(runId, patch),
      endsRun(patch) ? { answer: undefined } : undefined,
    );
  }
  updateRunIfStatus(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    patch: WorkflowRunUpdate,
  ) {
    if (onlyHeartbeat(patch)) return Promise.resolve(!this.#ownershipLost);
    return this.#change(
      (memory) => memory.updateRunIfStatus(runId, expectedStatuses, patch),
      endsRun(patch) ? { answer: unsavedEnding(patch) } : undefined,
    );
  }
  updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: WorkflowRunUpdate,
  ) {
    if (onlyHeartbeat(patch)) return Promise.resolve(!this.#ownershipLost);
    return this.#change(
      (memory) =>
        memory.updateRunIfStatusAndWorker(runId, expectedStatuses, expectedWorkerId, patch),
      endsRun(patch) ? { answer: unsavedEnding(patch) } : undefined,
    );
  }
  updateRunIfChildWaitBoundary(
    runId: string,
    expectedBoundary: readonly WorkflowChildRunWaitBoundary[],
    patch: WorkflowRunUpdate,
    expectedWorkerId?: string,
  ) {
    return this.#change(
      (memory) =>
        memory.updateRunIfChildWaitBoundary(runId, expectedBoundary, patch, expectedWorkerId),
      endsRun(patch) ? { answer: unsavedEnding(patch) } : undefined,
    );
  }
  restoreRunStateIfStatus(...args: Parameters<MemoryBackend["restoreRunStateIfStatus"]>) {
    return this.#change((memory) => memory.restoreRunStateIfStatus(...args));
  }
  listRuns(...args: Parameters<MemoryBackend["listRuns"]>) {
    return this.#read((memory) => memory.listRuns(...args));
  }

  // A run that paused continues from its saved state. Checkpoints only help this execution.
  saveCheckpoint(runId: string, checkpoint: Checkpoint) {
    return this.#read((memory) => memory.saveCheckpoint(runId, checkpoint));
  }
  saveCheckpointIfStatusAndWorker(
    ...args: Parameters<MemoryBackend["saveCheckpointIfStatusAndWorker"]>
  ) {
    return this.#read((memory) => memory.saveCheckpointIfStatusAndWorker(...args));
  }
  getLatestCheckpoint(runId: string) {
    return this.#read((memory) => memory.getLatestCheckpoint(runId));
  }
  getCheckpoints(runId: string) {
    return this.#read((memory) => memory.getCheckpoints(runId));
  }

  savePendingApproval(...args: Parameters<MemoryBackend["savePendingApproval"]>) {
    return this.#change((memory) => memory.savePendingApproval(...args));
  }
  savePendingApprovalIfAbsent(...args: Parameters<MemoryBackend["savePendingApprovalIfAbsent"]>) {
    return this.#change((memory) => memory.savePendingApprovalIfAbsent(...args));
  }
  savePendingApprovalIfStatusAndWorker(
    ...args: Parameters<MemoryBackend["savePendingApprovalIfStatusAndWorker"]>
  ) {
    return this.#change((memory) => memory.savePendingApprovalIfStatusAndWorker(...args));
  }
  updatePendingApproval(...args: Parameters<MemoryBackend["updatePendingApproval"]>) {
    return this.#change((memory) => memory.updatePendingApproval(...args));
  }
  getPendingApprovals(runId: string) {
    return this.#read((memory) => memory.getPendingApprovals(runId));
  }
  getPendingApproval(runId: string, approvalId: string) {
    return this.#read((memory) => memory.getPendingApproval(runId, approvalId));
  }
  updateApproval(...args: Parameters<MemoryBackend["updateApproval"]>) {
    return this.#change((memory) => memory.updateApproval(...args));
  }
  listApprovalDecisionClaims(runId?: string) {
    return this.#read((memory) => memory.listApprovalDecisionClaims(runId));
  }
  reserveApprovalDecisionClaim(...args: Parameters<MemoryBackend["reserveApprovalDecisionClaim"]>) {
    return this.#change((memory) => memory.reserveApprovalDecisionClaim(...args));
  }
  releaseApprovalDecisionClaim(...args: Parameters<MemoryBackend["releaseApprovalDecisionClaim"]>) {
    return this.#change((memory) => memory.releaseApprovalDecisionClaim(...args));
  }
  finalizeApprovalDecision(...args: Parameters<MemoryBackend["finalizeApprovalDecision"]>) {
    return this.#change((memory) => memory.finalizeApprovalDecision(...args));
  }
  listPendingApprovals(...args: Parameters<MemoryBackend["listPendingApprovals"]>) {
    return this.#read((memory) => memory.listPendingApprovals(...args));
  }

  savePendingEventWait(...args: Parameters<MemoryBackend["savePendingEventWait"]>) {
    return this.#change((memory) => memory.savePendingEventWait(...args));
  }
  savePendingEventWaitIfStatusAndWorker(
    ...args: Parameters<MemoryBackend["savePendingEventWaitIfStatusAndWorker"]>
  ) {
    return this.#change((memory) => memory.savePendingEventWaitIfStatusAndWorker(...args));
  }
  getPendingEventWaits(runId: string) {
    return this.#read((memory) => memory.getPendingEventWaits(runId));
  }
  listPendingEventWaits() {
    return this.#read((memory) => memory.listPendingEventWaits());
  }
  resolvePendingEventWait(...args: Parameters<MemoryBackend["resolvePendingEventWait"]>) {
    return this.#change((memory) => memory.resolvePendingEventWait(...args));
  }
  restorePendingEventWait(...args: Parameters<MemoryBackend["restorePendingEventWait"]>) {
    return this.#change((memory) => memory.restorePendingEventWait(...args));
  }
  listTimedEventWaitClaims(runId?: string) {
    return this.#read((memory) => memory.listTimedEventWaitClaims(runId));
  }
  reserveTimedEventWaitClaim(...args: Parameters<MemoryBackend["reserveTimedEventWaitClaim"]>) {
    return this.#change((memory) => memory.reserveTimedEventWaitClaim(...args));
  }
  finalizeTimedEventWaitClaim(...args: Parameters<MemoryBackend["finalizeTimedEventWaitClaim"]>) {
    return this.#change((memory) => memory.finalizeTimedEventWaitClaim(...args));
  }

  appendRunEvent(...args: Parameters<MemoryBackend["appendRunEvent"]>) {
    return this.#change((memory) => memory.appendRunEvent(...args));
  }
  removeRunEvent(...args: Parameters<MemoryBackend["removeRunEvent"]>) {
    return this.#change((memory) => memory.removeRunEvent(...args));
  }
  peekRunEvent(...args: Parameters<MemoryBackend["peekRunEvent"]>) {
    return this.#read((memory) => memory.peekRunEvent(...args));
  }
  takeRunEvent(...args: Parameters<MemoryBackend["takeRunEvent"]>) {
    return this.#change((memory) => memory.takeRunEvent(...args));
  }
  claimRunEventForWait(...args: Parameters<MemoryBackend["claimRunEventForWait"]>) {
    return this.#change((memory) => memory.claimRunEventForWait(...args));
  }
  listRunEventDeliveryClaims(runId?: string) {
    return this.#read((memory) => memory.listRunEventDeliveryClaims(runId));
  }
  reserveRunEventDeliveryClaim(...args: Parameters<MemoryBackend["reserveRunEventDeliveryClaim"]>) {
    return this.#change((memory) => memory.reserveRunEventDeliveryClaim(...args));
  }
  restoreRunEvent(...args: Parameters<MemoryBackend["restoreRunEvent"]>) {
    return this.#change((memory) => memory.restoreRunEvent(...args));
  }
  restoreRunEventDelivery(...args: Parameters<MemoryBackend["restoreRunEventDelivery"]>) {
    return this.#change((memory) => memory.restoreRunEventDelivery(...args));
  }
  finalizeRunEventDelivery(...args: Parameters<MemoryBackend["finalizeRunEventDelivery"]>) {
    return this.#change((memory) => memory.finalizeRunEventDelivery(...args));
  }
  hasRunEventDeliveryReceipt(...args: Parameters<MemoryBackend["hasRunEventDeliveryReceipt"]>) {
    return this.#read((memory) => memory.hasRunEventDeliveryReceipt(...args));
  }

  destroy(): Promise<void> {
    return this.#inOrder(() => this.#memory.destroy());
  }
}
