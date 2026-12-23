import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  approvalDataMismatchErrors,
  approvalDataMismatchReason,
  ApprovalManager,
  describeApprovalDataIssues,
  MAX_APPROVAL_ANSWER_ERRORS,
  MAX_APPROVAL_RESPONSE_SCHEMA_BYTES,
  reconcileApprovalDecisionClaimsBeforeRetry,
  toApprovalAnswerErrors,
} from "./approval-manager.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { CONTROL_PLANE_DECISION } from "../dsl/validation.ts";
import type { PersistedPendingApproval } from "../backends/types.ts";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import type { WorkflowExecutor } from "../executor/workflow-executor.ts";
import type {
  ApprovalDecision,
  PendingApproval,
  WaitNodeConfig,
  WorkflowContext,
  WorkflowRun,
} from "../types.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { FakeTime } from "#std/testing/time";
import { getPendingApprovalResponseSchemaId } from "./pending-approval-metadata.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";

const UNRESTRICTED_SOURCE_INTEGRATION_POLICY = normalizeSourceIntegrationPolicy(undefined);

class CancelOnApprovalDecisionBackend extends MemoryBackend {
  override async updateApproval(
    runId: string,
    approvalId: string,
    decision: Parameters<MemoryBackend["updateApproval"]>[2],
  ): Promise<boolean> {
    const applied = await super.updateApproval(runId, approvalId, decision);
    await super.updateRun(runId, { status: "cancelled", completedAt: new Date() });
    return applied;
  }
}

class FailOnApprovalDecisionBackend extends MemoryBackend {
  override async updateApproval(
    runId: string,
    approvalId: string,
    decision: Parameters<MemoryBackend["updateApproval"]>[2],
  ): Promise<boolean> {
    const applied = await super.updateApproval(runId, approvalId, decision);
    await super.updateRun(runId, {
      status: "failed",
      error: { message: "sibling failed" },
      completedAt: new Date(),
    });
    return applied;
  }
}

class ReactivateBeforeExpiryStatusReadBackend extends FailOnApprovalDecisionBackend {
  private reactivateOnRead = false;

  override async updateApproval(
    runId: string,
    approvalId: string,
    decision: Parameters<MemoryBackend["updateApproval"]>[2],
  ): Promise<boolean> {
    const applied = await super.updateApproval(runId, approvalId, decision);
    this.reactivateOnRead = true;
    return applied;
  }

  override async getRun(runId: string): Promise<WorkflowRun | null> {
    if (this.reactivateOnRead) {
      this.reactivateOnRead = false;
      await super.updateRun(runId, {
        status: "pending",
        error: undefined,
        completedAt: undefined,
      });
    }
    return await super.getRun(runId);
  }
}

class ReclaimDuringDecisionBackend extends MemoryBackend {
  reclaimed = false;

  override async updateRunIfStatusAndWorker(
    runId: string,
    expectedStatuses: WorkflowRun["status"][],
    expectedWorkerId: string,
    patch: Partial<WorkflowRun>,
  ): Promise<boolean> {
    if (!this.reclaimed) {
      this.reclaimed = true;
      await super.updateRun(runId, { workerId: "worker-replacement-owner" });
    }
    return await super.updateRunIfStatusAndWorker(
      runId,
      expectedStatuses,
      expectedWorkerId,
      patch,
    );
  }
}

class DecisionDuringSaveBackend extends MemoryBackend {
  manager?: ApprovalManager;
  decisionError?: unknown;

  override async savePendingApprovalIfAbsent(
    runId: string,
    approval: PendingApproval,
  ): Promise<boolean> {
    const saved = await super.savePendingApprovalIfAbsent(runId, approval);
    if (!saved) return false;

    try {
      await this.manager?.approve(runId, approval.id, "reviewer", undefined, {
        confirmed: "yes",
      });
    } catch (error) {
      this.decisionError = error;
    }
    return true;
  }
}

class DecisionClaimDuringApprovalSaveBackend extends MemoryBackend {
  override async savePendingApprovalIfAbsent(
    runId: string,
    approval: PendingApproval,
  ): Promise<boolean> {
    const saved = await super.savePendingApprovalIfAbsent(runId, approval);
    if (!saved) return false;
    await super.updateApproval(runId, approval.id, {
      approved: true,
      approver: "reviewer",
    });
    return false;
  }
}

class RejectOwnerBoundApprovalSaveBackend extends MemoryBackend {
  override savePendingApprovalIfStatusAndWorker(): Promise<boolean> {
    return Promise.reject(new Error("approval save failed"));
  }
}

class RejectNotificationErrorUpdateBackend extends MemoryBackend {
  override updatePendingApproval(): Promise<void> {
    return Promise.reject(new Error("notification annotation unavailable"));
  }
}

describe("ApprovalManager", () => {
  let backend: MemoryBackend;
  let manager: ApprovalManager;

  function createTestRun(id: string, overrides: Partial<WorkflowRun> = {}): WorkflowRun {
    return {
      id,
      workflowId: "test-workflow",
      status: "running",
      input: { topic: "test" },
      nodeStates: {},
      currentNodes: [],
      context: { runId: id, workflowId: "test-workflow", input: { topic: "test" } },
      checkpoints: [],
      pendingApprovals: [],
      createdAt: new Date(),
      ...overrides,
      sourceIntegrationPolicy: overrides.sourceIntegrationPolicy ??
        UNRESTRICTED_SOURCE_INTEGRATION_POLICY,
    };
  }

  function createContext(runId: string): WorkflowContext {
    return { input: { topic: "test" }, runId, workflowId: "test-workflow" };
  }

  function pastDate(msAgo = 1000): Date {
    return new Date(Date.now() - msAgo);
  }

  beforeEach(() => {
    backend = new MemoryBackend();
  });

  afterEach(() => {
    manager?.stop();
  });

  describe("constructor", () => {
    it("does not auto-expire approvals when expirationCheckInterval is 0", async () => {
      using time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-no-timer";
      await backend.createRun(createTestRun(runId));

      const expiredApproval: PendingApproval = {
        id: "apr-expired",
        nodeId: "review",
        message: "Old approval",
        payload: {},
        requestedAt: pastDate(2000),
        expiresAt: pastDate(1000),
        status: "pending",
      };
      await backend.savePendingApproval(runId, expiredApproval);

      await time.tickAsync(120_000);

      const stillPending = await backend.getPendingApproval(runId, "apr-expired");
      assertEquals(stillPending?.status, "pending");

      // stop() should be safe (no timer to clear).
      manager.stop();
      manager = undefined as unknown as ApprovalManager;
    });
  });

  describe("checkExpiredApprovals", () => {
    it("expires an approval at its deadline but leaves a future approval pending", async () => {
      using _time = new FakeTime(new Date("2026-09-30T12:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      for (const [id, offset] of [["due", 0], ["future", 1]] as const) {
        await backend.createRun(createTestRun(id));
        await backend.savePendingApproval(id, {
          id: `approval-${id}`,
          nodeId: "review",
          message: "Review",
          payload: {},
          requestedAt: new Date(Date.now() - 1000),
          expiresAt: new Date(Date.now() + offset),
          status: "pending",
        });
      }
      await manager.checkExpiredApprovals();
      assertEquals((await backend.getPendingApproval("due", "approval-due"))?.status, "rejected");
      assertEquals(
        (await backend.getPendingApproval("future", "approval-future"))?.status,
        "pending",
      );
    });

    it("expires only approvals past their expiresAt", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      await backend.createRun(createTestRun("run-a"));
      await backend.createRun(createTestRun("run-b"));
      await backend.createRun(createTestRun("run-c"));

      const expiredA: PendingApproval = {
        id: "apr-a",
        nodeId: "review",
        message: "expired a",
        payload: {},
        requestedAt: pastDate(3000),
        expiresAt: pastDate(2000),
        status: "pending",
      };
      const expiredB: PendingApproval = {
        id: "apr-b",
        nodeId: "review",
        message: "expired b",
        payload: {},
        requestedAt: pastDate(3000),
        expiresAt: pastDate(1500),
        status: "pending",
      };
      const futureC: PendingApproval = {
        id: "apr-c",
        nodeId: "review",
        message: "still valid",
        payload: {},
        requestedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status: "pending",
      };

      await backend.savePendingApproval("run-a", expiredA);
      await backend.savePendingApproval("run-b", expiredB);
      await backend.savePendingApproval("run-c", futureC);

      await manager.checkExpiredApprovals("run-a");
      assertEquals((await backend.getPendingApproval("run-a", "apr-a"))?.status, "rejected");
      assertEquals((await backend.getPendingApproval("run-b", "apr-b"))?.status, "pending");

      await manager.checkExpiredApprovals();

      const a = await backend.getPendingApproval("run-a", "apr-a");
      const b = await backend.getPendingApproval("run-b", "apr-b");
      const c = await backend.getPendingApproval("run-c", "apr-c");

      // Expired approvals get flipped to "rejected" (decision approved=false)
      assertEquals(a?.status, "rejected");
      assertEquals(a?.decidedBy, "system");
      assertEquals(b?.status, "rejected");
      assertEquals(b?.decidedBy, "system");

      // The future approval is untouched
      assertEquals(c?.status, "pending");

      // Expired runs marked as failed
      const runA = await backend.getRun("run-a");
      const runB = await backend.getRun("run-b");
      const runC = await backend.getRun("run-c");
      assertEquals(runA?.status, "failed");
      assertEquals(runB?.status, "failed");
      assertEquals(runC?.status, "running");
    });

    it("does not overwrite cancellation while expiring an approval", async () => {
      backend = new CancelOnApprovalDecisionBackend();
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-expiry-cancelled";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-expiry-cancelled",
        nodeId: "review",
        message: "expired",
        payload: {},
        requestedAt: pastDate(2000),
        expiresAt: pastDate(1000),
        status: "pending",
      });

      await manager.checkExpiredApprovals();

      const run = await backend.getRun(runId);
      assertExists(run);
      assertEquals(run.status, "cancelled");
      assertEquals(run.error, undefined);
    });

    it("retains an expired decision claim when a sibling failure wins", async () => {
      backend = new FailOnApprovalDecisionBackend();
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
      });
      const runId = "run-expiry-sibling-failure";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-expiry-sibling-failure",
        nodeId: "review",
        message: "Expired review",
        requestedAt: pastDate(2_000),
        expiresAt: pastDate(1_000),
        status: "pending",
      });

      await manager.checkExpiredApprovals();

      assertEquals((await backend.getRun(runId))?.status, "failed");
      assertEquals((await backend.listApprovalDecisionClaims(runId)).length, 1);
    });

    it("retains an expiry claim when retry reactivates the run", async () => {
      backend = new ReactivateBeforeExpiryStatusReadBackend();
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-expiry-concurrent-retry";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-expiry-concurrent-retry",
        nodeId: "review",
        message: "Expired review",
        requestedAt: pastDate(2_000),
        expiresAt: pastDate(1_000),
        status: "pending",
      });

      await manager.checkExpiredApprovals();

      assertEquals((await backend.getRun(runId))?.status, "pending");
      assertEquals((await backend.listApprovalDecisionClaims(runId)).length, 1);
    });
  });

  describe("createApproval", () => {
    it("coalesces concurrent approval creation for the same live node", async () => {
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const run = createTestRun("run-concurrent-approval", {
        status: "waiting",
        workerId: "run-execution:owner",
      });
      await backend.createRun(run);

      const requests = await Promise.all([
        manager.createApproval(
          run,
          "review-node",
          { type: "wait", waitType: "approval", message: "Please approve" },
          run.context,
        ),
        manager.createApproval(
          run,
          "review-node",
          { type: "wait", waitType: "approval", message: "Please approve" },
          run.context,
        ),
      ]);

      assertEquals(requests[0]?.approvalId, requests[1]?.approvalId);
      assertEquals((await backend.getPendingApprovals(run.id)).length, 1);
      assertEquals(notifications, 1, "only the atomically persisted winner may notify");
    });

    it("coalesces ownerless creation across independent managers", async () => {
      let notifications = 0;
      const first = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const second = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const run = createTestRun("run-ownerless-concurrent-approval", { status: "waiting" });
      await backend.createRun(run);

      try {
        const requests = await Promise.all([
          first.createApproval(
            run,
            "review-node",
            { type: "wait", waitType: "approval", message: "Please approve" },
            run.context,
          ),
          second.createApproval(
            run,
            "review-node",
            { type: "wait", waitType: "approval", message: "Please approve" },
            run.context,
          ),
        ]);

        assertEquals(requests[0]?.approvalId, requests[1]?.approvalId);
        assertEquals((await backend.getPendingApprovals(run.id)).length, 1);
        assertEquals(notifications, 1);
      } finally {
        first.stop();
        second.stop();
      }
    });

    it("recognizes a decision claim that wins during ownerless approval persistence", async () => {
      backend = new DecisionClaimDuringApprovalSaveBackend();
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        decisionClaimCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const run = createTestRun("run-decision-during-approval-save", { status: "waiting" });
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review-node",
        { type: "wait", waitType: "approval", message: "Please approve" },
        run.context,
      );

      const [claim] = await backend.listApprovalDecisionClaims(run.id);
      assertExists(claim);
      assertEquals(request.approvalId, claim.approval.id);
      assertEquals(await backend.getPendingApprovals(run.id), []);
      assertEquals(notifications, 0, "the losing creator must not notify for a decided approval");
    });

    it("fails closed when ownerless creation lacks an atomic backend operation", async () => {
      Object.defineProperty(backend, "savePendingApprovalIfAbsent", { value: undefined });
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const run = createTestRun("run-legacy-ownerless-approval", { status: "waiting" });
      await backend.createRun(run);

      await assertRejects(
        () =>
          manager.createApproval(
            run,
            "review-node",
            { type: "wait", waitType: "approval", message: "Please approve" },
            run.context,
          ),
        Error,
        "atomic ownerless approval creation",
      );
      assertEquals(await backend.getPendingApprovals(run.id), []);
    });

    it("validates the timeout before resolving a dynamic payload", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const run = createTestRun("run-invalid-approval-timeout");
      let payloadCalls = 0;
      await backend.createRun(run);

      await assertRejects(
        () =>
          manager.createApproval(
            run,
            "review-node",
            {
              type: "wait",
              waitType: "approval",
              timeout: "not-a-duration",
              payload: () => {
                payloadCalls++;
                return { shouldNotRun: true };
              },
            },
            run.context,
          ),
        Error,
        "Invalid duration format",
      );

      assertEquals(payloadCalls, 0);
      assertEquals(await backend.getPendingApprovals(run.id), []);
    });

    it("isolates persisted approval identity and state from notifier mutation", async () => {
      let notifiedApprovalId: string | undefined;
      let notifiedSchemaIdentity = false;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: (approval, notifiedRun) => {
          notifiedApprovalId = approval.id;
          notifiedSchemaIdentity = Object.hasOwn(approval, "responseSchemaId");
          approval.id = "notifier-mutated-approval";
          approval.status = "approved";
          notifiedRun.id = "notifier-mutated-run";
          return Promise.resolve();
        },
      });
      const run = createTestRun("run-notifier-isolation");
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review-node",
        { type: "wait", waitType: "approval", message: "Please approve" },
        run.context,
        { responseSchemaId: '["steps","review-node"]' },
      );

      assertEquals(request.runId, run.id);
      assertEquals(request.approvalId, notifiedApprovalId);
      assertEquals(notifiedSchemaIdentity, false);
      const persisted = await backend.getPendingApproval(run.id, request.approvalId);
      assertExists(persisted);
      assertEquals(
        getPendingApprovalResponseSchemaId(persisted),
        '["steps","review-node"]',
      );
      assertEquals(persisted.id, request.approvalId);
      assertEquals(persisted.status, "pending");
      assertEquals(await backend.getPendingApprovals("notifier-mutated-run"), []);
    });

    it("keeps a durable owner-bound approval when notification annotation fails", async () => {
      backend = new RejectNotificationErrorUpdateBackend();
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => Promise.reject(new Error("approval delivery unavailable")),
      });
      const run = createTestRun("run-notification-annotation-failure", {
        status: "waiting",
        workerId: "run-execution:current-owner",
      });
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review-node",
        { type: "wait", waitType: "approval", message: "Please approve" },
        run.context,
      );

      assertEquals(request.notificationError, "approval delivery unavailable");
      const persisted = await backend.getPendingApproval(run.id, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "pending");
    });

    it("rejects a stale owner before notifying or persisting approval", async () => {
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });

      const runId = "run-stale-approval";
      const staleRun = createTestRun(runId, {
        status: "waiting",
        workerId: "run-execution:old-owner",
      });
      await backend.createRun({
        ...staleRun,
        workerId: "run-execution:new-owner",
      });

      await assertRejects(
        () =>
          manager.createApproval(
            staleRun,
            "review-node",
            {
              type: "wait",
              waitType: "approval",
              message: "Please approve",
            },
            staleRun.context,
          ),
        Error,
        "ownership changed",
      );

      assertEquals(notifications, 0);
      assertEquals(await backend.getPendingApprovals(runId), []);
    });

    it("rejects an owner-bound approval unless the run is still waiting", async () => {
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const run = createTestRun("run-not-waiting-approval", {
        status: "running",
        workerId: "run-execution:current-owner",
      });
      await backend.createRun(run);

      await assertRejects(
        () =>
          manager.createApproval(
            run,
            "review-node",
            { type: "wait", waitType: "approval", message: "Please approve" },
            run.context,
          ),
        Error,
        "ownership changed before approval persistence",
      );

      assertEquals(notifications, 0);
      assertEquals(await backend.getPendingApprovals(run.id), []);
    });

    it("drops an owner-bound approval schema when the save rejects", async () => {
      backend = new RejectOwnerBoundApprovalSaveBackend();
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const run = createTestRun("run-owner-bound-save-reject", {
        status: "waiting",
        workerId: "run-execution:current-owner",
      });
      await backend.createRun(run);

      await assertRejects(
        () =>
          manager.createApproval(
            run,
            "review-node",
            {
              type: "wait",
              waitType: "approval",
              message: "Please approve",
              responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
            },
            run.context,
          ),
        Error,
        "approval save failed",
      );

      assertEquals(
        (manager as unknown as { responseSchemas: Map<string, unknown> }).responseSchemas.size,
        0,
      );
      assertEquals(await backend.getPendingApprovals(run.id), []);
    });

    it("persists approval with computed expiresAt and resolved payload", async () => {
      using _time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-create";
      await backend.createRun(createTestRun(runId));

      const waitConfig: WaitNodeConfig = {
        type: "wait",
        waitType: "approval",
        message: "Please approve",
        payload: (ctx: WorkflowContext) => ({
          data: "resolved",
          inputTopic: (ctx.input as { topic: string }).topic,
        }),
        approvers: ["alice@example.com", "bob@example.com"],
        timeout: "1h",
      };

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review-node",
        waitConfig,
        createContext(runId),
      );

      assertExists(request.approvalId);
      assertEquals(request.runId, runId);
      assertEquals(request.nodeId, "review-node");
      assertEquals(request.message, "Please approve");

      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "pending");
      assertEquals(persisted.nodeId, "review-node");
      assertEquals(persisted.message, "Please approve");
      assertEquals(persisted.approvers, ["alice@example.com", "bob@example.com"]);
      assertEquals(persisted.payload, { data: "resolved", inputTopic: "test" });

      assertExists(persisted.expiresAt);
      assertEquals(persisted.expiresAt, new Date("2026-08-24T11:00:00.000Z"));
    });

    it("anchors expiresAt to when the approval node started", async () => {
      using _time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-started-approval-timeout";
      const run = createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: {
            nodeId: "review",
            status: "running",
            attempt: 1,
            startedAt: new Date("2026-08-24T09:50:00.000Z"),
          },
        },
      });
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review",
        { type: "wait", waitType: "approval", timeout: "1h" },
        run.context,
      );

      assertEquals(request.expiresAt, new Date("2026-08-24T10:50:00.000Z"));
    });

    it("expires an overdue approval before notifying approvers", async () => {
      using _time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const runId = "run-overdue-approval-timeout";
      const run = createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: {
            nodeId: "review",
            status: "running",
            attempt: 1,
            startedAt: new Date("2026-08-24T09:00:00.000Z"),
          },
        },
      });
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review",
        { type: "wait", waitType: "approval", timeout: "30m" },
        run.context,
      );

      assertEquals(request.expiresAt, new Date("2026-08-24T09:30:00.000Z"));
      assertEquals(notifications, 0);
      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "rejected");
      assertEquals(persisted.decidedBy, "system");
      assertEquals((await backend.getRun(runId))?.status, "failed");
    });

    it("expires an approval created exactly at its deadline before notifying", async () => {
      using _time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      let notifications = 0;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: () => {
          notifications++;
          return Promise.resolve();
        },
      });
      const runId = "run-boundary-approval-timeout";
      const run = createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: {
            nodeId: "review",
            status: "running",
            attempt: 1,
            startedAt: new Date("2026-08-24T09:30:00.000Z"),
          },
        },
      });
      await backend.createRun(run);

      const request = await manager.createApproval(
        run,
        "review",
        { type: "wait", waitType: "approval", timeout: "30m" },
        run.context,
      );

      assertEquals(request.expiresAt, new Date("2026-08-24T10:00:00.000Z"));
      assertEquals(notifications, 0);
      assertEquals(
        (await backend.getPendingApproval(runId, request.approvalId))?.status,
        "rejected",
      );
    });

    it("omits expiresAt when no timeout is supplied", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-no-timeout";
      await backend.createRun(createTestRun(runId));

      const waitConfig: WaitNodeConfig = {
        type: "wait",
        waitType: "approval",
        message: "No timeout",
        payload: { foo: "bar" },
        approvers: ["alice"],
      };

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "node-x",
        waitConfig,
        createContext(runId),
      );

      assertEquals(request.expiresAt, undefined);

      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.expiresAt, undefined);
      assertEquals(persisted.payload, { foo: "bar" });
    });
  });

  describe("createApproval notification failures", () => {
    const failingNotifier = () => Promise.reject(new Error("pager down"));

    it("records a notifier failure on an owner-bound approval", async () => {
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: failingNotifier,
      });

      const runId = "run-owner-bound-notify-failure";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        workerId: "run-execution:current-owner",
      }));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review-node",
        { type: "wait", waitType: "approval", message: "Approve please", payload: {} },
        createContext(runId),
      );

      assertEquals(
        request.notificationError,
        "pager down",
        "a failed notification is reported to the caller so it can re-notify",
      );

      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "pending", "the approval survives a failed notification");
      assertEquals(
        persisted.notificationError,
        "pager down",
        "the owner-bound write-back records the delivery failure",
      );
    });

    it("records a notifier failure on an ownerless approval", async () => {
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: failingNotifier,
      });

      const runId = "run-ownerless-notify-failure";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review-node",
        { type: "wait", waitType: "approval", message: "Approve please", payload: {} },
        createContext(runId),
      );

      assertEquals(
        request.notificationError,
        "pager down",
        "a failed notification is reported to the caller so it can re-notify",
      );

      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "pending", "the approval survives a failed notification");
      assertEquals(
        persisted.notificationError,
        "pager down",
        "the initial append records the delivery failure",
      );
    });

    it("warns when a backend cannot persist a notifier failure", async () => {
      Object.defineProperty(backend, "updatePendingApproval", { value: undefined });
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        notifier: failingNotifier,
      });
      const messages: string[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => messages.push(entry.message));
      try {
        const runId = "run-notify-failure-without-patch-support";
        await backend.createRun(createTestRun(runId, { status: "waiting" }));
        await manager.createApproval(
          await backend.getRun(runId) as WorkflowRun,
          "review-node",
          { type: "wait", waitType: "approval", message: "Approve please", payload: {} },
          createContext(runId),
        );
      } finally {
        unsubscribe();
      }

      assertEquals(
        messages.some((message) => message.includes("cannot persist approval notification state")),
        true,
      );
    });
  });

  describe("approval lookup", () => {
    it("falls back to the pending list when direct lookup is unavailable", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-legacy-approval-lookup";
      const approval: PendingApproval = {
        id: "apr-legacy-lookup",
        nodeId: "review",
        message: "Please approve",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      };
      await backend.createRun(createTestRun(runId));
      await backend.savePendingApproval(runId, approval);
      Object.defineProperty(backend, "getPendingApproval", { value: undefined });

      assertEquals(await manager.getApproval(runId, approval.id), approval);
    });

    it("lists only pending approvals through the backend receiver and filters", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      await backend.createRun(createTestRun("run-list-a", { workflowId: "workflow-a" }));
      await backend.createRun(createTestRun("run-list-b", { workflowId: "workflow-b" }));
      await backend.savePendingApproval("run-list-a", {
        id: "apr-alice",
        nodeId: "review-a",
        message: "Alice",
        payload: {},
        approvers: ["alice"],
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.savePendingApproval("run-list-a", {
        id: "apr-decided",
        nodeId: "review-decided",
        message: "Decided",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval("run-list-a", "apr-decided", {
        approved: true,
        approver: "alice",
      });
      await backend.savePendingApproval("run-list-b", {
        id: "apr-bob",
        nodeId: "review-b",
        message: "Bob",
        payload: {},
        approvers: ["bob"],
        requestedAt: new Date(),
        status: "pending",
      });

      const all = await manager.listAllPending();
      assertEquals(all.map(({ approval }) => approval.id), ["apr-alice", "apr-bob"]);
      const filtered = await manager.listAllPending({
        workflowId: "workflow-a",
        approver: "alice",
      });
      assertEquals(filtered.map(({ approval }) => approval.id), ["apr-alice"]);
    });
  });

  describe("processDecision", () => {
    it("rejects expired and unauthorized decisions without changing approvals", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-decision-guards";
      await backend.createRun(createTestRun(runId));
      await backend.savePendingApproval(runId, {
        id: "apr-expired-decision",
        nodeId: "expired-review",
        message: "Expired",
        payload: {},
        requestedAt: pastDate(2_000),
        expiresAt: pastDate(1_000),
        status: "pending",
      });
      await backend.savePendingApproval(runId, {
        id: "apr-restricted-decision",
        nodeId: "restricted-review",
        message: "Restricted",
        payload: {},
        approvers: ["alice"],
        requestedAt: new Date(),
        status: "pending",
      });

      await assertRejects(
        () => manager.approve(runId, "apr-expired-decision", "alice"),
        Error,
        "Approval has expired",
      );
      await assertRejects(
        () => manager.approve(runId, "apr-restricted-decision", "mallory"),
        Error,
        "Not authorized",
      );

      assertEquals(
        (await backend.getPendingApproval(runId, "apr-expired-decision"))?.status,
        "pending",
      );
      assertEquals(
        (await backend.getPendingApproval(runId, "apr-restricted-decision"))?.status,
        "pending",
      );
      assertEquals((await backend.getRun(runId))?.nodeStates, {});
    });

    it("refuses every decision on an approval that names an empty approver list", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-empty-approvers";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-empty-approvers",
        nodeId: "review",
        message: "Nobody named",
        payload: {},
        approvers: [],
        requestedAt: new Date(),
        status: "pending",
      });

      await assertRejects(
        () => manager.approve(runId, "apr-empty-approvers", "anyone"),
        Error,
        "names no approvers",
      );
      await assertRejects(
        () => manager.reject(runId, "apr-empty-approvers", "anyone"),
        Error,
        "names no approvers",
      );
      assertEquals(
        (await backend.getPendingApproval(runId, "apr-empty-approvers"))?.status,
        "pending",
      );
    });

    it("decides named selectors only through a matching control-plane resolution", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-named-selectors";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      const run = (await backend.getRun(runId))!;
      const created = await manager.createApproval(
        { ...run, nodeStates: { review: { nodeId: "review", status: "running", attempt: 1 } } },
        "review",
        { type: "wait", waitType: "approval", approvers: ["list:finance", "role:admin"] },
        createContext(runId),
        { requestedBy: "user:maker", notify: false },
      );
      const targets = ["list:finance", "role:admin"];
      const decide = (approver: string, keys: readonly string[]) =>
        manager[CONTROL_PLANE_DECISION](runId, created.approvalId, {
          approved: true,
          approver,
        }, keys);

      // A plain SDK decision never matches a role or group literally.
      await assertRejects(
        () => manager.approve(runId, created.approvalId, "user:clara"),
        Error,
        "Not authorized",
      );
      // A resolution for other selectors, a subset, or a non-person is refused.
      await assertRejects(() => decide("user:clara", ["list:finance"]), Error, "Not authorized");
      await assertRejects(
        () => decide("user:clara", ["role:admin", "list:finance"]),
        Error,
        "Not authorized",
      );
      await assertRejects(() => decide("role:admin", targets), Error, "Not authorized");
      // Whoever started the run cannot decide it, even when a selector resolves to them.
      await assertRejects(() => decide("user:maker", targets), Error, "started the run");
      assertEquals(
        (await backend.getPendingApproval(runId, created.approvalId))?.status,
        "pending",
      );

      await decide("user:clara", targets);
      assertEquals(
        (await backend.getPendingApproval(runId, created.approvalId))?.decidedBy,
        "user:clara",
      );
    });

    it("refuses a control-plane resolution on a wait that names nobody", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-named-empty";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-named-empty",
        nodeId: "review",
        message: "Nobody named",
        payload: {},
        approvers: [],
        requestedAt: new Date(),
        status: "pending",
      });
      await assertRejects(
        () =>
          manager[CONTROL_PLANE_DECISION](runId, "apr-named-empty", {
            approved: true,
            approver: "user:clara",
          }, []),
        Error,
        "names no approvers",
      );
    });

    it("refuses an approval from its requester or a maker, case-insensitively", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-four-eyes";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      const run = (await backend.getRun(runId))!;
      const created = await manager.createApproval(
        { ...run, nodeStates: { review: { nodeId: "review", status: "running", attempt: 1 } } },
        "review",
        {
          type: "wait",
          waitType: "approval",
          approvers: ["alice", "bob", "carol"],
        },
        createContext(runId),
        { requestedBy: "Alice", makers: ["CAROL"], notify: false },
      );

      await assertRejects(
        () => manager.approve(runId, created.approvalId, "alice"),
        Error,
        "started the run",
      );
      await assertRejects(
        () => manager.approve(runId, created.approvalId, "carol"),
        Error,
        "maker",
      );
      assertEquals(
        (await backend.getPendingApproval(runId, created.approvalId))?.status,
        "pending",
      );

      await manager.approve(runId, created.approvalId, "bob");
      assertEquals(
        (await backend.getPendingApproval(runId, created.approvalId))?.decidedBy,
        "bob",
      );
    });

    it("keeps approvals without a requester open to the approvers they name", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-named-approvers";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-named",
        nodeId: "review",
        message: "Named",
        payload: {},
        approvers: ["alice"],
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-named", "alice");
      assertEquals((await backend.getPendingApproval(runId, "apr-named"))?.status, "approved");
    });

    it("rejects a decision at the exact deadline but accepts one just before it", async () => {
      using time = new FakeTime(new Date("2026-09-30T12:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      for (const id of ["due", "live"]) {
        await backend.createRun(createTestRun(`run-boundary-${id}`, { status: "waiting" }));
        await backend.savePendingApproval(`run-boundary-${id}`, {
          id: `apr-boundary-${id}`,
          nodeId: "review",
          message: "Review",
          payload: {},
          requestedAt: new Date(Date.now() - 1_000),
          expiresAt: new Date(Date.now() + 1),
          status: "pending",
        });
      }

      await manager.reject("run-boundary-live", "apr-boundary-live", "alice");
      time.tick(1);
      await assertRejects(
        () => manager.approve("run-boundary-due", "apr-boundary-due", "alice"),
        Error,
        "Approval has expired",
      );

      assertEquals(
        (await backend.getPendingApproval("run-boundary-live", "apr-boundary-live"))?.status,
        "rejected",
      );
      assertEquals(
        (await backend.getPendingApproval("run-boundary-due", "apr-boundary-due"))?.status,
        "pending",
      );
    });

    it("rejects a malformed direct decision before changing the approval", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-malformed-direct-decision";
      await backend.createRun(createTestRun(runId));
      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        { type: "wait", waitType: "approval", message: "Please approve" },
        createContext(runId),
      );

      await assertRejects(() =>
        manager.processDecision(runId, request.approvalId, {
          approved: "yes",
          approver: "reviewer",
        } as unknown as ApprovalDecision)
      );

      const persisted = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(persisted);
      assertEquals(persisted.status, "pending");
    });

    it("rejects invalid structured approval data before persisting a direct approval", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-direct-invalid-data";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) =>
            v.object({ correctedName: v.string(), confirmed: v.boolean() })
          )(),
        },
        createContext(runId),
      );

      const error = await assertRejects(() =>
        manager.approve(runId, request.approvalId, "reviewer", undefined, {
          correctedName: 42,
        })
      );
      // veryfront-issue-inbox#5586: a caller can tell a bad answer from a failed decision.
      // Its reason is the issue codes only: no validator message, no path, nothing from the answer.
      assertEquals(approvalDataMismatchReason(error), "invalid_type");
      assertEquals(approvalDataMismatchReason(new Error("other")), undefined);
      assertEquals(
        describeApprovalDataIssues([
          { path: ["byEmail", "ada@example.com"], message: 'Rejected "4111 1111"', code: "custom" },
          { path: [], message: "token=abc", code: "token=abc" },
          { path: ["note"], message: "bad" },
          { path: ["other"], message: "bad", code: "custom" },
        ]),
        "custom, invalid",
      );
      assertEquals(describeApprovalDataIssues([]), "invalid");

      const pending = await backend.getPendingApprovals(runId);
      assertEquals(pending.length, 1);
      assertEquals(pending[0]?.status, "pending");

      // The approval stays open: a valid answer still decides it.
      await manager.approve(runId, request.approvalId, "reviewer", undefined, {
        correctedName: "Ada",
        confirmed: true,
      });
      const stillPending = (await backend.getPendingApprovals(runId))
        .filter((approval) => approval.status === "pending");
      assertEquals(stillPending, []);
    });

    it("names each refused field by its declared path, without repeating the answer", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-refused-field-paths";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) =>
            v.object({
              amount: v.number(),
              note: v.string().refine((note) => note !== "4111 1111", "Rejected 4111 1111"),
              payee: v.object({ iban: v.string() }).nullable(),
              lines: v.array(v.object({ quantity: v.number() })),
              byEmail: v.record(v.string(), v.number()),
            })
          )(),
        },
        createContext(runId),
      );

      const error = await assertRejects(() =>
        manager.approve(runId, request.approvalId, "reviewer", undefined, {
          note: "4111 1111",
          payee: { iban: 7 },
          lines: [{ quantity: 1 }, { quantity: "two" }],
          byEmail: { "ada@example.com": "lots" },
        })
      );
      // veryfront-issue-inbox#5601: each message goes under its own field. A path keeps only the
      // keys the responseSchema declares, and every message is a fixed text for the issue code.
      assertEquals(approvalDataMismatchErrors(error), [
        { path: ["amount"], message: "Required" },
        { path: ["note"], message: "Invalid value" },
        { path: ["payee", "iban"], message: "Wrong type" },
        { path: ["lines", 1, "quantity"], message: "Wrong type" },
        { path: ["byEmail"], message: "Wrong type" },
      ]);
      assertEquals(
        /4111|ada@example|lots|two/.test(JSON.stringify(approvalDataMismatchErrors(error))),
        false,
      );
      assertEquals(approvalDataMismatchErrors(new Error("other")), []);
    });

    it("keeps no path for a responseSchema the pause withholds", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-refused-withheld-schema";
      await backend.createRun(createTestRun(runId));
      const refuse = async (nodeId: string, responseSchema: Schema<unknown>, data: unknown) => {
        const request = await manager.createApproval(
          await backend.getRun(runId) as WorkflowRun,
          nodeId,
          { type: "wait", waitType: "approval", message: "Please approve", responseSchema },
          createContext(runId),
        );
        return approvalDataMismatchErrors(
          await assertRejects(() =>
            manager.approve(runId, request.approvalId, "reviewer", undefined, data)
          ),
        );
      };

      // An optional schema is not published, so Studio has no field to put a message under.
      assertEquals(
        await refuse(
          "optional",
          defineSchema((v) => v.object({ amount: v.number() }).optional())(),
          { amount: "lots" },
        ),
        [{ path: [], message: "Wrong type" }],
      );
      // Neither is one over the publication bound.
      const huge = defineSchema((v) =>
        v.object({
          amount: v.number(),
          kind: v.enum(["x".repeat(MAX_APPROVAL_RESPONSE_SCHEMA_BYTES)]).optional(),
        })
      )();
      assertEquals(await refuse("huge", huge, { amount: "lots" }), [
        { path: [], message: "Wrong type" },
      ]);
    });

    it("bounds the refused fields and drops what the schema does not declare", () => {
      const schema: JsonSchema = {
        type: "object",
        properties: {
          amount: { type: "number" },
          tags: { type: "array", items: { type: "string" } },
        },
      };
      assertEquals(
        toApprovalAnswerErrors(
          [
            { path: [], message: "token=abc", code: "token=abc" },
            { path: ["amount"], message: "x", code: "too_small" },
            { path: ["tags", 3], message: "x", code: "invalid_format" },
            // An index the answer's array does not have: a validator made it up (a customer id).
            { path: ["tags", 4111], message: "x", code: "custom" },
            { path: ["tags", "3"], message: "x", code: "too_big" },
            { path: ["constructor"], message: "x", code: "invalid_value" },
            { path: ["ada@example.com"], message: "x", code: "unrecognized_keys" },
          ],
          schema,
          { amount: 1, tags: ["a", "b", "c", 4] },
        ),
        [
          { path: [], message: "Invalid value" },
          { path: ["amount"], message: "Too small or too short" },
          { path: ["tags", 3], message: "Wrong format" },
          { path: ["tags"], message: "Invalid value" },
          { path: ["tags"], message: "Too big or too long" },
          { path: [], message: "Not an allowed value" },
          { path: [], message: "Unknown field" },
        ],
      );
      // Union variants that share a parent key: the path follows whichever variant declares it.
      const variants: JsonSchema = {
        anyOf: [
          { type: "object", properties: { details: { type: "object", properties: {} } } },
          {
            type: "object",
            properties: {
              details: { type: "object", properties: { amount: { type: "number" } } },
            },
          },
        ],
      };
      assertEquals(
        toApprovalAnswerErrors(
          [
            { path: ["details", "amount"], message: "x", code: "invalid_type" },
            { path: ["details", "ada@example.com"], message: "x", code: "invalid_type" },
          ],
          variants,
          { details: { amount: "x", "ada@example.com": 1 } },
        ),
        [
          { path: ["details", "amount"], message: "Wrong type" },
          { path: ["details"], message: "Wrong type" },
        ],
      );
      // No answer at all is a missing answer, not a wrong type.
      assertEquals(
        toApprovalAnswerErrors(
          [{ path: [], message: "x", code: "invalid_type" }],
          schema,
          undefined,
        ),
        [{ path: [], message: "Required" }],
      );
      // No published schema: nothing proves a key is declared, so no path is kept.
      assertEquals(
        toApprovalAnswerErrors(
          [{ path: ["amount"], message: "x", code: "invalid_type" }],
          undefined,
          {
            amount: "x",
          },
        ),
        [{ path: [], message: "Wrong type" }],
      );
      const many = Array.from({ length: MAX_APPROVAL_ANSWER_ERRORS + 5 }, () => ({
        path: ["amount"],
        message: "x",
        code: "custom",
      }));
      assertEquals(toApprovalAnswerErrors(many, schema, {}).length, MAX_APPROVAL_ANSWER_ERRORS);
    });

    it("rejects omitted structured approval data when the response schema requires it", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-direct-missing-data";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
        },
        createContext(runId),
      );

      await assertRejects(() => manager.approve(runId, request.approvalId, "reviewer"));

      const pending = await backend.getPendingApprovals(runId);
      assertEquals(pending.length, 1);
      assertEquals(pending[0]?.status, "pending");
    });

    // veryfront-issue-inbox#5586: a denial answers nothing, so it needs no data, whatever the schema asks.
    it("rejects an approval without data even when the response schema requires it", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-direct-reject-without-data";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
        },
        createContext(runId),
      );

      await manager.reject(runId, request.approvalId, "reviewer", "Not this time");

      const stillPending = (await backend.getPendingApprovals(runId))
        .filter((approval) => approval.status === "pending");
      assertEquals(stillPending, []);
    });

    it("returns the response schema a decision is validated against", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-response-schema-read";
      await backend.createRun(createTestRun(runId));
      const responseSchema = defineSchema((v) => v.object({ amount: v.number() }))();
      const run = await backend.getRun(runId) as WorkflowRun;
      const withSchema = await manager.createApproval(
        run,
        "manager-approval",
        { type: "wait", waitType: "approval", message: "Amount?", responseSchema },
        createContext(runId),
      );
      const withoutSchema = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "legal-approval",
        { type: "wait", waitType: "approval", message: "Approve?" },
        createContext(runId),
      );

      assertEquals(await manager.getResponseSchema(runId, withSchema.approvalId), responseSchema);
      assertEquals(await manager.getResponseSchema(runId, withoutSchema.approvalId), undefined);
      assertEquals(await manager.getResponseSchema(runId, "missing"), undefined);
    });

    it("projects persisted approvals before invoking the response schema resolver", async () => {
      let resolverSawPrivateSchemaId = false;
      manager = new ApprovalManager({
        backend,
        expirationCheckInterval: 0,
        responseSchemaResolver: ({ approval }) => {
          resolverSawPrivateSchemaId = Object.hasOwn(approval, "responseSchemaId");
          return defineSchema((v) => v.object({ confirmed: v.boolean() }))();
        },
      });
      const runId = "run-direct-resolver-projection";
      await backend.createRun(createTestRun(runId));
      await backend.savePendingApproval(
        runId,
        {
          id: "apr-direct-resolver-projection",
          nodeId: "review",
          message: "Please approve",
          payload: {},
          requestedAt: new Date(),
          status: "pending",
          responseSchemaId: '["steps","review"]',
        } satisfies PersistedPendingApproval,
      );

      await manager.approve(runId, "apr-direct-resolver-projection", "reviewer", undefined, {
        confirmed: true,
      });

      assertEquals(resolverSawPrivateSchemaId, false);
    });

    it("registers a direct approval schema before the persisted approval can be decided", async () => {
      const racingBackend = new DecisionDuringSaveBackend();
      backend = racingBackend;
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      racingBackend.manager = manager;
      const runId = "run-direct-schema-race";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
        },
        createContext(runId),
      );

      assertExists(racingBackend.decisionError);
      const pending = await backend.getPendingApprovals(runId);
      assertEquals(pending.length, 1);
      assertEquals(pending[0]?.id, request.approvalId);
      assertEquals(pending[0]?.status, "pending");
    });

    it("drops a direct approval schema after a decision is persisted", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-direct-schema-cleanup";
      await backend.createRun(createTestRun(runId));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
        },
        createContext(runId),
      );
      assertEquals(
        (manager as unknown as { responseSchemas: Map<string, unknown> }).responseSchemas.size,
        1,
      );

      await manager.approve(runId, request.approvalId, "reviewer", undefined, {
        confirmed: true,
      });

      assertEquals(
        (manager as unknown as { responseSchemas: Map<string, unknown> }).responseSchemas.size,
        0,
      );
    });

    it("drops a direct approval schema after expiration is persisted", async () => {
      using time = new FakeTime(new Date("2026-08-24T10:00:00.000Z"));
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-expired-schema-cleanup";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "review",
        {
          type: "wait",
          waitType: "approval",
          message: "Please approve",
          timeout: "1ms",
          responseSchema: defineSchema((v) => v.object({ confirmed: v.boolean() }))(),
        },
        createContext(runId),
      );
      assertEquals(
        (manager as unknown as { responseSchemas: Map<string, unknown> }).responseSchemas.size,
        1,
      );

      assertExists(await backend.getPendingApproval(runId, request.approvalId));
      await time.tickAsync(2);

      await manager.checkExpiredApprovals();

      assertEquals(
        (manager as unknown as { responseSchemas: Map<string, unknown> }).responseSchemas.size,
        0,
      );
    });

    it("resumes an owner-bound run with the same worker ID", async () => {
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: (...args: unknown[]) => {
          resumeCalls.push(args);
          return Promise.resolve();
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({ backend, executor, expirationCheckInterval: 0 });
      const runId = "run-owner-bound-decision";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        workerId: "worker-current-owner",
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-owner-bound-decision",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-owner-bound-decision", "reviewer");

      assertEquals(resumeCalls, [[runId, undefined, "worker-current-owner"]]);
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("recovers a durable approval decision after the deciding process exits", async () => {
      const runId = "run-recover-decision";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        workerId: "worker-current-owner",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-recover-decision",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(runId, "apr-recover-decision", {
        approved: true,
        approver: "reviewer",
        comment: "approved after review",
        data: { confirmed: true },
      });
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: (...args: unknown[]) => {
          resumeCalls.push(args);
          return Promise.resolve();
        },
      } as unknown as WorkflowExecutor;

      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
      });
      await manager.checkApprovalDecisionClaims();

      const run = await backend.getRun(runId);
      assertEquals(run?.nodeStates.review?.status, "completed");
      assertEquals(run?.context.review, {
        approved: true,
        approver: "reviewer",
        comment: "approved after review",
        data: { confirmed: true },
        decidedAt: (run?.context.review as { decidedAt: string }).decidedAt,
      });
      assertEquals(resumeCalls, [[runId, undefined, "worker-current-owner"]]);
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("leases abandoned decision recovery across manager instances", async () => {
      using time = new FakeTime(new Date("2026-08-26T10:00:00.000Z"));
      const runId = "run-cross-manager-decision-recovery";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-cross-manager-decision-recovery",
        nodeId: "review",
        message: "approve me",
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(runId, "apr-cross-manager-decision-recovery", {
        approved: true,
        approver: "reviewer",
      });
      await time.tickAsync(30_000);

      const resumeStarted = Promise.withResolvers<void>();
      const releaseResume = Promise.withResolvers<void>();
      let resumeCalls = 0;
      const executor = {
        resume: async () => {
          resumeCalls++;
          resumeStarted.resolve();
          await releaseResume.promise;
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 30_000,
        decisionClaimCheckInterval: 0,
      });
      const otherManager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 30_000,
        decisionClaimCheckInterval: 0,
      });

      try {
        const firstRecovery = manager.checkApprovalDecisionClaims();
        await resumeStarted.promise;
        await otherManager.checkApprovalDecisionClaims();

        assertEquals(resumeCalls, 1);
        releaseResume.resolve();
        await firstRecovery;
        assertEquals(await backend.listApprovalDecisionClaims(runId), []);
      } finally {
        releaseResume.resolve();
        otherManager.stop();
      }
    });

    it("does not apply an old decision claim to a newer wait instance", async () => {
      const runId = "run-repeated-approval-claim-recovery";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: {
            nodeId: "review",
            status: "running",
            attempt: 1,
            _waitInstanceId: "wait-2",
          },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-old-iteration",
        nodeId: "review",
        waitInstanceId: "wait-1",
        message: "approve iteration one",
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(runId, "apr-old-iteration", {
        approved: true,
        approver: "reviewer",
      });
      await backend.savePendingApproval(runId, {
        id: "apr-current-iteration",
        nodeId: "review",
        waitInstanceId: "wait-2",
        message: "approve iteration two",
        requestedAt: new Date(),
        status: "pending",
      });
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: (...args: unknown[]) => {
          resumeCalls.push(args);
          return Promise.resolve();
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
      });

      await manager.checkApprovalDecisionClaims();

      const run = await backend.getRun(runId);
      assertEquals(run?.nodeStates.review?._waitInstanceId, "wait-2");
      assertEquals(run?.nodeStates.review?.status, "running");
      assertEquals(run?.context.review, undefined);
      assertEquals(resumeCalls, []);
      assertEquals(
        (await backend.getPendingApprovals(runId)).map(({ id }) => id),
        ["apr-current-iteration"],
      );
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("does not replay an old decision claim while preparing a newer wait for retry", async () => {
      const runId = "run-retry-newer-wait-instance";
      await backend.createRun(createTestRun(runId, {
        status: "pending",
        nodeStates: {
          review: {
            nodeId: "review",
            status: "running",
            attempt: 1,
            _waitInstanceId: "wait-2",
          },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-retry-old-iteration",
        nodeId: "review",
        message: "approve the old iteration",
        requestedAt: new Date(),
        status: "pending",
        waitInstanceId: "wait-1",
      });
      await backend.updateApproval(runId, "apr-retry-old-iteration", {
        approved: true,
        approver: "reviewer",
      });

      await reconcileApprovalDecisionClaimsBeforeRetry(backend, runId);

      const run = await backend.getRun(runId);
      assertEquals(run?.nodeStates.review?._waitInstanceId, "wait-2");
      assertEquals(run?.nodeStates.review?.status, "running");
      assertEquals(run?.context.review, undefined);
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("reschedules a young decision claim when periodic sweeping is disabled", async () => {
      using time = new FakeTime(new Date("2026-08-26T10:00:00.000Z"));
      const runId = "run-young-decision-claim";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-young-decision-claim",
        nodeId: "review",
        message: "approve me",
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(runId, "apr-young-decision-claim", {
        approved: true,
        approver: "reviewer",
      });
      const executor = { resume: () => Promise.resolve() } as unknown as WorkflowExecutor;

      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 30_000,
      });
      await manager.checkApprovalDecisionClaims();
      assertEquals((await backend.getRun(runId))?.nodeStates.review?.status, "running");

      await time.tickAsync(30_000);
      await manager.checkApprovalDecisionClaims();

      assertEquals((await backend.getRun(runId))?.nodeStates.review?.status, "completed");
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("discovers a decision claim created after no-sweep startup", async () => {
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: (...args: unknown[]) => {
          resumeCalls.push(args);
          return Promise.resolve();
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
        decisionClaimCheckInterval: 5,
      });
      await manager.checkApprovalDecisionClaims();

      const runId = "run-late-decision-claim";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-late-decision-claim",
        nodeId: "review",
        message: "approve me",
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.updateApproval(runId, "apr-late-decision-claim", {
        approved: true,
        approver: "reviewer",
      });

      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await backend.getRun(runId))?.nodeStates.review?.status === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assertEquals((await backend.getRun(runId))?.nodeStates.review?.status, "completed");
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
      assertEquals(resumeCalls.length, 1);
    });

    it("retains a decision claim when a retryable run failure wins the race", async () => {
      backend = new FailOnApprovalDecisionBackend();
      const executor = { resume: () => Promise.resolve() } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
      });
      const runId = "run-failed-decision-race";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-failed-decision-race",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-failed-decision-race", "reviewer");

      assertEquals((await backend.listApprovalDecisionClaims(runId)).length, 1);
      await backend.updateRun(runId, {
        status: "waiting",
        error: undefined,
        completedAt: undefined,
      });
      await manager.checkApprovalDecisionClaims();
      assertEquals((await backend.getRun(runId))?.nodeStates.review?.status, "completed");
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
    });

    it("retains a failed run decision claim beyond one day for a later retry", async () => {
      using time = new FakeTime(new Date("2026-08-26T10:00:00.000Z"));
      backend = new FailOnApprovalDecisionBackend();
      const executor = { resume: () => Promise.resolve() } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({
        backend,
        executor,
        expirationCheckInterval: 0,
        decisionClaimRecoveryDelay: 0,
      });
      const runId = "run-abandoned-failed-decision";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          review: { nodeId: "review", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-abandoned-failed-decision",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-abandoned-failed-decision", "reviewer");
      assertEquals((await backend.listApprovalDecisionClaims(runId)).length, 1);

      await time.tickAsync(30 * 24 * 60 * 60 * 1_000);
      await manager.checkApprovalDecisionClaims();

      assertEquals((await backend.listApprovalDecisionClaims(runId)).length, 1);
      assertEquals((await backend.getRun(runId))?.status, "failed");
    });

    it("reconciles a decision when ownership changes during the run patch", async () => {
      backend = new ReclaimDuringDecisionBackend();
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: (...args: unknown[]) => {
          resumeCalls.push(args);
          return Promise.resolve();
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({ backend, executor, expirationCheckInterval: 0 });
      const runId = "run-reclaimed-during-decision";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        workerId: "worker-original-owner",
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-reclaimed-during-decision",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-reclaimed-during-decision", "reviewer");

      const reconciledRun = await backend.getRun(runId);
      assertEquals(reconciledRun?.workerId, "worker-replacement-owner");
      assertEquals(
        (reconciledRun?.context.review as { approved?: boolean })?.approved,
        true,
      );
      assertEquals(resumeCalls, [[runId, undefined, "worker-replacement-owner"]]);
    });

    it("retries resume when ownership changes after the run patch", async () => {
      const resumeCalls: unknown[][] = [];
      const executor = {
        resume: async (...args: unknown[]) => {
          resumeCalls.push(args);
          if (resumeCalls.length === 1) {
            await backend.updateRun(String(args[0]), { workerId: "worker-replacement-owner" });
            throw new Error("execution ownership has changed");
          }
        },
      } as unknown as WorkflowExecutor;
      manager = new ApprovalManager({ backend, executor, expirationCheckInterval: 0 });
      const runId = "run-reclaimed-before-resume";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        workerId: "worker-original-owner",
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-reclaimed-before-resume",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.approve(runId, "apr-reclaimed-before-resume", "reviewer");

      assertEquals(resumeCalls, [
        [runId, undefined, "worker-original-owner"],
        [runId, undefined, "worker-replacement-owner"],
      ]);
    });

    it("refuses a decision from an approver outside the approvers list", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-unauthorized-approver";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "decision-node",
        {
          type: "wait",
          waitType: "approval",
          message: "Approve please",
          payload: { ticket: 1 },
          approvers: ["alice"],
        },
        createContext(runId),
      );

      await assertRejects(
        () => manager.approve(runId, request.approvalId, "mallory"),
        Error,
        "Not authorized to approve this request",
      );

      const untouched = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(untouched);
      assertEquals(
        untouched.status,
        "pending",
        "a refused approver must not resolve the approval",
      );

      const run = await backend.getRun(runId);
      assertExists(run);
      assertEquals(run.status, "waiting", "a refused approver must not advance the run");
      assertEquals(
        run.context["decision-node"],
        undefined,
        "a refused approver must not record a decision on the run context",
      );
    });

    it("refuses concurrent approvals before mutating a replacement-semantics backend", async () => {
      Object.defineProperty(backend, "supportsRunPatchKeyMerge", { value: false });
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-replacement-concurrent-approvals";
      await backend.createRun(createTestRun(runId, {
        status: "waiting",
        nodeStates: {
          reviewA: { nodeId: "reviewA", status: "running", attempt: 1 },
          reviewB: { nodeId: "reviewB", status: "running", attempt: 1 },
        },
      }));
      await backend.savePendingApproval(runId, {
        id: "apr-replacement-a",
        nodeId: "reviewA",
        message: "approve A",
        requestedAt: new Date(),
        status: "pending",
      });
      await backend.savePendingApproval(runId, {
        id: "apr-replacement-b",
        nodeId: "reviewB",
        message: "approve B",
        requestedAt: new Date(),
        status: "pending",
      });

      await assertRejects(
        () => manager.approve(runId, "apr-replacement-a", "reviewer"),
        Error,
        "Concurrent approval outcomes require",
      );

      assertEquals(
        (await backend.getPendingApprovals(runId)).map(({ status }) => status),
        ["pending", "pending"],
      );
      assertEquals(await backend.listApprovalDecisionClaims(runId), []);
      assertEquals((await backend.getRun(runId))?.context.reviewA, undefined);
      assertEquals((await backend.getRun(runId))?.context.reviewB, undefined);
    });

    it("refuses a decision on an already-expired approval", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-expired-decision";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-expired-decision",
        nodeId: "review",
        message: "approve me",
        payload: {},
        requestedAt: pastDate(2000),
        expiresAt: pastDate(1000),
        status: "pending",
      });

      await assertRejects(
        () => manager.approve(runId, "apr-expired-decision", "reviewer"),
        Error,
        "Approval has expired",
      );

      const untouched = await backend.getPendingApproval(runId, "apr-expired-decision");
      assertExists(untouched);
      assertEquals(
        untouched.status,
        "pending",
        "a decision past expiresAt must leave the approval pending",
      );

      const run = await backend.getRun(runId);
      assertExists(run);
      assertEquals(run.status, "waiting", "an expired decision must not advance the run");
      assertEquals(
        run.context.review,
        undefined,
        "an expired decision must not be recorded on the run context",
      );
    });

    it("updates approval and run state without an executor", async () => {
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });

      const runId = "run-decide";
      await backend.createRun(createTestRun(runId));

      const waitConfig: WaitNodeConfig = {
        type: "wait",
        waitType: "approval",
        message: "Approve please",
        payload: { ticket: 1 },
        approvers: ["alice"],
      };

      const request = await manager.createApproval(
        await backend.getRun(runId) as WorkflowRun,
        "decision-node",
        waitConfig,
        createContext(runId),
      );

      await manager.processDecision(runId, request.approvalId, {
        approved: true,
        approver: "alice",
        comment: "looks good",
      });

      const updated = await backend.getPendingApproval(runId, request.approvalId);
      assertExists(updated);
      assertEquals(updated.status, "approved");
      assertEquals(updated.decidedBy, "alice");
      assertEquals(updated.comment, "looks good");

      const run = await backend.getRun(runId);
      assertExists(run);
      // No executor was provided, so the run stays in "running" (resume short-circuited).
      assertEquals(run.status, "running");
      // The decision node state is recorded as completed.
      const nodeState = run.nodeStates["decision-node"];
      assertExists(nodeState);
      assertEquals(nodeState.status, "completed");
      const output = nodeState.output as { approved: boolean; approver: string; comment: string };
      assertEquals(output.approved, true);
      assertEquals(output.approver, "alice");
      assertEquals(output.comment, "looks good");
      // Decision context recorded on the run context.
      const decisionContext = run.context["decision-node"] as { approved: boolean };
      assertEquals(decisionContext.approved, true);
    });

    it("does not overwrite cancellation while rejecting an approval", async () => {
      backend = new CancelOnApprovalDecisionBackend();
      manager = new ApprovalManager({ backend, expirationCheckInterval: 0 });
      const runId = "run-rejection-cancelled";
      await backend.createRun(createTestRun(runId, { status: "waiting" }));
      await backend.savePendingApproval(runId, {
        id: "apr-rejection-cancelled",
        nodeId: "review",
        message: "reject me",
        payload: {},
        requestedAt: new Date(),
        status: "pending",
      });

      await manager.reject(runId, "apr-rejection-cancelled", "reviewer", "no");

      const run = await backend.getRun(runId);
      assertExists(run);
      assertEquals(run.status, "cancelled");
      assertEquals(run.error, undefined);
    });
  });
});
