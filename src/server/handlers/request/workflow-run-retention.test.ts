import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { MemoryBackend } from "#veryfront/workflow";
import type { WorkflowRun, WorkflowStatus } from "#veryfront/workflow/types.ts";
import {
  reapExpiredWorkflowRuns,
  sweepExpiredWorkflowRuns,
  sweepExpiredWorkflowRunsWhenDue,
  WORKFLOW_RETENTION_SWEEP_INTERVAL_MS,
  WORKFLOW_RUN_RETENTION_MS,
  type WorkflowRetentionStores,
  workflowRetentionSweepKey,
} from "./workflow-run-retention.ts";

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

  it("keeps calling the same backend until index repair finishes", async () => {
    const backend = new MemoryBackend();
    await backend.createRun(run("old", "completed", new Date(NOW - 10 * DAY)));
    const list = backend.listTerminalRunRetentionCandidates.bind(backend);
    let repairPages = 8;
    backend.listTerminalRunRetentionCandidates = (before, limit) =>
      repairPages-- > 0 ? Promise.resolve({ candidates: [], hasMore: true }) : list(before, limit);

    assertEquals(await reapExpiredWorkflowRuns(backend, NOW), 1);
    assertEquals(await backend.getRun("old"), null);
  });
});

describe("sweepExpiredWorkflowRuns", () => {
  it("reaps every listed store and closes each one", async () => {
    const stores = new Map([["a:", new MemoryBackend()], ["b:", new MemoryBackend()]]);
    await stores.get("a:")!.createRun(run("a-old", "failed", new Date(NOW - 9 * DAY)));
    await stores.get("b:")!.createRun(run("b-old", "completed", new Date(NOW - 9 * DAY)));
    await stores.get("b:")!.createRun(run("b-new", "completed", new Date(NOW - DAY)));
    const closed: string[] = [];

    const result = await sweepExpiredWorkflowRuns({
      listPrefixes: () => Promise.resolve([...stores.keys()]),
      open: (prefix) => {
        const backend = stores.get(prefix)!;
        backend.destroy = () => {
          closed.push(prefix);
          return Promise.resolve();
        };
        return backend;
      },
    }, NOW);

    assertEquals(result, { stores: 2, deleted: 2 });
    assertEquals(closed, ["a:", "b:"]);
    assertEquals((await stores.get("b:")!.getRun("b-new"))?.status, "completed");
  });

  it("skips a failing store and never throws", async () => {
    const broken = new MemoryBackend();
    broken.listTerminalRunRetentionCandidates = () => Promise.reject(new Error("OOM"));
    const healthy = new MemoryBackend();
    await healthy.createRun(run("old", "completed", new Date(NOW - 9 * DAY)));

    const result = await sweepExpiredWorkflowRuns({
      listPrefixes: () => Promise.resolve(["broken:", "healthy:"]),
      open: (prefix) => prefix === "broken:" ? broken : healthy,
    }, NOW);

    assertEquals(result, { stores: 2, deleted: 1 });
  });

  it("returns nothing when stores cannot be listed", async () => {
    const result = await sweepExpiredWorkflowRuns({
      listPrefixes: () => Promise.reject(new Error("down")),
      open: () => new MemoryBackend(),
    }, NOW);

    assertEquals(result, { stores: 0, deleted: 0 });
  });
});

describe("sweepExpiredWorkflowRunsWhenDue", () => {
  function countingStores(): WorkflowRetentionStores & { sweeps: number } {
    const stores = {
      sweeps: 0,
      listPrefixes: () => {
        stores.sweeps++;
        return Promise.resolve([]);
      },
      open: () => new MemoryBackend(),
    };
    return stores;
  }

  it("sweeps a scope at most once per interval and keeps no timer", async () => {
    const scope = `vf:workflow:project:${crypto.randomUUID()}:`;
    const stores = countingStores();

    assertEquals(await sweepExpiredWorkflowRunsWhenDue(scope, stores, NOW), {
      stores: 0,
      deleted: 0,
    });
    assertEquals(sweepExpiredWorkflowRunsWhenDue(scope, stores, NOW + 1), null);
    assertEquals(
      sweepExpiredWorkflowRunsWhenDue(
        scope,
        stores,
        NOW + WORKFLOW_RETENTION_SWEEP_INTERVAL_MS - 1,
      ),
      null,
    );
    await sweepExpiredWorkflowRunsWhenDue(
      scope,
      stores,
      NOW + WORKFLOW_RETENTION_SWEEP_INTERVAL_MS,
    );

    assertEquals(stores.sweeps, 2);
  });

  it("sweeps each scope on its own schedule", async () => {
    const first = countingStores();
    const second = countingStores();

    await sweepExpiredWorkflowRunsWhenDue(`a:${crypto.randomUUID()}:`, first, NOW);
    await sweepExpiredWorkflowRunsWhenDue(`b:${crypto.randomUUID()}:`, second, NOW);

    assertEquals([first.sweeps, second.sweeps], [1, 1]);
  });

  it("does not start a second sweep while one is still running", async () => {
    const scope = `vf:workflow:project:${crypto.randomUUID()}:`;
    let finish!: (prefixes: string[]) => void;
    const slow: WorkflowRetentionStores = {
      listPrefixes: () => new Promise((resolve) => finish = resolve),
      open: () => new MemoryBackend(),
    };

    const running = sweepExpiredWorkflowRunsWhenDue(scope, slow, NOW);
    const later = NOW + 2 * WORKFLOW_RETENTION_SWEEP_INTERVAL_MS;
    assertEquals(sweepExpiredWorkflowRunsWhenDue(scope, countingStores(), later), null);
    finish([]);
    await running;

    const stores = countingStores();
    await sweepExpiredWorkflowRunsWhenDue(scope, stores, later);
    assertEquals(stores.sweeps, 1);
  });
});

describe("workflowRetentionSweepKey", () => {
  const scope = "vf:workflow:project:p1:";
  const redisUrl = (credentials: string, host: string, db = 0) =>
    `rediss://${credentials}@${host}:6379/${db}`;

  it("keeps stores with the same prefix on different Redis servers apart", () => {
    const first = workflowRetentionSweepKey(redisUrl("u", "one.example"), scope);
    const second = workflowRetentionSweepKey(redisUrl("u", "two.example"), scope);
    const otherDb = workflowRetentionSweepKey(redisUrl("u", "one.example", 1), scope);

    assertEquals(new Set([first, second, otherDb]).size, 3);
  });

  it("leaves credentials out of the key", () => {
    const password = crypto.randomUUID();
    const key = workflowRetentionSweepKey(redisUrl(`name:${password}`, "one.example"), scope);

    assertEquals(key.includes(password), false);
    assertEquals(key.includes("name"), false);
    assertEquals(
      key,
      workflowRetentionSweepKey(redisUrl(`other:${crypto.randomUUID()}`, "one.example"), scope),
    );
  });
});
