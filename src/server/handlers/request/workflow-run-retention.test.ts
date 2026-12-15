import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { MemoryBackend } from "#veryfront/workflow";
import type { WorkflowRun, WorkflowStatus } from "#veryfront/workflow/types.ts";
import { reapExpiredWorkflowRuns, WORKFLOW_RUN_RETENTION_MS } from "./workflow-run-retention.ts";

const NOW = Date.UTC(2026, 11, 15);
const DAY = 24 * 60 * 60 * 1000;

function run(id: string, status: WorkflowStatus, completedAt?: Date): WorkflowRun {
  return {
    id,
    workflowId: "retention-workflow",
    status,
    input: {},
    nodeStates: {},
    currentNodes: [],
    context: { input: {} },
    checkpoints: [],
    pendingApprovals: [],
    createdAt: new Date(NOW - 30 * DAY),
    completedAt,
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  };
}

describe("reapExpiredWorkflowRuns", () => {
  it("deletes finished runs past the retention window and keeps the rest", async () => {
    const backend = new MemoryBackend();
    await backend.createRun(run("old-completed", "completed", new Date(NOW - 20 * DAY)));
    await backend.createRun(run("old-failed", "failed", new Date(NOW - 8 * DAY)));
    await backend.createRun(run("recent", "completed", new Date(NOW - 1 * DAY)));
    await backend.createRun(run("running", "running"));

    assertEquals(await reapExpiredWorkflowRuns(backend, NOW), 2);

    assertEquals(await backend.getRun("old-completed"), null);
    assertEquals(await backend.getRun("old-failed"), null);
    assertEquals((await backend.getRun("recent"))?.status, "completed");
    assertEquals((await backend.getRun("running"))?.status, "running");
  });

  it("keeps a run finished exactly at the window edge", async () => {
    const backend = new MemoryBackend();
    await backend.createRun(run("edge", "completed", new Date(NOW - WORKFLOW_RUN_RETENTION_MS)));

    assertEquals(await reapExpiredWorkflowRuns(backend, NOW), 0);
    assertEquals((await backend.getRun("edge"))?.status, "completed");
  });

  it("drains more than one batch", async () => {
    const backend = new MemoryBackend();
    for (let index = 0; index < 150; index++) {
      await backend.createRun(run(`old-${index}`, "completed", new Date(NOW - 10 * DAY)));
    }

    assertEquals(await reapExpiredWorkflowRuns(backend, NOW), 150);
  });

  it("never fails the caller when cleanup fails", async () => {
    const backend = new MemoryBackend();
    backend.listTerminalRunRetentionCandidates = () => Promise.reject(new Error("OOM"));

    assertEquals(await reapExpiredWorkflowRuns(backend, NOW), 0);
  });
});
