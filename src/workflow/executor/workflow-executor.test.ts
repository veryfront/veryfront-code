import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import type { Tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { MemoryBackend } from "../backends/memory.ts";
import {
  branch,
  dependsOn,
  parallel,
  step,
  subWorkflow,
  waitForApproval,
  waitForEvent,
  waitForRuns,
  workflow,
} from "../dsl/index.ts";
import { ApprovalManager } from "../runtime/approval-manager.ts";
import type { WorkflowChildRunWaitBoundary, WorkflowRun } from "../types.ts";
import type { WorkflowRunUpdate } from "../backends/types.ts";
import { WorkflowExecutor } from "./workflow-executor.ts";
import { FakeTime } from "#std/testing/time";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  getActiveSourceIntegrationPolicy,
  runWithExactSourceIntegrationPolicy,
} from "#veryfront/integrations/source-policy-context.ts";
import {
  normalizeSourceIntegrationPolicy,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";

const UNRESTRICTED_SOURCE_INTEGRATION_POLICY = normalizeSourceIntegrationPolicy(undefined);

function createTool(id: string, execute: (input: unknown) => unknown | Promise<unknown>): Tool {
  return {
    id,
    type: "function",
    description: `Test tool ${id}`,
    inputSchema: defineSchema((v) => v.object({}).passthrough())(),
    execute: (input) => Promise.resolve(execute(input)),
  };
}

function createRun(workflowId: string): WorkflowRun {
  return {
    id: `run-${workflowId}`,
    workflowId,
    status: "pending",
    input: {},
    nodeStates: {},
    currentNodes: [],
    context: { input: {} },
    checkpoints: [],
    pendingApprovals: [],
    createdAt: new Date(),
    sourceIntegrationPolicy: UNRESTRICTED_SOURCE_INTEGRATION_POLICY,
  };
}

class CompletionRaceBackend extends MemoryBackend {
  interceptNextGet = false;
  readonly completionReadStarted = Promise.withResolvers<void>();
  readonly releaseCompletionRead = Promise.withResolvers<void>();

  override async getRun(runId: string): Promise<WorkflowRun | null> {
    const run = await super.getRun(runId);
    if (this.interceptNextGet) {
      this.interceptNextGet = false;
      this.completionReadStarted.resolve();
      await this.releaseCompletionRead.promise;
    }
    return run;
  }
}

class LosingLockBackend extends MemoryBackend {
  readonly extensionAttempted = Promise.withResolvers<void>();
  releaseCalls = 0;

  override extendLock(_runId: string, _duration: number): Promise<boolean> {
    this.extensionAttempted.resolve();
    return Promise.resolve(false);
  }

  override releaseLock(runId: string): Promise<void> {
    this.releaseCalls++;
    return super.releaseLock(runId);
  }
}

class FailingLockHeartbeatBackend extends MemoryBackend {
  readonly extensionAttempted = Promise.withResolvers<void>();
  releaseCalls = 0;

  override extendLock(_runId: string, _duration: number): Promise<boolean> {
    this.extensionAttempted.resolve();
    return Promise.reject(new Error("lock backend unavailable"));
  }

  override releaseLock(runId: string): Promise<void> {
    this.releaseCalls++;
    return super.releaseLock(runId);
  }
}

class TokenCheckingLockBackend extends MemoryBackend {
  acquiredToken: string | null = null;
  extendedToken: string | undefined;
  extensionCalls = 0;

  override async acquireLock(runId: string, duration: number): Promise<string | null> {
    this.acquiredToken = await super.acquireLock(runId, duration);
    return this.acquiredToken;
  }

  override extendLock(
    runId: string,
    duration: number,
    lockId?: string,
  ): Promise<boolean> {
    this.extensionCalls++;
    this.extendedToken = lockId;
    return super.extendLock(runId, duration, lockId);
  }
}

class FailingOwnerHeartbeatBackend extends MemoryBackend {
  override updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (patch.status === undefined && patch.heartbeatAt !== undefined) {
      return Promise.reject(new Error("owner heartbeat unavailable"));
    }
    return super.updateRunIfStatusAndWorker(
      runId,
      expectedStatuses,
      expectedWorkerId,
      patch,
    );
  }
}

class BoundaryPatchRecordingBackend extends MemoryBackend {
  readonly boundaryContextKeys: string[][] = [];

  override updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (
      patch.status === undefined && patch.nodeStates !== undefined && patch.context !== undefined
    ) {
      this.boundaryContextKeys.push(Object.keys(patch.context).sort());
    }
    return super.updateRunIfStatusAndWorker(runId, expectedStatuses, expectedWorkerId, patch);
  }
}

class ReplacementPatchRecordingBackend extends MemoryBackend {
  readonly boundaryPatches: Array<Partial<WorkflowRun>> = [];

  constructor() {
    super();
    Object.defineProperty(this, "supportsRunPatchKeyMerge", { value: false });
  }

  override updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (patch.status === undefined && patch.nodeStates !== undefined) {
      this.boundaryPatches.push(patch);
    }
    return super.updateRunIfStatusAndWorker(runId, expectedStatuses, expectedWorkerId, patch);
  }
}

class RejectingNodeStateBoundaryBackend extends MemoryBackend {
  override updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (patch.nodeStates !== undefined && patch.status === undefined) {
      return Promise.resolve(false);
    }
    return super.updateRunIfStatusAndWorker(
      runId,
      expectedStatuses,
      expectedWorkerId,
      patch,
    );
  }
}

class ConcurrentSiblingChildRunBackend extends MemoryBackend {
  injected = false;

  override async updateRunIfChildWaitBoundary(
    runId: string,
    expectedBoundary: readonly WorkflowChildRunWaitBoundary[],
    patch: WorkflowRunUpdate,
    expectedWorkerId?: string,
  ): Promise<boolean> {
    if (!this.injected && patch.nodeStates?.children?.status === "completed") {
      this.injected = true;
      await super.updateRun(runId, {
        context: { sibling: { approved: true } },
        nodeStates: {
          sibling: {
            nodeId: "sibling",
            status: "completed",
            attempt: 1,
            output: { approved: true },
          },
        },
      });
    }
    return await super.updateRunIfChildWaitBoundary(
      runId,
      expectedBoundary,
      patch,
      expectedWorkerId,
    );
  }
}

class ReplaceChildBoundaryOnAtomicUpdateBackend extends MemoryBackend {
  replaced = false;

  override async updateRunIfChildWaitBoundary(
    runId: string,
    expectedBoundary: readonly WorkflowChildRunWaitBoundary[],
    patch: WorkflowRunUpdate,
    expectedWorkerId?: string,
  ): Promise<boolean> {
    if (!this.replaced) {
      this.replaced = true;
      await super.updateRun(runId, {
        currentNodes: ["children"],
        nodeStates: {
          children: {
            nodeId: "children",
            status: "running",
            attempt: 2,
            input: { type: "child_run", runIds: ["run_child_b"] },
            _waitInstanceId: "wait-b",
          },
        },
      });
    }
    return await super.updateRunIfChildWaitBoundary(
      runId,
      expectedBoundary,
      patch,
      expectedWorkerId,
    );
  }
}

class CancelOnLockHandoffBackend extends MemoryBackend {
  override async releaseLock(runId: string, lockId?: string): Promise<void> {
    await super.releaseLock(runId, lockId);
    await super.updateRun(runId, { status: "cancelled", completedAt: new Date() });
  }
}

class DelayedCancellationBackend extends MemoryBackend {
  readonly cancellationStarted = Promise.withResolvers<void>();
  readonly persistCancellation = Promise.withResolvers<void>();

  override async updateRunIfStatus(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (patch.status === "cancelled") {
      this.cancellationStarted.resolve();
      await this.persistCancellation.promise;
    }
    return await super.updateRunIfStatus(runId, expectedStatuses, patch);
  }
}

class CancellationCompletionRaceBackend extends MemoryBackend {
  readonly cancellationWriteStarted = Promise.withResolvers<void>();
  readonly releaseCancellationWrite = Promise.withResolvers<void>();
  private delayCancellationWrite = true;

  private async waitBeforeCancellationWrite(patch: Partial<WorkflowRun>): Promise<void> {
    if (patch.status !== "cancelled" || !this.delayCancellationWrite) return;
    this.delayCancellationWrite = false;
    this.cancellationWriteStarted.resolve();
    await this.releaseCancellationWrite.promise;
  }

  override async updateRun(runId: string, patch: Partial<WorkflowRun>): Promise<void> {
    await this.waitBeforeCancellationWrite(patch);
    await super.updateRun(runId, patch);
  }

  override async updateRunIfStatus(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    await this.waitBeforeCancellationWrite(patch);
    return await super.updateRunIfStatus(runId, expectedStatuses, patch);
  }
}

class CleanupTrackingBackend extends MemoryBackend {
  heartbeatUpdates = 0;
  releaseCalls = 0;

  override updateRun(runId: string, patch: Partial<WorkflowRun>): Promise<void> {
    if (Object.keys(patch).length === 1 && patch.heartbeatAt) this.heartbeatUpdates++;
    return super.updateRun(runId, patch);
  }

  override releaseLock(runId: string): Promise<void> {
    this.releaseCalls++;
    return super.releaseLock(runId);
  }
}

class RejectRetryFinalReadBackend extends MemoryBackend {
  private rejectNextRead = false;

  override async updateRunIfStatus(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    const updated = await super.updateRunIfStatus(runId, expectedStatuses, patch);
    if (updated && patch.status === "pending") this.rejectNextRead = true;
    return updated;
  }

  override getRun(runId: string): Promise<WorkflowRun | null> {
    if (this.rejectNextRead) {
      this.rejectNextRead = false;
      return Promise.reject(new Error("retry final run read unavailable"));
    }
    return super.getRun(runId);
  }
}

class RejectSecondRetryDecisionBackend extends MemoryBackend {
  override updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (patch.nodeStates?.second?.status === "completed") {
      return Promise.reject(new Error("second retained decision unavailable"));
    }
    return super.updateRunIfStatusAndWorker(
      runId,
      expectedStatuses,
      expectedWorkerId,
      patch,
    );
  }
}

class RejectSecondDecisionFinalizationBackend extends MemoryBackend {
  secondFinalizationAttempts = 0;

  override finalizeApprovalDecision(runId: string, approvalId: string): Promise<void> {
    if (approvalId === "apr-second") {
      this.secondFinalizationAttempts++;
      if (this.secondFinalizationAttempts === 1) {
        return Promise.reject(new Error("second decision finalization unavailable"));
      }
    }
    return super.finalizeApprovalDecision(runId, approvalId);
  }
}

class RejectFirstCancelledWaitReadBackend extends MemoryBackend {
  private rejectNextWaitRead = true;
  readonly cleanupCompleted = Promise.withResolvers<void>();

  override getPendingEventWaits(
    runId: string,
  ): ReturnType<MemoryBackend["getPendingEventWaits"]> {
    if (this.rejectNextWaitRead) {
      this.rejectNextWaitRead = false;
      return Promise.reject(new Error("cancelled wait read unavailable"));
    }
    return super.getPendingEventWaits(runId);
  }

  override async resolvePendingEventWait(
    runId: string,
    waitId: string,
    status: "delivered" | "expired" | "cancelled",
  ): Promise<boolean> {
    const resolved = await super.resolvePendingEventWait(runId, waitId, status);
    if (resolved && status === "cancelled") this.cleanupCompleted.resolve();
    return resolved;
  }
}

describe("workflow/executor/workflow-executor", () => {
  it("rejects connected durable workflow execution before accessing its backend", async () => {
    let backendCalls = 0;
    class RecordingBackend extends MemoryBackend {
      override createRun(run: WorkflowRun): Promise<void> {
        backendCalls++;
        return super.createRun(run);
      }
      override getRun(runId: string): Promise<WorkflowRun | null> {
        backendCalls++;
        return super.getRun(runId);
      }
    }
    const executor = new WorkflowExecutor({
      backend: new RecordingBackend(),
      enableLocking: false,
    });
    executor.register(
      workflow({
        id: "connected",
        steps: [step("work", { tool: createTool("work", () => "done") })],
      }).definition,
    );
    await runWithRequestContext({
      projectId: "source-b",
      projectSlug: "source-b",
      token: "release-read-token",
      productionMode: true,
      releaseId: "release-b",
    }, () =>
      runWithRuntimeRequestContext({
        projectId: "consumer-a",
        projectSlug: "consumer-a",
        token: "run-token",
        productionMode: false,
      }, async () => {
        for (
          const operation of [
            () => executor.start("connected", {}),
            () => executor.resume("existing-run"),
            () => executor.retry("existing-run"),
            () => executor.executeAsync("existing-run"),
          ]
        ) {
          await assertRejects(
            operation,
            VeryfrontError,
            "Connected runtimes cannot execute durable workflows",
          );
        }
        await runWithRequestContext({
          projectId: "consumer-a",
          projectSlug: "consumer-a",
          token: "run-token",
          productionMode: false,
        }, () =>
          assertRejects(
            () => executor.start("connected", {}),
            VeryfrontError,
            "Connected runtimes cannot execute durable workflows",
          ));
      }));
    assertEquals(backendCalls, 0);
  });

  it("sends only changed context keys to key-merge backends at DAG boundaries", async () => {
    const backend = new BoundaryPatchRecordingBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    executor.register(
      workflow({
        id: "context-boundary-delta",
        steps: [step("work", { tool: createTool("work", () => ({ done: true })) })],
      }).definition,
    );

    const handle = await executor.start("context-boundary-delta", { retained: true });
    await handle.settled();

    assertEquals(backend.boundaryContextKeys.some((keys) => keys.includes("work")), true);
    assertEquals(backend.boundaryContextKeys.some((keys) => keys.includes("input")), false);
  });

  it("omits merge-only deletes from replacement backend patches", async () => {
    const backend = new ReplacementPatchRecordingBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    executor.register(
      workflow({
        id: "replacement-boundary-shape",
        steps: [step("work", { tool: createTool("work", () => ({ done: true })) })],
      }).definition,
    );

    const handle = await executor.start("replacement-boundary-shape", { retained: true });
    await handle.settled();

    assertEquals(backend.boundaryPatches.length > 0, true);
    assertEquals(
      backend.boundaryPatches.every((patch) => !("contextDeletes" in patch)),
      true,
    );
    assertEquals(
      backend.boundaryPatches.every((patch) => !("nodeStateDeletes" in patch)),
      true,
    );
  });

  it("preserves a concurrently completed sibling while consuming child-run waits", async () => {
    const backend = new ConcurrentSiblingChildRunBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    executor.register(
      workflow({
        id: "child-run-sibling-race",
        steps: [waitForRuns("children", { runIds: ["run_child_1"] })],
      }).definition,
    );
    const run: WorkflowRun = {
      ...createRun("child-run-sibling-race"),
      status: "waiting",
      workerId: "worker-1",
      nodeStates: {
        children: {
          nodeId: "children",
          status: "running",
          attempt: 1,
          input: { type: "child_run", runIds: ["run_child_1"] },
          _waitInstanceId: "wait-1",
        },
        sibling: { nodeId: "sibling", status: "running", attempt: 1 },
      },
      currentNodes: ["children"],
    };
    await backend.createRun(run);

    assertEquals(
      await executor.resumeChildRuns(run.id, [{
        nodeId: "children",
        runIds: ["run_child_1"],
        waitInstanceId: "wait-1",
      }]),
      true,
    );

    const completed = await backend.getRun(run.id);
    assertEquals(completed?.status, "completed");
    assertEquals(completed?.nodeStates.sibling?.status, "completed");
    assertEquals(completed?.context.sibling, { approved: true });
  });

  it("does not let a resume validated for an earlier child boundary complete the current one", async () => {
    const backend = new ReplaceChildBoundaryOnAtomicUpdateBackend();
    const executor = new WorkflowExecutor({ backend });
    const run: WorkflowRun = {
      ...createRun("stale-child-run-resume"),
      status: "waiting",
      workerId: "worker-1",
      nodeStates: {
        children: {
          nodeId: "children",
          status: "running",
          attempt: 1,
          input: { type: "child_run", runIds: ["run_child_a"] },
          _waitInstanceId: "wait-a",
        },
      },
      currentNodes: ["children"],
    };
    await backend.createRun(run);

    assertEquals(
      await executor.resumeChildRuns(run.id, [{
        nodeId: "children",
        runIds: ["run_child_a"],
        waitInstanceId: "wait-a",
      }]),
      false,
    );

    const current = await backend.getRun(run.id);
    assertEquals(current?.status, "waiting");
    assertEquals(current?.nodeStates.children?.status, "running");
    assertEquals(current?.nodeStates.children?._waitInstanceId, "wait-b");
    assertEquals(current?.nodeStates.children?.input, {
      type: "child_run",
      runIds: ["run_child_b"],
    });
  });

  it("persists the exact source integration policy when a run starts", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const activeSourceIntegrationPolicy = {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        confluence: { allowedToolIds: ["search_content", "get_page"] },
      },
    } satisfies SourceIntegrationPolicyManifest;
    const sourceIntegrationPolicy = normalizeSourceIntegrationPolicy({
      allow: {
        confluence: { allowedTools: ["search_content", "get_page"] },
      },
    });
    let observedPolicy: unknown;

    executor.register(
      workflow({
        id: "source-policy-start",
        steps: [
          step("observe", {
            tool: createTool("observe", () => {
              observedPolicy = getActiveSourceIntegrationPolicy();
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );

    const handle = await runWithExactSourceIntegrationPolicy(
      activeSourceIntegrationPolicy,
      () => executor.start("source-policy-start", {}),
    );
    await handle.settled();

    const storedRun = await backend.getRun(handle.runId);
    assertExists(storedRun);
    assertEquals(
      (storedRun as WorkflowRun & { sourceIntegrationPolicy: unknown })
        .sourceIntegrationPolicy,
      sourceIntegrationPolicy,
    );
    assertEquals(observedPolicy, sourceIntegrationPolicy);
  });

  it("restores the persisted source policy on resume and intersects a narrower reload", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const persistedPolicy = normalizeSourceIntegrationPolicy({
      allow: {
        confluence: { allowedTools: ["get_page", "search_content"] },
      },
    });
    const reloadedPolicy = normalizeSourceIntegrationPolicy({
      allow: {
        confluence: { allowedTools: ["get_page"] },
        github: {},
      },
    });
    const expectedPolicy = normalizeSourceIntegrationPolicy({
      allow: {
        confluence: { allowedTools: ["get_page"] },
      },
    });
    let observedPolicy: unknown;

    executor.register(
      workflow({
        id: "source-policy-resume",
        steps: [
          step("observe", {
            tool: createTool("observe", () => {
              observedPolicy = getActiveSourceIntegrationPolicy();
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );

    await backend.createRun({
      ...createRun("source-policy-resume"),
      status: "waiting",
      ...{ sourceIntegrationPolicy: persistedPolicy },
    });

    await runWithExactSourceIntegrationPolicy(
      reloadedPolicy,
      () => executor.resume("run-source-policy-resume"),
    );

    assertEquals(observedPolicy, expectedPolicy);
  });

  it("activates and calls onStart before resolving dynamic workflow nodes", async () => {
    const backend = new MemoryBackend();
    const events: string[] = [];
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      onStart: () => {
        events.push("onStart");
      },
    });
    executor.register(
      workflow({
        id: "dynamic-node-resolution-failure",
        steps: () => {
          events.push("resolveNodes");
          throw new Error("dynamic steps exploded");
        },
      }).definition,
    );

    const handle = await executor.start("dynamic-node-resolution-failure", {});
    await handle.settled();

    const failedRun = await backend.getRun(handle.runId);
    assertExists(failedRun);
    assertEquals(events, ["onStart", "resolveNodes"]);
    assertEquals(failedRun.status, "failed");
    assertEquals(failedRun.error?.message, "dynamic steps exploded");
    assertEquals(failedRun.startedAt instanceof Date, true);
  });

  it("does not complete a run after worker ownership changes during execution", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "owner-fenced-completion",
        steps: [
          step("blocking", {
            tool: createTool("blocking", async () => {
              started.resolve();
              await release.promise;
              return { stale: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = {
      ...createRun("owner-fenced-completion"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
    };
    await backend.createRun(run);

    const execution = executor.resume(run.id, undefined, run.workerId);
    await started.promise;
    await backend.updateRun(run.id, { workerId: "run-execution:new-owner" });
    release.resolve();
    await execution;

    const persisted = await backend.getRun(run.id);
    assertExists(persisted);
    assertEquals(persisted.status, "running");
    assertEquals(persisted.workerId, "run-execution:new-owner");
    assertEquals(persisted.output, undefined);
  });

  it("does not execute a step when its running boundary loses ownership", async () => {
    const backend = new RejectingNodeStateBoundaryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    let executions = 0;
    executor.register(
      workflow({
        id: "owner-fenced-node-start",
        steps: [
          step("side-effect", {
            tool: createTool("side-effect", () => {
              executions++;
              return { stale: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = {
      ...createRun("owner-fenced-node-start"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
    };
    await backend.createRun(run);

    await assertRejects(
      () => executor.resume(run.id, undefined, run.workerId),
      Error,
      "execution ownership changed",
    );

    assertEquals(executions, 0);
  });

  it("does not save a checkpoint after worker ownership changes", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const run = {
      ...createRun("owner-fenced-checkpoint"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
    };
    executor.register(
      workflow({
        id: "owner-fenced-checkpoint",
        steps: [
          step("reclaimed", {
            checkpoint: true,
            tool: createTool("reclaimed", async () => {
              await backend.updateRun(run.id, { workerId: "run-execution:new-owner" });
              return { stale: true };
            }),
          }),
        ],
      }).definition,
    );
    await backend.createRun(run);

    await executor.resume(run.id, undefined, run.workerId);

    const persisted = await backend.getRun(run.id);
    assertExists(persisted);
    assertEquals(persisted.status, "running");
    assertEquals(persisted.workerId, "run-execution:new-owner");
    assertEquals(await backend.getLatestCheckpoint(run.id), null);
  });

  it("re-runs nodes completed after the checkpoint a resume restores", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    let lastExecutions = 0;
    executor.register(
      workflow({
        id: "checkpoint-replay",
        steps: [
          step("first", { tool: createTool("first", () => ({ ok: true })) }),
          step("later", { tool: createTool("later", () => ({ ok: true })) }),
          step("last", {
            tool: createTool("last", () => {
              lastExecutions++;
              return { replayed: true };
            }),
          }),
        ],
      }).definition,
    );
    // The run progressed well past the checkpoint before the explicit restore.
    const run = {
      ...createRun("checkpoint-replay"),
      status: "waiting" as const,
      context: {
        input: {},
        first: { ok: true },
        later: { ok: true },
        last: { replayed: false },
      },
      nodeStates: {
        first: { nodeId: "first", status: "completed" as const, attempt: 1 },
        later: { nodeId: "later", status: "completed" as const, attempt: 1 },
        last: { nodeId: "last", status: "completed" as const, attempt: 1 },
      },
    };
    await backend.createRun(run);
    await backend.saveCheckpoint(run.id, {
      id: "cp-first",
      nodeId: "first",
      timestamp: new Date(),
      context: { input: {}, first: { ok: true } },
      nodeStates: { first: { nodeId: "first", status: "completed", attempt: 1 } },
    });

    await executor.resume(run.id, "cp-first");

    const persisted = await backend.getRun(run.id);
    assertEquals(persisted?.status, "completed");
    assertEquals(
      lastExecutions,
      1,
      "a node completed after the restored checkpoint must be re-run on replay: " +
        "a merged restore leaves it marked completed and silently skips it",
    );
    assertEquals(
      (persisted?.context.last as { replayed?: boolean })?.replayed,
      true,
      "stale post-checkpoint context must not survive the snapshot restore",
    );
  });

  it("retires event waits excluded by an explicit checkpoint restore", async () => {
    const backend = new MemoryBackend();
    const resolved: Array<{ runId: string; waitId: string }> = [];
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      onEventWaitResolved: (runId, waitId) => {
        resolved.push({ runId, waitId });
      },
    });
    let finishRuns = 0;
    executor.register(
      workflow({
        id: "checkpoint-retire-event-wait",
        steps: [
          step("prepare", { tool: createTool("prepare", () => ({ ready: true })) }),
          dependsOn(waitForEvent("gate", { eventName: "gate.ready" }), "prepare"),
          dependsOn(
            step("finish", {
              tool: createTool("finish", () => {
                finishRuns++;
                return { done: true };
              }),
            }),
            "gate",
          ),
        ],
      }).definition,
    );
    const run = {
      ...createRun("checkpoint-retire-event-wait"),
      status: "waiting" as const,
      context: { input: {}, prepare: { ready: true } },
      nodeStates: {
        prepare: { nodeId: "prepare", status: "completed" as const, attempt: 1 },
        gate: {
          nodeId: "gate",
          status: "running" as const,
          attempt: 1,
          input: { type: "event", eventName: "gate.ready" },
          _waitInstanceId: "wait-after-checkpoint",
        },
      },
      currentNodes: ["gate"],
    };
    await backend.createRun(run);
    await backend.saveCheckpoint(run.id, {
      id: "cp-prepare",
      nodeId: "prepare",
      timestamp: new Date(),
      context: { input: {}, prepare: { ready: true } },
      nodeStates: { prepare: { nodeId: "prepare", status: "completed", attempt: 1 } },
    });
    await backend.savePendingEventWait(run.id, {
      id: "evw-after-checkpoint",
      runId: run.id,
      nodeId: "gate",
      eventName: "gate.ready",
      waitKind: "event",
      requestedAt: new Date(),
      status: "pending",
      waitInstanceId: "wait-after-checkpoint",
    });

    await executor.resume(run.id, "cp-prepare");

    const pending = await backend.getPendingEventWaits(run.id);
    assertEquals(pending.length, 0);
    assertEquals(resolved, [{ runId: run.id, waitId: "evw-after-checkpoint" }]);
    assertEquals(finishRuns, 0);
    const restored = await backend.getRun(run.id);
    assertEquals(restored?.status, "waiting");
    assertEquals(restored?.nodeStates.gate?.status, "running");
    assert(
      restored?.nodeStates.gate?._waitInstanceId !== "wait-after-checkpoint",
      "replayed wait must get a fresh instance identity instead of reusing the stale record",
    );
  });

  it("persists recovered running-node attempts before re-running side effects", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "owner-fenced-recovery-attempt",
        steps: [
          step("side-effect", {
            tool: createTool("side-effect", async () => {
              started.resolve();
              await release.promise;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = {
      ...createRun("owner-fenced-recovery-attempt"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
      nodeStates: {
        "side-effect": {
          nodeId: "side-effect",
          status: "running" as const,
          attempt: 1,
          startedAt: new Date(),
        },
      },
    };
    await backend.createRun(run);

    const execution = executor.resume(run.id, undefined, run.workerId);
    await started.promise;

    const persistedWhileRunning = await backend.getRun(run.id);
    assertExists(persistedWhileRunning);
    assertEquals(persistedWhileRunning.status, "running");
    assertEquals(persistedWhileRunning.workerId, "run-execution:old-owner");
    assertEquals(persistedWhileRunning.nodeStates["side-effect"]?.attempt, 2);
    assertEquals(persistedWhileRunning.nodeStates["side-effect"]?.status, "running");
    assertExists(
      persistedWhileRunning.nodeStates["side-effect"]?.startedAt,
      "the recovery is persisted at admission, so the durable write carries its start",
    );

    release.resolve();
    await execution;
  });

  it("persists a recovered parallel child's attempt before its side effect re-runs", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "child-recovery-attempt",
        steps: [
          parallel("outer", [
            step("inner", {
              tool: createTool("inner", async () => {
                started.resolve();
                await release.promise;
                return { ok: true };
              }),
            }),
          ]),
        ],
      }).definition,
    );
    const run = {
      ...createRun("child-recovery-attempt"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
      nodeStates: {
        outer: {
          nodeId: "outer",
          status: "running" as const,
          attempt: 1,
          startedAt: new Date(),
        },
        "outer/inner": {
          nodeId: "outer/inner",
          status: "running" as const,
          attempt: 1,
          startedAt: new Date(),
        },
      },
    };
    await backend.createRun(run);

    const execution = executor.resume(run.id, undefined, run.workerId);
    await started.promise;

    const persistedWhileRunning = await backend.getRun(run.id);
    assertExists(persistedWhileRunning);
    assertEquals(persistedWhileRunning.nodeStates["outer/inner"]?.attempt, 2);
    assertEquals(persistedWhileRunning.nodeStates["outer/inner"]?.status, "running");
    // A key merge, not a replacement: the composite's own state survives.
    assertEquals(persistedWhileRunning.nodeStates["outer"]?.status, "running");

    release.resolve();
    await execution;
  });

  it("keeps legacy child recovery semantics on a backend without key merge", async () => {
    const backend = new ReplacementPatchRecordingBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "child-recovery-replacement-backend",
        steps: [
          parallel("outer", [
            step("inner", {
              tool: createTool("inner", async () => {
                started.resolve();
                await release.promise;
                return { ok: true };
              }),
            }),
          ]),
        ],
      }).definition,
    );
    const run = {
      ...createRun("child-recovery-replacement-backend"),
      status: "running" as const,
      workerId: "run-execution:old-owner",
      nodeStates: {
        outer: {
          nodeId: "outer",
          status: "running" as const,
          attempt: 1,
          startedAt: new Date(),
        },
        "outer/inner": {
          nodeId: "outer/inner",
          status: "running" as const,
          attempt: 1,
          startedAt: new Date(),
        },
      },
    };
    await backend.createRun(run);

    const execution = executor.resume(run.id, undefined, run.workerId);
    await started.promise;

    // No key merge available: the child fragment must not replace the run's
    // node-state map, so the raised attempt is not yet durable here.
    const persistedWhileRunning = await backend.getRun(run.id);
    assertExists(persistedWhileRunning);
    assertEquals(persistedWhileRunning.nodeStates["outer/inner"]?.attempt, 1);

    release.resolve();
    await execution;

    const settled = await backend.getRun(run.id);
    assertEquals(settled?.nodeStates["outer/inner"]?.status, "completed");
  });

  it("releases a waiting run lock after wait persistence and before batch completion", async () => {
    using time = new FakeTime();
    const backend = new MemoryBackend();
    const callbackStarted = Promise.withResolvers<void>();
    const releaseCallback = Promise.withResolvers<void>();
    const batchStarted = Promise.withResolvers<void>();
    const executor = new WorkflowExecutor({
      backend,
      heartbeatInterval: 5,
      onWaitingPersist: async () => {
        callbackStarted.resolve();
        await releaseCallback.promise;
      },
      onWaitingBatchComplete: async () => {
        batchStarted.resolve();
      },
    });
    executor.register(
      workflow({
        id: "await-waiting-callback",
        steps: [waitForApproval("review")],
      }).definition,
    );
    const run = {
      ...createRun("await-waiting-callback"),
      status: "running" as const,
      workerId: "run-execution:current-owner",
    };
    await backend.createRun(run);

    let settled = false;
    const execution = executor.resume(run.id, undefined, run.workerId).then(() => {
      settled = true;
    });
    await callbackStarted.promise;
    await Promise.resolve();

    assertEquals(settled, false);
    const pausedRun = await backend.getRun(run.id);
    assertEquals(pausedRun?.status, "waiting");
    assertEquals(await backend.isLocked(run.id), true);

    await time.tickAsync(5);
    const heartbeatRun = await backend.getRun(run.id);
    assert(
      (heartbeatRun?.heartbeatAt?.getTime() ?? 0) >= (pausedRun?.heartbeatAt?.getTime() ?? 0),
    );
    assertEquals(heartbeatRun?.workerId, run.workerId);
    assertEquals(settled, false);

    releaseCallback.resolve();
    await batchStarted.promise;
    assertEquals(await backend.isLocked(run.id), false);
    await execution;
    assertEquals(settled, true);
  });

  it("fails a waiting run when its async callback rejects", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({
      backend,
      onWaiting: () => Promise.reject(new Error("approval persistence failed")),
    });
    executor.register(
      workflow({
        id: "reject-waiting-callback",
        steps: [
          step("prepare", { tool: createTool("prepare", () => ({ ready: true })) }),
          waitForApproval("review"),
        ],
      }).definition,
    );
    const run = {
      ...createRun("reject-waiting-callback"),
      status: "running" as const,
      workerId: "run-execution:current-owner",
    };
    await backend.createRun(run);

    await assertRejects(
      () => executor.resume(run.id, undefined, run.workerId),
      Error,
      "approval persistence failed",
    );

    const failedRun = await backend.getRun(run.id);
    assertEquals(failedRun?.status, "failed");
    assertEquals(failedRun?.error?.message, "approval persistence failed");
    assertEquals(failedRun?.workerId, run.workerId);
    assertEquals(failedRun?.context.prepare, { ready: true });
    assertEquals(failedRun?.nodeStates.prepare?.status, "completed");
    assertEquals(failedRun?.nodeStates.review?.status, "running");
    assertEquals(await backend.isLocked(run.id), false);
  });

  it("does not invoke a waiting callback after cancellation during lock handoff", async () => {
    const backend = new CancelOnLockHandoffBackend();
    let callbackCalls = 0;
    const executor = new WorkflowExecutor({
      backend,
      onWaiting: () => {
        callbackCalls++;
      },
    });
    executor.register(
      workflow({
        id: "cancel-during-waiting-handoff",
        steps: [waitForApproval("review")],
      }).definition,
    );
    const run = {
      ...createRun("cancel-during-waiting-handoff"),
      status: "running" as const,
      workerId: "run-execution:current-owner",
    };
    await backend.createRun(run);

    await executor.resume(run.id, undefined, run.workerId);

    assertEquals((await backend.getRun(run.id))?.status, "cancelled");
    assertEquals(callbackCalls, 0);
  });

  it("does not let an old waiting callback fail a replacement executor", async () => {
    const backend = new MemoryBackend();
    const callbackStarted = Promise.withResolvers<void>();
    const rejectCallback = Promise.withResolvers<void>();
    const replacementStarted = Promise.withResolvers<void>();
    const releaseReplacement = Promise.withResolvers<void>();
    const blockingTool = createTool("finish", async () => {
      replacementStarted.resolve();
      await releaseReplacement.promise;
      return { ok: true };
    });
    const definition = workflow({
      id: "replacement-during-waiting-callback",
      steps: [
        waitForApproval("review"),
        dependsOn(step("finish", { tool: blockingTool }), "review"),
      ],
    }).definition;
    const originalExecutor = new WorkflowExecutor({
      backend,
      onWaiting: async (pausedRun, nodeId) => {
        await backend.savePendingApproval(pausedRun.id, {
          id: "approval-replacement-race",
          nodeId,
          message: "approve me",
          payload: {},
          requestedAt: new Date(),
          status: "pending",
        });
        callbackStarted.resolve();
        await rejectCallback.promise;
        throw new Error("late waiting callback failure");
      },
    });
    const replacementExecutor = new WorkflowExecutor({ backend });
    originalExecutor.register(definition);
    replacementExecutor.register(definition);
    const approvalManager = new ApprovalManager({
      backend,
      executor: replacementExecutor,
      expirationCheckInterval: 0,
    });
    const run = {
      ...createRun("replacement-during-waiting-callback"),
      status: "running" as const,
      workerId: "run-execution:shared-owner",
    };
    await backend.createRun(run);
    const originalExecution = originalExecutor.resume(run.id, undefined, run.workerId);

    try {
      await callbackStarted.promise;
      const replacementExecution = approvalManager.approve(
        run.id,
        "approval-replacement-race",
        "reviewer",
      );
      await replacementStarted.promise;

      rejectCallback.resolve();
      await originalExecution;
      assertEquals((await backend.getRun(run.id))?.status, "running");

      releaseReplacement.resolve();
      await replacementExecution;
      assertEquals((await backend.getRun(run.id))?.status, "completed");
    } finally {
      rejectCallback.resolve();
      releaseReplacement.resolve();
      approvalManager.stop();
    }
  });

  it("keeps an approval decision when a waiting run has an older checkpoint", async () => {
    const backend = new MemoryBackend();
    let finishRuns = 0;
    const approvalId = "approval-after-checkpoint";
    const executor = new WorkflowExecutor({
      backend,
      onWaiting: async (pausedRun, nodeId) => {
        await backend.savePendingApproval(pausedRun.id, {
          id: approvalId,
          nodeId,
          message: "approve me",
          payload: {},
          requestedAt: new Date(),
          status: "pending",
        });
      },
    });
    executor.register(
      workflow({
        id: "approval-after-checkpoint",
        steps: [
          step("prepare", {
            checkpoint: true,
            tool: createTool("prepare", () => ({ ready: true })),
          }),
          dependsOn(waitForApproval("review"), "prepare"),
          dependsOn(
            step("finish", {
              tool: createTool("finish", () => {
                finishRuns++;
                return { done: true };
              }),
            }),
            "review",
          ),
        ],
      }).definition,
    );
    const run = {
      ...createRun("approval-after-checkpoint"),
      status: "running" as const,
      workerId: "run-execution:checkpoint-owner",
    };
    await backend.createRun(run);
    await executor.resume(run.id, undefined, run.workerId);

    assertExists(await backend.getLatestCheckpoint(run.id));
    assertEquals((await backend.getRun(run.id))?.status, "waiting");

    const approvals = new ApprovalManager({
      backend,
      executor,
      expirationCheckInterval: 0,
    });
    try {
      await approvals.approve(run.id, approvalId, "reviewer");

      const completedRun = await backend.getRun(run.id);
      assertEquals(completedRun?.status, "completed");
      assertEquals(finishRuns, 1);
      assertEquals(
        (completedRun?.context.review as { approved?: boolean })?.approved,
        true,
      );
      assertEquals(completedRun?.context.finish, { done: true });
    } finally {
      approvals.stop();
    }
  });

  it("records the executing step in currentNodes and clears it on completion", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "current-nodes-while-running",
        steps: [
          step("prepare", { tool: createTool("prepare", () => ({ ready: true })) }),
          dependsOn(
            step("slow", {
              tool: createTool("slow", async () => {
                started.resolve();
                await release.promise;
                return { done: true };
              }),
            }),
            "prepare",
          ),
        ],
      }).definition,
    );

    const handle = await executor.start("current-nodes-while-running", {});
    await started.promise;
    const midStep = await backend.getRun(handle.runId);
    assertEquals(midStep?.status, "running");
    assertEquals(midStep?.currentNodes, ["slow"]);
    assertEquals(midStep?.nodeStates.slow?.status, "running");

    release.resolve();
    await handle.settled();
    const completed = await backend.getRun(handle.runId);
    assertEquals(completed?.status, "completed");
    assertEquals(completed?.currentNodes, []);
  });

  it("names the failed step in currentNodes when a step error fails the run", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "current-nodes-on-failure",
        steps: [
          step("prepare", { tool: createTool("prepare", () => ({ ready: true })) }),
          dependsOn(
            step("boom", {
              tool: createTool("boom", () => {
                throw new Error("step exploded");
              }),
            }),
            "prepare",
          ),
        ],
      }).definition,
    );

    const handle = await executor.start("current-nodes-on-failure", {});
    await handle.settled();
    const failed = await backend.getRun(handle.runId);
    assertEquals(failed?.status, "failed");
    assertEquals(failed?.nodeStates.prepare?.status, "completed");
    assertEquals(failed?.nodeStates.boom?.status, "failed");
    assertEquals(failed?.currentNodes, ["boom"]);
  });

  it("clears currentNodes when a run resumed from its final wait completes", async () => {
    const backend = new MemoryBackend();
    const approvalId = "approval-final-wait";
    const executor = new WorkflowExecutor({
      backend,
      onWaiting: async (pausedRun, nodeId) => {
        await backend.savePendingApproval(pausedRun.id, {
          id: approvalId,
          nodeId,
          message: "approve me",
          payload: {},
          requestedAt: new Date(),
          status: "pending",
        });
      },
    });
    executor.register(
      workflow({
        id: "final-wait",
        steps: [
          step("prepare", { tool: createTool("prepare", () => ({ ready: true })) }),
          dependsOn(waitForApproval("review"), "prepare"),
        ],
      }).definition,
    );

    const handle = await executor.start("final-wait", {});
    await handle.settled();
    const waiting = await backend.getRun(handle.runId);
    assertEquals(waiting?.status, "waiting");
    assertEquals(waiting?.currentNodes, ["review"]);

    const approvals = new ApprovalManager({ backend, executor, expirationCheckInterval: 0 });
    try {
      await approvals.approve(handle.runId, approvalId, "reviewer");
      const completed = await backend.getRun(handle.runId);
      assertEquals(completed?.status, "completed");
      assertEquals(completed?.currentNodes, []);
    } finally {
      approvals.stop();
    }
  });

  it("applies a retained approval decision before retry execution starts", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "retry-retained-approval",
        steps: [waitForApproval("review")],
      }).definition,
    );
    const run = {
      ...createRun("retry-retained-approval"),
      status: "failed" as const,
      currentNodes: ["sibling"],
      nodeStates: {
        review: {
          nodeId: "review",
          status: "running" as const,
          attempt: 1,
          input: { type: "approval", message: "approve me", payload: {} },
        },
        sibling: {
          nodeId: "sibling",
          status: "failed" as const,
          attempt: 1,
          error: "sibling failed",
        },
      },
      error: { message: "sibling failed" },
      completedAt: new Date(),
    };
    await backend.createRun(run);
    await backend.savePendingApproval(run.id, {
      id: "apr-retry-retained",
      nodeId: "review",
      message: "approve me",
      payload: {},
      requestedAt: new Date(),
      status: "pending",
    });
    await backend.updateApproval(run.id, "apr-retry-retained", {
      approved: true,
      approver: "reviewer",
    });

    await executor.retry(run.id);
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await backend.getRun(run.id);
      if (current?.status === "completed" || current?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const completed = await backend.getRun(run.id);
    assertEquals(completed?.status, "completed");
    assertEquals((completed?.context.review as { approved?: boolean })?.approved, true);
    assertEquals(await backend.listApprovalDecisionClaims(run.id), []);
  });

  it("finalizes a timed claim from a superseded wait instance before retry", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(workflow({ id: "retry-superseded-timed-claim", steps: [] }).definition);
    const run = {
      ...createRun("retry-superseded-timed-claim"),
      status: "failed" as const,
      nodeStates: {
        pause: {
          nodeId: "pause",
          status: "running" as const,
          attempt: 1,
          _waitInstanceId: "wait-2",
        },
      },
      error: { message: "sibling failed" },
      completedAt: new Date(),
    };
    await backend.createRun(run);
    await backend.savePendingEventWait(run.id, {
      id: "evw-old-delay-iteration",
      runId: run.id,
      nodeId: "pause",
      eventName: "__delay__",
      waitKind: "delay",
      requestedAt: new Date(),
      status: "pending",
      waitInstanceId: "wait-1",
    });
    assertEquals(
      await backend.resolvePendingEventWait(run.id, "evw-old-delay-iteration", "delivered"),
      true,
    );

    await executor.retry(run.id);

    assertEquals(await backend.listTimedEventWaitClaims(run.id), []);
  });

  it("restores the failed snapshot when the post-reactivation read fails", async () => {
    const backend = new RejectRetryFinalReadBackend();
    const executor = new WorkflowExecutor({ backend });
    const run = {
      ...createRun("retry-final-read-failure"),
      status: "failed" as const,
      currentNodes: ["failed-step"],
      context: { input: {}, retained: { value: 1 } },
      nodeStates: {
        "failed-step": {
          nodeId: "failed-step",
          status: "failed" as const,
          attempt: 1,
          error: "original failure",
        },
      },
      error: { message: "original failure" },
      completedAt: new Date(),
    };
    await backend.createRun(run);

    await assertRejects(
      () => executor.retry(run.id),
      Error,
      "retry final run read unavailable",
    );

    const restored = await backend.getRun(run.id);
    assertEquals(restored?.status, "failed");
    assertEquals(restored?.context, run.context);
    assertEquals(restored?.nodeStates, run.nodeStates);
    assertEquals(restored?.currentNodes, run.currentNodes);
    assertEquals(restored?.error, run.error);
    assertEquals(restored?.completedAt, run.completedAt);
  });

  it("validates every retained decision before mutating retry state", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    const run = {
      ...createRun("retry-decision-batch-validation"),
      status: "failed" as const,
      currentNodes: ["sibling"],
      nodeStates: {
        first: { nodeId: "first", status: "running" as const, attempt: 1 },
        second: { nodeId: "second", status: "running" as const, attempt: 1 },
        sibling: {
          nodeId: "sibling",
          status: "failed" as const,
          attempt: 1,
          error: "sibling failed",
        },
      },
      error: { message: "sibling failed" },
      completedAt: new Date(),
    };
    await backend.createRun(run);
    for (const nodeId of ["first", "second"]) {
      await backend.savePendingApproval(run.id, {
        id: `apr-${nodeId}`,
        nodeId,
        message: `Approve ${nodeId}`,
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(run.id, `apr-${nodeId}`, {
        approved: true,
        approver: "reviewer",
      });
    }
    await backend.updatePendingApproval(run.id, "apr-second", {
      decidedAt: new Date(Number.NaN),
    });

    await assertRejects(
      () => executor.retry(run.id),
      Error,
      "has no valid decision time",
    );

    const restored = await backend.getRun(run.id);
    assertEquals(restored?.status, "failed");
    assertEquals(restored?.context, run.context);
    assertEquals(restored?.nodeStates, run.nodeStates);
    assertEquals((await backend.listApprovalDecisionClaims(run.id)).length, 2);
  });

  it("rolls back a partially reconciled decision batch without finalizing claims", async () => {
    const backend = new RejectSecondRetryDecisionBackend();
    const executor = new WorkflowExecutor({ backend });
    const run = {
      ...createRun("retry-decision-batch-rollback"),
      status: "failed" as const,
      currentNodes: ["sibling"],
      context: { input: {}, original: true },
      nodeStates: {
        first: { nodeId: "first", status: "running" as const, attempt: 1 },
        second: { nodeId: "second", status: "running" as const, attempt: 1 },
        sibling: {
          nodeId: "sibling",
          status: "failed" as const,
          attempt: 1,
          error: "sibling failed",
        },
      },
      error: { message: "sibling failed" },
      completedAt: new Date(),
    };
    await backend.createRun(run);
    for (const nodeId of ["first", "second"]) {
      await backend.savePendingApproval(run.id, {
        id: `apr-${nodeId}`,
        nodeId,
        message: `Approve ${nodeId}`,
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(run.id, `apr-${nodeId}`, {
        approved: true,
        approver: "reviewer",
      });
    }

    await assertRejects(
      () => executor.retry(run.id),
      Error,
      "second retained decision unavailable",
    );

    const restored = await backend.getRun(run.id);
    assertEquals(restored?.status, "failed");
    assertEquals(restored?.context, run.context);
    assertEquals(restored?.nodeStates, run.nodeStates);
    assertEquals(restored?.currentNodes, run.currentNodes);
    assertEquals(restored?.error, run.error);
    assertEquals(restored?.completedAt, run.completedAt);
    assertEquals((await backend.listApprovalDecisionClaims(run.id)).length, 2);
  });

  it("keeps reconciled retry state when later decision finalization fails", async () => {
    const backend = new RejectSecondDecisionFinalizationBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "retry-decision-finalization-failure",
        steps: [waitForApproval("first"), waitForApproval("second")],
      }).definition,
    );
    const run = {
      ...createRun("retry-decision-finalization-failure"),
      status: "failed" as const,
      currentNodes: ["sibling"],
      nodeStates: {
        first: { nodeId: "first", status: "running" as const, attempt: 1 },
        second: { nodeId: "second", status: "running" as const, attempt: 1 },
        sibling: {
          nodeId: "sibling",
          status: "failed" as const,
          attempt: 1,
          error: "sibling failed",
        },
      },
      error: { message: "sibling failed" },
      completedAt: new Date(),
    };
    await backend.createRun(run);
    for (const nodeId of ["first", "second"]) {
      await backend.savePendingApproval(run.id, {
        id: `apr-${nodeId}`,
        nodeId,
        message: `Approve ${nodeId}`,
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(run.id, `apr-${nodeId}`, {
        approved: true,
        approver: "reviewer",
      });
    }

    await executor.retry(run.id);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await backend.getRun(run.id))?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const completed = await backend.getRun(run.id);
    assertEquals(completed?.status, "completed");
    assertEquals(completed?.nodeStates.first?.status, "completed");
    assertEquals(completed?.nodeStates.second?.status, "completed");
    assertEquals(
      (await backend.listApprovalDecisionClaims(run.id)).map(({ approval }) => approval.id),
      ["apr-second"],
    );
    await backend.finalizeApprovalDecision(run.id, "apr-second");
    assertEquals(await backend.listApprovalDecisionClaims(run.id), []);
  });

  it("fences a started execution after stalled ownership is replaced", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, heartbeatInterval: 60_000 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "owned-start-reclaimed",
        steps: [
          step("stall", {
            tool: createTool("stall", async () => {
              started.resolve();
              await release.promise;
              return { old: true };
            }),
          }),
        ],
      }).definition,
    );

    const handle = await executor.start("owned-start-reclaimed", {});
    await started.promise;
    const startedRun = await backend.getRun(handle.runId);
    assertEquals(startedRun?.workerId?.startsWith("run-execution:"), true);

    await backend.releaseLock(handle.runId);
    await backend.updateRun(handle.runId, {
      heartbeatAt: new Date(Date.now() - 1_000),
    });
    assertEquals(
      await backend.claimStalledRun(handle.runId, "replacement-owner", 1),
      true,
    );
    const replacementLock = await backend.acquireLock(handle.runId, 30_000);
    assertEquals(typeof replacementLock, "string");

    release.resolve();
    await handle.settled();

    const reclaimedRun = await backend.getRun(handle.runId);
    assertEquals(reclaimedRun?.status, "running");
    assertEquals(reclaimedRun?.workerId, "replacement-owner");
    assertEquals(reclaimedRun?.output, undefined);
    assertEquals(await backend.isLocked(handle.runId), true);

    await backend.releaseLock(handle.runId, replacementLock ?? undefined);
  });

  it("acquires and releases the backend lock around successful execution", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, lockDuration: 5_000 });
    executor.register(
      workflow({
        id: "locked-success",
        steps: [
          step("finish", {
            tool: createTool("finish", () => ({ ok: true })),
          }),
        ],
      }).definition,
    );
    const run = createRun("locked-success");
    await backend.createRun(run);

    await executor.executeAsync(run.id);

    const updatedRun = await backend.getRun(run.id);
    assertExists(updatedRun);
    assertEquals(updatedRun.status, "completed");
    assertEquals(updatedRun.output, { finish: { ok: true } });
    assertEquals(await backend.isLocked(run.id), false);
  });

  it("does not execute a run when another worker already holds the lock", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, lockDuration: 5_000 });
    executor.register(
      workflow({
        id: "locked-conflict",
        steps: [
          step("finish", {
            tool: createTool("finish", () => ({ ok: true })),
          }),
        ],
      }).definition,
    );
    const run = createRun("locked-conflict");
    await backend.createRun(run);
    await backend.acquireLock(run.id, 5_000);

    await assertRejects(
      () => executor.executeAsync(run.id),
      Error,
      "another worker is already executing it",
    );

    const updatedRun = await backend.getRun(run.id);
    assertExists(updatedRun);
    assertEquals(updatedRun.status, "pending");
    assertEquals(updatedRun.output, undefined);
    await backend.releaseLock(run.id);
  });

  it("marks failed runs and releases the lock when a step fails", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, lockDuration: 5_000 });
    executor.register(
      workflow({
        id: "locked-failure",
        steps: [
          step("fail", {
            tool: createTool("fail", () => {
              throw new Error("tool exploded");
            }),
          }),
        ],
      }).definition,
    );
    const run = createRun("locked-failure");
    await backend.createRun(run);

    await executor.executeAsync(run.id);

    const updatedRun = await backend.getRun(run.id);
    assertExists(updatedRun);
    assertEquals(updatedRun.status, "failed");
    assertEquals(updatedRun.nodeStates.fail?.status, "failed");
    assertEquals(updatedRun.error?.message, 'Node "fail" failed: tool exploded');
    assertEquals(await backend.isLocked(run.id), false);
  });

  it("aborts and settles the active graph without releasing a lock it no longer owns", async () => {
    using time = new FakeTime();
    const backend = new LosingLockBackend();
    const executor = new WorkflowExecutor({ backend, lockDuration: 30_000 });
    const started = Promise.withResolvers<void>();
    const finishOperation = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const blockingTool: Tool = {
      id: "lock-loss-blocking",
      type: "function",
      description: "Wait until the test releases the operation",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: async (_input, context) => {
        receivedSignal = context?.abortSignal;
        started.resolve();
        await finishOperation.promise;
        return { ok: true };
      },
    };
    executor.register(
      workflow({
        id: "lock-loss-quiescence",
        steps: [step("blocking", { tool: blockingTool })],
      }).definition,
    );
    const run = createRun("lock-loss-quiescence");
    await backend.createRun(run);

    const execution = executor.executeAsync(run.id);
    const rejected = assertRejects(() => execution, Error, "Lost lock");
    await started.promise;
    await time.tickAsync(10_000);
    await backend.extensionAttempted.promise;

    try {
      assertEquals(receivedSignal?.aborted, true);
      assertEquals(backend.releaseCalls, 0);
    } finally {
      finishOperation.resolve();
    }

    await rejected;
    assertEquals(backend.releaseCalls, 0);
  });

  it("fails closed when lock ownership cannot be renewed", async () => {
    using time = new FakeTime();
    const backend = new FailingLockHeartbeatBackend();
    const executor = new WorkflowExecutor({ backend, lockDuration: 30_000 });
    const started = Promise.withResolvers<void>();
    const finishOperation = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const blockingTool: Tool = {
      id: "lock-heartbeat-failure",
      type: "function",
      description: "Wait until the test releases the operation",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: async (_input, context) => {
        receivedSignal = context?.abortSignal;
        started.resolve();
        await finishOperation.promise;
        return { ok: true };
      },
    };
    executor.register(
      workflow({
        id: "lock-heartbeat-failure",
        steps: [step("blocking", { tool: blockingTool })],
      }).definition,
    );
    const run = createRun("lock-heartbeat-failure");
    await backend.createRun(run);

    const execution = executor.executeAsync(run.id);
    await started.promise;
    await time.tickAsync(10_000);
    await backend.extensionAttempted.promise;
    await Promise.resolve();

    try {
      assertEquals(receivedSignal?.aborted, true);
      assertEquals(backend.releaseCalls, 0);
    } finally {
      finishOperation.resolve();
    }

    await assertRejects(() => execution, Error, "Could not renew lock");
    assertEquals(backend.releaseCalls, 0);
  });

  it("renews the lock with its immutable token at the configured interval", async () => {
    using time = new FakeTime();
    const backend = new TokenCheckingLockBackend();
    const executor = new WorkflowExecutor({
      backend,
      lockDuration: 30_000,
      heartbeatInterval: 5,
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "token-bound-heartbeat",
        steps: [
          step("blocking", {
            tool: createTool("blocking", async () => {
              started.resolve();
              await release.promise;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = createRun("token-bound-heartbeat");
    await backend.createRun(run);

    const execution = executor.executeAsync(run.id);
    await started.promise;
    await time.tickAsync(5);

    assertEquals(backend.extensionCalls, 1);
    assertEquals(backend.extendedToken, backend.acquiredToken);

    release.resolve();
    await time.tickAsync(0);
    await execution;
  });

  it("aborts when an owner heartbeat cannot verify persisted ownership", async () => {
    using time = new FakeTime();
    const backend = new FailingOwnerHeartbeatBackend();
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      heartbeatInterval: 5,
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "owner-heartbeat-failure",
        steps: [
          step("blocking", {
            tool: createTool("blocking", async () => {
              started.resolve();
              await release.promise;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = {
      ...createRun("owner-heartbeat-failure"),
      status: "running" as const,
      workerId: "run-execution:current-owner",
    };
    await backend.createRun(run);

    const execution = executor.resume(run.id, undefined, run.workerId);
    const rejected = assertRejects(
      () => execution,
      Error,
      "Could not verify execution ownership",
    );
    await started.promise;
    await time.tickAsync(5);
    release.resolve();
    await time.tickAsync(0);

    await rejected;
    const persisted = await backend.getRun(run.id);
    assertEquals(persisted?.status, "running");
    assertEquals(persisted?.workerId, run.workerId);
    assertEquals(persisted?.output, undefined);
  });

  it("keeps cancellation terminal and does not schedule dependent steps", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    let dependentExecutions = 0;
    const blockingTool: Tool = {
      id: "blocking",
      type: "function",
      description: "Wait until the test releases the tool",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: async (_input, context) => {
        receivedSignal = context?.abortSignal;
        started.resolve();
        await release.promise;
        return { ok: true };
      },
    };
    executor.register(
      workflow({
        id: "cancel-running",
        steps: [
          step("blocking", { tool: blockingTool }),
          step("dependent", {
            tool: createTool("dependent", () => {
              dependentExecutions++;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );

    const handle = await executor.start("cancel-running", {});
    await started.promise;
    await handle.cancel();
    release.resolve();
    await handle.settled();

    const cancelledRun = await backend.getRun(handle.runId);
    assertExists(cancelledRun);
    assertEquals(receivedSignal instanceof AbortSignal, true);
    assertEquals(receivedSignal?.aborted, true);
    assertEquals(dependentExecutions, 0);
    assertEquals(cancelledRun.status, "cancelled");
  });

  it("retains local stop evidence when dynamic steps fail before DAG execution", async () => {
    const executor = new WorkflowExecutor({
      backend: new MemoryBackend(),
      retainExecutionStopEvidence: true,
    });
    executor.register(
      workflow({
        id: "pre-dag-dynamic-steps",
        steps: () => {
          throw new Error("Cannot resolve steps");
        },
      }).definition,
    );
    const handle = await executor.start("pre-dag-dynamic-steps", {});
    await handle.settled();
    assertEquals((await handle.status()).status, "failed");
    assertEquals(await executor.waitForExecutionStopped(handle.runId), true);
    assertEquals(await executor.waitForExecutionStopped("run-not-observed-here"), false);
  });

  for (const terminal of ["completed", "failed"] as const) {
    it(`waits for a ${terminal} workflow lifecycle hook to settle before confirming stop`, async () => {
      using time = new FakeTime();
      const executor = new WorkflowExecutor({ backend: new MemoryBackend() });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hook = async () => {
        entered.resolve();
        await release.promise;
      };
      executor.register(
        workflow({
          id: `stop-lifecycle-${terminal}`,
          steps: [step("work", {
            tool: createTool("work", () => {
              if (terminal === "failed") throw new Error("Work failed");
              return { ok: true };
            }),
          })],
          ...(terminal === "completed" ? { onComplete: hook } : { onError: hook }),
        }).definition,
      );
      const handle = await executor.start(`stop-lifecycle-${terminal}`, {});
      await entered.promise;
      assertEquals((await handle.status()).status, terminal);
      let stopped: boolean | undefined;
      const stopWait = executor.waitForExecutionStopped(handle.runId).then((result) => {
        stopped = result;
      });
      try {
        await time.tickAsync(0);
        assertEquals(stopped, undefined);
      } finally {
        release.resolve();
        await handle.settled();
        await stopWait;
      }
      assertEquals(stopped, true);
    });
  }

  it("waits for a cancelled non-cooperative workflow tool to actually stop", async () => {
    using time = new FakeTime();
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({
      backend,
      cancellationGracePeriod: 5,
      retainExecutionStopEvidence: true,
    });
    const operation = Promise.withResolvers<unknown>();
    const operationStarted = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "wait-for-execution-stopped",
        steps: [
          step("blocking-tool", {
            tool: createTool("blocking-tool", () => {
              operationStarted.resolve();
              return operation.promise;
            }),
          }),
        ],
      }).definition,
    );

    const handle = await executor.start("wait-for-execution-stopped", {});
    await operationStarted.promise;
    await handle.cancel();
    await time.tickAsync(5);
    await handle.settled();

    let stopped: boolean | undefined;
    const stopWait = executor.waitForExecutionStopped(handle.runId).then((result) => {
      stopped = result;
    });
    await time.tickAsync(0);
    assertEquals(stopped, undefined);

    operation.resolve({ ok: true });
    await time.tickAsync(0);
    await stopWait;
    assertEquals(stopped, true);
    assertEquals(await executor.waitForExecutionStopped("run-not-observed-here"), false);
  });

  it("tracks a non-cooperative workflow tool started by a resumed workflow", async () => {
    using time = new FakeTime();
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({
      backend,
      cancellationGracePeriod: 5,
      retainExecutionStopEvidence: true,
    });
    const operation = Promise.withResolvers<unknown>();
    const operationStarted = Promise.withResolvers<void>();
    executor.register(
      workflow({
        id: "resumed-execution-stop-evidence",
        steps: [
          step("blocking-tool", {
            tool: createTool("blocking-tool", () => {
              operationStarted.resolve();
              return operation.promise;
            }),
          }),
        ],
      }).definition,
    );
    const run = { ...createRun("resumed-execution-stop-evidence"), status: "running" as const };
    await backend.createRun(run);

    const resume = executor.resume(run.id);
    await operationStarted.promise;
    await executor.cancel(run.id);
    await time.tickAsync(5);
    await resume;

    let stopped = false;
    const stopWait = executor.waitForExecutionStopped(run.id).then((result) => {
      stopped = result;
    });
    await time.tickAsync(0);
    assertEquals(stopped, false);

    operation.resolve({ ok: true });
    await time.tickAsync(0);
    await stopWait;
    assertEquals(stopped, true);
  });

  it("notifies the wait manager when cancellation resolves a timed event wait", async () => {
    const backend = new MemoryBackend();
    const resolved: Array<{ runId: string; waitId: string }> = [];
    const executor = new WorkflowExecutor({
      backend,
      onEventWaitResolved: (runId, waitId) => {
        resolved.push({ runId, waitId });
      },
    });
    const run = {
      ...createRun("cancel-event-wait"),
      status: "waiting" as const,
      nodeStates: {
        pause: { nodeId: "pause", status: "running" as const, attempt: 1 },
      },
      currentNodes: ["pause"],
    };
    await backend.createRun(run);
    await backend.savePendingEventWait(run.id, {
      id: "wait-cancelled",
      runId: run.id,
      nodeId: "pause",
      eventName: "resume.ready",
      waitKind: "event",
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      status: "pending",
    });

    await executor.cancel(run.id);

    assertEquals(resolved, [{ runId: run.id, waitId: "wait-cancelled" }]);
  });

  it("retries cancelled-run wait cleanup after a transient read failure", async () => {
    using time = new FakeTime();
    const backend = new RejectFirstCancelledWaitReadBackend();
    const executor = new WorkflowExecutor({ backend });
    const run = {
      ...createRun("cancel-event-wait-retry"),
      status: "waiting" as const,
      nodeStates: {
        pause: { nodeId: "pause", status: "running" as const, attempt: 1 },
      },
      currentNodes: ["pause"],
    };
    await backend.createRun(run);
    await backend.savePendingEventWait(run.id, {
      id: "wait-cancelled-retry",
      runId: run.id,
      nodeId: "pause",
      eventName: "resume.ready",
      waitKind: "event",
      requestedAt: new Date(),
      status: "pending",
    });

    await executor.cancel(run.id);
    assertEquals((await backend.getPendingEventWaits(run.id)).length, 1);

    await time.tickAsync(1_000);
    await backend.cleanupCompleted.promise;

    assertEquals((await backend.getPendingEventWaits(run.id)).length, 0);
  });

  it("refuses to cancel a run that already completed", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "cancel-after-completion",
        steps: [step("finish", { tool: createTool("finish", () => ({ ok: true })) })],
      }).definition,
    );

    const handle = await executor.start("cancel-after-completion", {});
    await handle.result();

    await assertRejects(() => handle.cancel(), Error, 'current status is "completed"');

    const run = await backend.getRun(handle.runId);
    assertEquals(
      run?.status,
      "completed",
      "cancelling a finished run must not rewrite its terminal status",
    );
    assertExists(run?.output);
    assertExists(run?.completedAt);
  });

  it("refuses to cancel a run that already failed", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "cancel-after-failure",
        steps: [
          step("explode", {
            tool: createTool("explode", () => {
              throw new Error("step exploded");
            }),
          }),
        ],
      }).definition,
    );

    const handle = await executor.start("cancel-after-failure", {});
    await assertRejects(() => handle.result());

    await assertRejects(() => handle.cancel(), Error, 'current status is "failed"');

    const run = await backend.getRun(handle.runId);
    assertEquals(
      run?.status,
      "failed",
      "cancelling a failed run must not rewrite its terminal status",
    );
    assertExists(run?.completedAt);
  });

  it("times out result() on a run parked in waiting", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, resultWaitTimeout: 20 });
    executor.register(
      workflow({
        id: "parked-in-waiting",
        steps: [waitForApproval("gate", { message: "Approve to continue" })],
      }).definition,
    );

    const handle = await executor.start("parked-in-waiting", {});
    await handle.settled();

    const error = await assertRejects(
      () => handle.result(),
      Error,
      "Timed out after 20ms",
      "result() must fail once the result-wait deadline passes",
    );
    assertInstanceOf(error, Error, "the timeout rejection must be an Error");
    assertEquals(
      error.message.includes('last status: "waiting"'),
      true,
      "the timeout must report the status the run was parked in",
    );
  });

  it("does not report a failure while cancellation is still being persisted", async () => {
    const backend = new DelayedCancellationBackend();
    let errorCallbacks = 0;
    const executor = new WorkflowExecutor({
      backend,
      onError: () => {
        errorCallbacks++;
      },
    });
    const started = Promise.withResolvers<void>();
    const abortObserved = Promise.withResolvers<void>();
    const blockingTool: Tool = {
      id: "delayed-cancellation",
      type: "function",
      description: "Wait for cancellation",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: (_input, context) => {
        started.resolve();
        return new Promise((_resolve, reject) => {
          const signal = context?.abortSignal;
          signal?.addEventListener("abort", () => {
            abortObserved.resolve();
            reject(signal.reason);
          }, { once: true });
        });
      },
    };
    executor.register(
      workflow({
        id: "delayed-cancellation",
        steps: [step("blocking", { tool: blockingTool })],
      }).definition,
    );

    const handle = await executor.start("delayed-cancellation", {});
    await started.promise;
    const cancellation = handle.cancel();
    await backend.cancellationStarted.promise;
    await abortObserved.promise;
    await Promise.resolve();

    try {
      assertEquals(errorCallbacks, 0);
    } finally {
      backend.persistCancellation.resolve();
    }

    await cancellation;
    await handle.settled();
    const cancelledRun = await backend.getRun(handle.runId);
    assertExists(cancelledRun);
    assertEquals(cancelledRun.status, "cancelled");
    assertEquals(errorCallbacks, 0);
  });

  it("does not overwrite cancellation after completion reads a stale run", async () => {
    const backend = new CompletionRaceBackend();
    const executor = new WorkflowExecutor({ backend });
    executor.register(
      workflow({
        id: "cancel-completion-race",
        steps: [
          step("finish", {
            tool: createTool("finish", () => {
              backend.interceptNextGet = true;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );

    const handle = await executor.start("cancel-completion-race", {});
    await backend.completionReadStarted.promise;
    await handle.cancel();
    backend.releaseCompletionRead.resolve();
    await handle.settled();

    const cancelledRun = await backend.getRun(handle.runId);
    assertExists(cancelledRun);
    assertEquals(cancelledRun.status, "cancelled");
  });

  it("does not overwrite completion when cancellation loses the status race", async () => {
    const backend = new CancellationCompletionRaceBackend();
    const executor = new WorkflowExecutor({ backend });
    const run = { ...createRun("cancel-loses-completion-race"), status: "running" as const };
    const completedAt = new Date("2026-08-24T10:00:00.000Z");
    await backend.createRun(run);

    const cancellation = assertRejects(
      () => executor.cancel(run.id),
      Error,
      'current status is "completed"',
    );
    await backend.cancellationWriteStarted.promise;

    try {
      await backend.updateRun(run.id, {
        status: "completed",
        output: { winner: "completion" },
        completedAt,
      });
    } finally {
      backend.releaseCancellationWrite.resolve();
    }
    await cancellation;

    const persisted = await backend.getRun(run.id);
    assertExists(persisted);
    assertEquals(persisted.status, "completed");
    assertEquals(persisted.output, { winner: "completion" });
    assertEquals(persisted.completedAt, completedAt);
  });

  it("does not rewrite an already cancelled terminal run", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    const completedAt = new Date("2026-08-24T10:00:00.000Z");
    const run = {
      ...createRun("cancelled-is-terminal"),
      status: "cancelled" as const,
      completedAt,
    };
    await backend.createRun(run);

    const conflict = await assertRejects(
      () => executor.cancel(run.id),
      VeryfrontError,
      'current status is "cancelled"',
    );
    assertEquals((conflict as VeryfrontError).status, 409);

    const persisted = await backend.getRun(run.id);
    assertExists(persisted);
    assertEquals(persisted.status, "cancelled");
    assertEquals(persisted.completedAt, completedAt);
  });

  it("rejects an invalid workflow timeout before executing a node", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    let executions = 0;
    executor.register({
      id: "invalid-workflow-timeout",
      timeout: "not-a-duration",
      steps: [
        step("side-effect", {
          tool: createTool("side-effect", () => {
            executions++;
            return { shouldNotRun: true };
          }),
        }),
      ],
    });

    const handle = await executor.start("invalid-workflow-timeout", {});
    await handle.settled();

    const persisted = await backend.getRun(handle.runId);
    assertExists(persisted);
    assertEquals(executions, 0);
    assertEquals(persisted.status, "failed");
    assertEquals(persisted.error?.message, "Invalid duration format: not-a-duration");
  });

  it("does not schedule more nodes after a workflow timeout", async () => {
    using time = new FakeTime();
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend });
    const slowStarted = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    let dependentExecutions = 0;
    const slowTool: Tool = {
      id: "slow-timeout",
      type: "function",
      description: "Settles after the workflow timeout",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: async (_input, context) => {
        receivedSignal = context?.abortSignal;
        slowStarted.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ok: true };
      },
    };
    executor.register(
      workflow({
        id: "workflow-timeout",
        timeout: 5,
        steps: [
          step("slow", { tool: slowTool }),
          step("dependent", {
            tool: createTool("dependent", () => {
              dependentExecutions++;
              return { ok: true };
            }),
          }),
        ],
      }).definition,
    );
    const run = createRun("workflow-timeout");
    await backend.createRun(run);

    const execution = assertRejects(
      () => executor.executeAsync(run.id),
      Error,
      "Workflow timed out",
    );
    await slowStarted.promise;
    await time.tickAsync(5);
    assertEquals(receivedSignal?.aborted, true);
    await time.tickAsync(15);
    await execution;

    const timedOutRun = await backend.getRun(run.id);
    assertExists(timedOutRun);
    assertEquals(receivedSignal instanceof AbortSignal, true);
    assertEquals(receivedSignal?.aborted, true);
    assertEquals(dependentExecutions, 0);
    assertEquals(timedOutRun.status, "failed");
  });

  it("bounds timeout cleanup and fences a branch that ignores cancellation", async () => {
    using time = new FakeTime();
    const backend = new CleanupTrackingBackend();
    const executor = new WorkflowExecutor({
      backend,
      cancellationGracePeriod: 5,
    });
    const condition = Promise.withResolvers<boolean>();
    const conditionStarted = Promise.withResolvers<void>();
    let lateStepExecutions = 0;
    executor.register(
      workflow({
        id: "non-cooperative-timeout",
        timeout: 5,
        steps: [
          branch("non-cooperative-branch", {
            condition: () => {
              conditionStarted.resolve();
              return condition.promise;
            },
            then: [
              step("late-step", {
                tool: createTool("late-step", () => {
                  lateStepExecutions++;
                  return { shouldNotPersist: true };
                }),
              }),
            ],
          }),
        ],
      }).definition,
    );
    const run = createRun("non-cooperative-timeout");
    await backend.createRun(run);

    const execution = assertRejects(
      () => executor.executeAsync(run.id),
      Error,
      "Workflow timed out",
    );
    await conditionStarted.promise;
    let watchdogId: ReturnType<typeof setTimeout> | undefined;
    const boundedOutcome = Promise.race([
      execution.then(() => "rejected" as const),
      new Promise<"watchdog">((resolve) => {
        watchdogId = setTimeout(() => resolve("watchdog"), 100);
      }),
    ]);

    let outcome: "rejected" | "watchdog";
    try {
      await time.tickAsync(5);
      await time.tickAsync(5);
      await time.tickAsync(90);
      outcome = await boundedOutcome;
    } finally {
      if (watchdogId !== undefined) clearTimeout(watchdogId);
      condition.resolve(true);
      await time.tickAsync(0);
      await execution;
    }

    assertEquals(outcome, "rejected");
    const timedOutRun = await backend.getRun(run.id);
    assertExists(timedOutRun);
    assertEquals(timedOutRun.status, "failed");
    assertEquals(timedOutRun.output, undefined);
    assertEquals(lateStepExecutions, 0);
    assertEquals(backend.releaseCalls, 1);
    assertEquals(await backend.isLocked(run.id), false);

    const heartbeatUpdates = backend.heartbeatUpdates;
    await time.tickAsync(20_000);
    assertEquals(backend.heartbeatUpdates, heartbeatUpdates);
  });
});

// A workflow can select its final output from its
// context; a declared outputSchema checks the selected value and the parsed
// value is stored; steps see the parsed input.
describe("workflow/executor/workflow-executor manual pause (#2588)", () => {
  function pausingWorkflow(calls: string[]) {
    return workflow({
      id: "pausable",
      steps: [
        step("first", { tool: createTool("first", () => calls.push("first")) }),
        dependsOn(
          step("second", { tool: createTool("second", () => calls.push("second")) }),
          "first",
        ),
        dependsOn(
          step("third", { tool: createTool("third", () => calls.push("third")) }),
          "second",
        ),
      ],
    }).definition;
  }

  it("pauses after a settled batch and resumes the same run without re-running it", async () => {
    const backend = new MemoryBackend();
    const calls: string[] = [];
    const checks: string[] = [];
    let pauseRequested = true;
    const executor = new WorkflowExecutor({
      backend,
      shouldPause: (runId) => {
        checks.push(runId);
        const paused = pauseRequested;
        pauseRequested = false;
        return paused;
      },
    });
    executor.register(pausingWorkflow(calls));

    const handle = await executor.start("pausable", {});
    await handle.settled();

    const paused = await backend.getRun(handle.runId);
    assertEquals(paused?.status, "waiting");
    assertEquals(paused?.currentNodes, []);
    assertEquals(paused?.nodeStates.first?.status, "completed");
    assertEquals(paused?.nodeStates.second, undefined);
    assertEquals(paused?.output, undefined);
    assertEquals(calls, ["first"]);
    assertEquals(await backend.isLocked(handle.runId), false);

    await executor.resume(handle.runId);

    const completed = await backend.getRun(handle.runId);
    assertEquals(completed?.status, "completed");
    assertEquals(calls, ["first", "second", "third"]);
    // One check per boundary with work left: after "first" (paused), then
    // after "second" on resume. The final batch has nothing left to stop.
    assertEquals(checks, [handle.runId, handle.runId]);
  });

  it("keeps cancellation terminal for a paused run", async () => {
    const backend = new MemoryBackend();
    const calls: string[] = [];
    const executor = new WorkflowExecutor({ backend, shouldPause: () => true });
    executor.register(pausingWorkflow(calls));

    const handle = await executor.start("pausable", {});
    await handle.settled();
    assertEquals((await backend.getRun(handle.runId))?.status, "waiting");

    await executor.cancel(handle.runId);

    assertEquals((await backend.getRun(handle.runId))?.status, "cancelled");
    assertEquals(calls, ["first"]);
  });
});

describe("workflow/executor/workflow-executor final output selection (#2107)", () => {
  function executorWith(definition: Parameters<typeof workflow>[0]) {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    executor.register(workflow(definition).definition);
    return { backend, executor };
  }

  it("stores the selected value as the run output", async () => {
    const { executor, backend } = executorWith({
      id: "select-output",
      steps: [
        step("prepare", {
          tool: createTool("prepare", () => ({ claimId: "EXP-1", stage: "review" })),
        }),
        step("finalize", { tool: createTool("finalize", () => ({ stage: "paid" })) }),
      ],
      output: (context) => ({
        claimId: (context.prepare as { claimId: string }).claimId,
        stage: (context.finalize as { stage: string }).stage,
      }),
    });

    const handle = await executor.start("select-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "completed");
    assertEquals(run?.output, { claimId: "EXP-1", stage: "paid" });
  });

  it("stores the parsed value when an outputSchema is declared", async () => {
    const { executor, backend } = executorWith({
      id: "parsed-output",
      steps: [
        step("total", { tool: createTool("total", () => ({ amount: "42.5", note: "internal" })) }),
      ],
      outputSchema: defineSchema((v) => v.object({ amount: v.coerce.number() }))(),
      output: (context) => context.total,
    });

    const handle = await executor.start("parsed-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "completed");
    assertEquals(run?.output, { amount: 42.5 });
  });

  it("fails the run instead of completing it when the selected value fails the outputSchema", async () => {
    let completed = 0;
    const { executor, backend } = executorWith({
      id: "invalid-output",
      steps: [step("total", { tool: createTool("total", () => ({ amount: "not a number" })) })],
      outputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      output: (context) => context.total,
      onComplete: () => {
        completed++;
      },
    });

    const handle = await executor.start("invalid-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "failed");
    assertEquals(run?.output, undefined);
    assertExists(run?.error);
    assertEquals(
      (run.error as unknown as { code?: string }).code,
      "OUTPUT_VALIDATION_FAILED",
    );
    assertEquals(
      (run.error as unknown as { detail?: unknown }).detail,
      { errors: [{ path: "/amount", message: "Invalid input: expected number, received string" }] },
    );
    assertEquals(completed, 0);
  });

  it("validates the default output before persisting completion", async () => {
    let completed = 0;
    const { executor, backend } = executorWith({
      id: "invalid-default-output",
      steps: [step("n", { tool: createTool("n", () => "x") })],
      outputSchema: defineSchema((v) => v.object({ n: v.number() }))(),
      onComplete: () => {
        completed++;
      },
    });

    const handle = await executor.start("invalid-default-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "failed");
    assertEquals(run?.output, undefined);
    assertEquals(
      (run?.error as unknown as { code?: string }).code,
      "OUTPUT_VALIDATION_FAILED",
    );
    assertEquals(
      (run?.error as unknown as { detail?: unknown }).detail,
      { errors: [{ path: "/n", message: "Invalid input: expected number, received string" }] },
    );
    assertEquals(completed, 0);
  });

  it("validates default output without transforming or stripping it and runs onComplete once", async () => {
    let completed = 0;
    let completedOutput: unknown;
    const { executor, backend } = executorWith({
      id: "valid-default-output",
      steps: [
        step("n", { tool: createTool("n", () => "42") }),
        step("extra", { tool: createTool("extra", () => "retained") }),
      ],
      outputSchema: defineSchema((v) => v.object({ n: v.coerce.number() }))(),
      onComplete: (output) => {
        completed++;
        completedOutput = output;
      },
    });

    const handle = await executor.start("valid-default-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "completed");
    assertEquals(run?.output, { n: "42", extra: "retained" });
    assertEquals(completedOutput, { n: "42", extra: "retained" });
    assertEquals(completed, 1);
  });

  it("persists a typed failure when a nested default output violates its schema", async () => {
    const { executor, backend } = executorWith({
      id: "parent-with-invalid-child-output",
      steps: [subWorkflow("child", {
        workflow: {
          id: "invalid-child-output",
          outputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
          steps: [
            step("amount", {
              tool: createTool("nested-amount", () => "not-a-number"),
            }),
          ],
        },
      })],
    });

    const handle = await executor.start("parent-with-invalid-child-output", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "failed");
    assertEquals(run?.output, undefined);
    assertEquals(run?.nodeStates.child?.status, "failed");
    assertEquals(
      (run?.error as unknown as { code?: string })?.code,
      "OUTPUT_VALIDATION_FAILED",
    );
    assertEquals(
      (run?.error as unknown as { detail?: unknown })?.detail,
      {
        errors: [{
          path: "/amount",
          message: "Invalid input: expected number, received string",
        }],
      },
    );
  });

  it("keeps the default output without a selector: every step's output by step id", async () => {
    const { executor, backend } = executorWith({
      id: "default-output",
      steps: [step("only", { tool: createTool("only", () => ({ done: true })) })],
    });

    const handle = await executor.start("default-output", { submitted: 1 });
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.output, { only: { done: true } });
  });

  it("gives steps the parsed input and keeps the submitted input on the run", async () => {
    let seen: unknown;
    const { executor, backend } = executorWith({
      id: "parsed-input",
      inputSchema: defineSchema((v) =>
        v.object({ amount: v.coerce.number(), currency: v.string().default("EUR") })
      )(),
      steps: [
        step("read", {
          tool: createTool("read", (input) => {
            seen = input;
            return {};
          }),
          input: (context) => context.input,
        }),
      ],
    });

    const handle = await executor.start("parsed-input", { amount: "42.5" });
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(seen, { amount: 42.5, currency: "EUR" });
    assertEquals(run?.input, { amount: "42.5" });
    assertEquals(run?.context.input, { amount: 42.5, currency: "EUR" });
  });
});

describe("workflow/executor/workflow-executor input validation (#2091)", () => {
  it("rejects input that fails the inputSchema with INPUT_VALIDATION_FAILED and the validation errors", async () => {
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({ backend, enableLocking: false });
    let executions = 0;
    executor.register(
      workflow({
        id: "invalid-input",
        inputSchema: defineSchema((v) => v.object({ amount: v.number(), currency: v.string() }))(),
        steps: [
          step("side-effect", {
            tool: createTool("side-effect", () => {
              executions++;
              return {};
            }),
          }),
        ],
      }).definition,
    );

    const error = await assertRejects(
      () => executor.start("invalid-input", { amount: "not a number" }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "input-validation-failed");
    const errors = (error.context as { errors: { path: string; message: string }[] }).errors;
    assertEquals(errors.map((entry) => entry.path), ["/amount", "/currency"]);
    assert(errors.every((entry) => entry.message.length > 0));
    assertEquals(executions, 0);
    assertEquals(await backend.listRuns({ workflowId: "invalid-input" }), []);
  });
});

describe("WorkflowExecutor step that calls a missing agent", () => {
  function executorWithAgents(
    agents: Record<string, unknown>,
    admit: (agentId: string) => Promise<never>,
  ) {
    const backend = new MemoryBackend();
    let admissions = 0;
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      stepExecutor: {
        agentRegistry: {
          get: (id: string) => agents[id] as never,
          list: () => Object.keys(agents),
        },
        runAgentNode: (invocation) => {
          admissions++;
          return admit(invocation.agentId);
        },
      },
    });
    executor.register(
      workflow({ id: "calls-agent", steps: [step("todo", { agent: "replace-me" })] }).definition,
    );
    return { backend, executor, admissions: () => admissions };
  }

  it("fails the run as agent-not-found, naming the step and agent, before any admission", async () => {
    const { backend, executor, admissions } = executorWithAgents(
      { "real-agent": { id: "real-agent" } },
      () => Promise.reject(new Error("Inherited child admission failed (403)")),
    );
    const handle = await executor.start("calls-agent", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "failed");
    assertExists(run?.error);
    assertEquals((run.error as unknown as { code?: string }).code, "AGENT_NOT_FOUND");
    assert(
      run?.error?.message.includes(
        "Step todo calls agent replace-me, which does not exist in this project",
      ),
      run?.error?.message,
    );
    assertEquals(admissions(), 0);
  });

  it("still reports an admission refusal for an agent that exists", async () => {
    const { backend, executor, admissions } = executorWithAgents(
      { "replace-me": { id: "replace-me" } },
      () =>
        Promise.reject(new Error('Inherited child admission for agent "replace-me" failed (403)')),
    );
    const handle = await executor.start("calls-agent", {});
    await handle.settled();

    const run = await backend.getRun(handle.runId);
    assertEquals(run?.status, "failed");
    assertExists(run?.error);
    assertEquals((run.error as unknown as { code?: string }).code, undefined);
    assert(run?.error?.message.includes("failed (403)"), run?.error?.message);
    assertEquals(admissions(), 1);
  });
});
