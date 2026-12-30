import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { waitFor } from "#veryfront/testing/index.ts";
import { VeryfrontError } from "#veryfront/errors";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { Tool } from "#veryfront/tool";
import { CONTROL_PLANE_OWNED_START } from "../../dsl/validation.ts";
import { createWorkflowClient } from "../../api/workflow-client.ts";
import { parallel } from "../../dsl/parallel.ts";
import { step } from "../../dsl/step.ts";
import { subWorkflow } from "../../dsl/sub-workflow.ts";
import { delay, waitForApproval, waitForEvent } from "../../dsl/wait.ts";
import { workflow } from "../../dsl/workflow.ts";
import type { Workflow, WorkflowRun } from "../../types.ts";
import { hasEventWaitSupport, hasExecutionOwnershipSupport, hasQueueSupport } from "../types.ts";
import {
  ControlPlaneWorkflowBackend,
  type SavedWorkflowProgress,
  type WorkflowProgressCommit,
  WorkflowProgressOwnershipLostError,
  type WorkflowProgressStore,
} from "./index.ts";
import { entryName } from "./run-state-entries.ts";

const RUN_ID = "27714e62-7b05-466e-809e-0d8f1cdf1e62";

/** What the control plane keeps: text only, one version per save, refused after `take`. */
class FakeControlPlane {
  version = 0;
  format: number | null = null;
  entries = new Map<string, { kind: string; key: string; value: string }>();
  commits: WorkflowProgressCommit[] = [];
  valueLimit = Infinity;
  beforeCommit: (() => Promise<void> | void) | undefined;
  #owner = 0;

  /** Give the run to a new execution. Every earlier one is refused from now on. */
  take(): WorkflowProgressStore {
    const owner = ++this.#owner;
    const check = () => {
      if (owner !== this.#owner) throw new WorkflowProgressOwnershipLostError();
    };
    return {
      load: () => {
        check();
        return Promise.resolve(
          structuredClone({
            version: this.version,
            format: this.format,
            entries: [...this.entries.values()],
          }) as SavedWorkflowProgress,
        );
      },
      commit: async (changes) => {
        await this.beforeCommit?.();
        check();
        assertEquals(changes.baseVersion, this.version);
        if (changes.put.some((entry) => entry.value.length > this.valueLimit)) {
          throw new Error("synthetic: value too large");
        }
        this.commits.push(structuredClone(changes));
        for (const entry of changes.delete) this.entries.delete(entryName(entry));
        for (const entry of changes.put) this.entries.set(entryName(entry), { ...entry });
        this.format = changes.format;
        return { version: ++this.version };
      },
    };
  }

  text(): string {
    return JSON.stringify([...this.entries.values()]);
  }
}

function tool(id: string, execute: () => unknown): Tool {
  return {
    id,
    type: "function",
    description: `Synthetic tool ${id}`,
    inputSchema: defineSchema((v) => v.object({}).passthrough())(),
    execute: () => Promise.resolve(execute()),
  };
}

async function execution(plane: FakeControlPlane, definition: Workflow, token = "token") {
  const backend = await ControlPlaneWorkflowBackend.open({
    store: plane.take(),
    runId: RUN_ID,
    token,
  });
  const client = createWorkflowClient({ backend });
  client.register(definition);
  return { backend, client };
}

async function start(plane: FakeControlPlane, definition: Workflow, input: unknown = {}) {
  const current = await execution(plane, definition);
  const handle = await current.client.start(definition.id, input as Record<string, unknown>, {
    runId: RUN_ID,
    [CONTROL_PLANE_OWNED_START]: true,
  });
  await handle.settled();
  return current;
}

async function finished(backend: ControlPlaneWorkflowBackend): Promise<WorkflowRun> {
  await waitFor(async () => {
    const status = (await backend.getRun(RUN_ID))?.status;
    return status === "completed" || status === "failed" || status === "cancelled";
  });
  const run = await backend.getRun(RUN_ID);
  assertExists(run);
  return run;
}

function record(id = RUN_ID): WorkflowRun {
  return {
    id,
    workflowId: "synthetic",
    status: "running",
    input: {},
    nodeStates: {},
    currentNodes: [],
    context: { input: {} },
    checkpoints: [],
    pendingApprovals: [],
    createdAt: new Date("2026-12-30T08:00:00.000Z"),
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  };
}

async function opened(plane: FakeControlPlane) {
  const backend = await ControlPlaneWorkflowBackend.open({
    store: plane.take(),
    runId: RUN_ID,
    token: "token",
  });
  return { backend };
}

describe("ControlPlaneWorkflowBackend", () => {
  it("supports waits and execution ownership, and has no queue", async () => {
    const { backend } = await opened(new FakeControlPlane());
    assert(hasEventWaitSupport(backend));
    assert(hasExecutionOwnershipSupport(backend));
    assertEquals(hasQueueSupport(backend), false);
  });

  it("continues after an approval on another server without repeating a step", async () => {
    const plane = new FakeControlPlane();
    const calls: string[] = [];
    const definition = workflow({
      id: "approval",
      steps: [
        step("prepare", {
          tool: tool("prepare", () => {
            calls.push("prepare");
            return { total: 7 };
          }),
        }),
        waitForApproval("review", { message: "Synthetic review", payload: { amount: 7 } }),
        step("finish", {
          tool: tool("finish", () => {
            calls.push("finish");
            return "done";
          }),
        }),
      ],
    });
    const first = await start(plane, definition);
    assertEquals((await first.backend.getRun(RUN_ID))?.status, "waiting");
    await first.client.destroy();

    const second = await execution(plane, definition);
    const [approval] = await second.backend.getPendingApprovals(RUN_ID);
    assertExists(approval);
    assert(approval.requestedAt instanceof Date);
    assertEquals(approval.payload, { amount: 7 });
    await second.client.approve(RUN_ID, approval.id, "approver");
    const run = await finished(second.backend);
    assertEquals(run.status, "completed");
    assertEquals(run.context.prepare, { total: 7 });
    assertEquals(calls, ["prepare", "finish"]);
    await second.client.destroy();
  });

  it("keeps an event that arrived before the workflow waits for it", async () => {
    const plane = new FakeControlPlane();
    const definition = workflow({
      id: "early-event",
      steps: [
        waitForApproval("review", { message: "Synthetic review" }),
        waitForEvent("paid", { eventName: "payment" }),
      ],
    });
    const first = await start(plane, definition);
    await first.client.publishEvent(RUN_ID, "payment", { id: 42 });
    await first.client.destroy();

    const second = await execution(plane, definition);
    const [approval] = await second.backend.getPendingApprovals(RUN_ID);
    await second.client.approve(RUN_ID, approval!.id, "approver");
    const run = await finished(second.backend);
    assertEquals(run.status, "completed");
    assert(JSON.stringify(run.context.paid).includes("42"));
    await second.client.destroy();
  });

  it("keeps parallel and nested results, and the deadline of a delay", async () => {
    const plane = new FakeControlPlane();
    const nested = workflow({
      id: "nested",
      steps: [step("inner", { tool: tool("inner", () => "inside") })],
    });
    const definition = workflow({
      id: "shapes",
      steps: [
        parallel("both", [
          step("left", { tool: tool("left", () => 1) }),
          step("right", { tool: tool("right", () => 2) }),
        ]),
        subWorkflow("child", { workflow: nested.definition, input: {} }),
        delay("later", "1h"),
      ],
    });
    const first = await start(plane, definition);
    const before = await first.backend.getRun(RUN_ID);
    const waits = await first.backend.getPendingEventWaits(RUN_ID);
    assertEquals(before?.status, "waiting");
    assertEquals(waits.length, 1);
    await first.client.destroy();

    const second = await execution(plane, definition);
    const after = await second.backend.getRun(RUN_ID);
    assertEquals(after?.context, before?.context);
    // JSON leaves out fields that are undefined, as every persistent backend does.
    const text = (value: unknown) => JSON.parse(JSON.stringify(value));
    assertEquals(text(after?.nodeStates), text(before?.nodeStates));
    assert(after?.nodeStates.both?.completedAt instanceof Date);
    assertEquals(text(await second.backend.getPendingEventWaits(RUN_ID)), text(waits));
    await second.client.destroy();
  });

  it("never saves the credential, and continues with the new one", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    const tenant = {
      projectSlug: "synthetic",
      projectId: "project",
      productionMode: true,
      releaseId: "release-1",
    };
    await backend.createRun({
      ...record(),
      _tenant: { ...tenant, token: "first-secret" },
      context: { input: {}, _tenant: { ...tenant, token: "first-secret" } },
    });
    assertEquals(plane.text().includes("first-secret"), false);
    const next = await ControlPlaneWorkflowBackend.open({
      store: plane.take(),
      runId: RUN_ID,
      token: "second-secret",
    });
    assertEquals((await next.getRun(RUN_ID))?._tenant, { ...tenant, token: "second-secret" });
  });

  it("saves only what changed, and nothing for a heartbeat", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    await backend.createRun(record());
    await backend.updateRun(RUN_ID, { context: { first: "x".repeat(1000) } });
    await backend.updateRun(RUN_ID, { context: { second: 2 } });
    assertEquals(plane.commits.at(-1)?.put, [{ kind: "context", key: "second", value: "2" }]);
    const saves = plane.commits.length;
    assertEquals(
      await backend.updateRunIfStatus(RUN_ID, ["running"], { heartbeatAt: new Date() }),
      true,
    );
    await backend.updateRun(RUN_ID, { heartbeatAt: new Date() });
    assertEquals(plane.commits.length, saves);
    await backend.updateRun(RUN_ID, { contextDeletes: ["first"] });
    assertEquals(plane.commits.at(-1)?.delete, [{ kind: "context", key: "first" }]);
  });

  it("shows a change only once it is saved, and keeps locks and heartbeats free of the wait", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    await backend.createRun(record());
    const lock = await backend.acquireLock(RUN_ID, 30_000);
    assertExists(lock);
    const gate = Promise.withResolvers<void>();
    plane.beforeCommit = () => gate.promise;
    const change = backend.updateRun(RUN_ID, { status: "waiting" });
    let seen: string | undefined;
    const read = backend.getRun(RUN_ID).then((run) => {
      seen = run?.status;
    });
    assertEquals(await backend.extendLock(RUN_ID, 30_000, lock), true);
    await backend.updateRun(RUN_ID, { heartbeatAt: new Date() });
    assertEquals(seen, undefined);
    gate.resolve();
    await Promise.all([change, read]);
    assertEquals(seen, "waiting");
  });

  it("stops an execution that lost the run, and lets it end cleanly", async () => {
    const plane = new FakeControlPlane();
    const old = await opened(plane);
    await old.backend.createRun(record());
    const lock = await old.backend.acquireLock(RUN_ID, 30_000);
    const current = await opened(plane);
    await assertRejects(
      () => old.backend.updateRun(RUN_ID, { context: { stale: true } }),
      VeryfrontError,
      "Lost execution ownership",
    );
    await assertRejects(() => old.backend.updateRun(RUN_ID, { context: { again: true } }));
    assertEquals(await old.backend.extendLock(RUN_ID, 30_000, lock!), false);
    assertEquals(
      await old.backend.updateRunIfStatus(RUN_ID, ["running"], { status: "cancelled" }),
      true,
    );
    assertEquals((await old.backend.getRun(RUN_ID))?.status, "cancelled");
    assertEquals((await current.backend.getRun(RUN_ID))?.status, "running");
    assertEquals(plane.text().includes("stale"), false);
  });

  for (const ending of ["completed", "failed"] as const) {
    it(`does not run the workflow's callbacks when a run that ${ending} was lost`, async () => {
      const plane = new FakeControlPlane();
      const callbacks: string[] = [];
      const definition = workflow({
        id: "lost",
        steps: [step("only", {
          tool: tool("only", () => {
            // The control plane gives the run away while the step works.
            plane.take();
            if (ending === "failed") throw new Error("synthetic");
            return 1;
          }),
          retry: { maxAttempts: 1 },
        })],
        onComplete: () => void callbacks.push("complete"),
        onError: () => void callbacks.push("error"),
      });
      const { backend, client } = await start(plane, definition);
      await finished(backend);
      assertEquals(callbacks, []);
      await client.destroy();
    });
  }

  it("answers an ending it could not save as not applied, unless the run was cancelled", async () => {
    for (
      const [status, applied] of [["completed", false], ["failed", false], [
        "cancelled",
        true,
      ]] as const
    ) {
      const plane = new FakeControlPlane();
      const { backend } = await opened(plane);
      await backend.createRun(record());
      plane.take();
      assertEquals(await backend.updateRunIfStatus(RUN_ID, ["running"], { status }), applied);
      assertEquals((await backend.getRun(RUN_ID))?.status, status);
    }
  });

  it("forgets a change that could not be saved, so the run can still fail", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    await backend.createRun(record());
    await backend.updateRun(RUN_ID, { context: { kept: 1 } });
    plane.valueLimit = 1000;
    await assertRejects(
      () => backend.updateRun(RUN_ID, { context: { huge: "x".repeat(2000) } }),
      Error,
      "too large",
    );
    await backend.updateRun(RUN_ID, { status: "failed", error: { message: "synthetic" } });
    const run = await (await opened(plane)).backend.getRun(RUN_ID);
    assertEquals(run?.status, "failed");
    assertEquals(run?.context, { input: {}, kept: 1 });
  });

  it("restores a step named like an object's prototype", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    const context = JSON.parse('{"input":{},"__proto__":{"own":true}}');
    await backend.createRun({ ...record(), context });
    const run = await (await opened(plane)).backend.getRun(RUN_ID);
    assertEquals(Object.hasOwn(run!.context, "__proto__"), true);
    assertEquals((run!.context as { own?: boolean }).own, undefined);
  });

  it("refuses a newer layout, another run, and a second start", async () => {
    const plane = new FakeControlPlane();
    const { backend } = await opened(plane);
    await assertRejects(
      () => backend.createRun(record("another-run")),
      VeryfrontError,
      "one workflow run",
    );
    await backend.createRun(record());
    await assertRejects(
      () => backend.createRun(record()),
      VeryfrontError,
      "already has saved progress",
    );
    plane.format = 99;
    await assertRejects(() => opened(plane), VeryfrontError, "format 99");
  });
});
