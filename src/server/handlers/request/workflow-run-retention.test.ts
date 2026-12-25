import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { MemoryBackend } from "#veryfront/workflow";
import type { WorkflowRun, WorkflowStatus } from "#veryfront/workflow/types.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { RedisRuntimeProviderName } from "#veryfront/extensions/distributed";
import { createRedisRuntimeProvider } from "../../../../extensions/ext-redis/src/redis-runtime-provider.ts";
import {
  hostedWorkflowRetentionRedisUrl,
  PROJECT_WORKFLOW_STORE_PREFIX,
  reapExpiredWorkflowRuns,
  startWorkflowRetentionTimer,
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

async function retentionLogs(sweep: () => Promise<unknown>) {
  const entries: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.message.startsWith("[workflow-run-retention]")) entries.push(entry);
  });
  try {
    await sweep();
    return entries.map(({ message, context }) => ({ message, context }));
  } finally {
    unsubscribe();
  }
}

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

  it("distinguishes connection failures from Redis refusals without exposing error data", async () => {
    const unreadable = Object.defineProperty(new Error(), "code", {
      get() {
        throw new Error("private property");
      },
    });
    const tlsError = (code: string) => Object.assign(new Error("private host"), { code });
    const failures = [
      [new Error("Connection timeout"), "Error", "ETIMEDOUT"],
      [
        Object.assign(new Error("private destination"), { code: "ECONNREFUSED" }),
        "Error",
        "ECONNREFUSED",
      ],
      [new Error("NOPERM cannot scan private-key"), "Error", "NOPERM"],
      [
        Object.assign(new Error("private message"), { name: "private name", code: "PRIVATE" }),
        "Error",
        "unknown",
      ],
      [unreadable, "Error", "unknown"],
      [tlsError("DEPTH_ZERO_SELF_SIGNED_CERT"), "Error", "DEPTH_ZERO_SELF_SIGNED_CERT"],
      [tlsError("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), "Error", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"],
      [new Error("MOVED 1 private:6379"), "Error", "MOVED"],
      [new Error("CROSSSLOT private keys"), "Error", "CROSSSLOT"],
      [new Error("CLUSTERDOWN private"), "Error", "CLUSTERDOWN"],
      [new TypeError("private"), "TypeError", "unknown"],
    ] as const;
    for (const [error, errorName, errorCode] of failures) {
      const logs = await retentionLogs(() =>
        sweepExpiredWorkflowRuns({
          listPrefixes: () => Promise.reject(error),
          open: () => new MemoryBackend(),
        }, NOW)
      );
      assertEquals(logs, [{
        message: "[workflow-run-retention] Sweep step failed",
        context: { step: "list stores", errorName, errorCode },
      }]);
    }
  });

  it("reports zero deletions only when no step failed", async () => {
    const backend = new MemoryBackend();
    const stores = {
      listPrefixes: () => Promise.resolve(["private-prefix:"]),
      open: () => backend,
    };
    assertEquals(await retentionLogs(() => sweepExpiredWorkflowRuns(stores, NOW)), [{
      message: "[workflow-run-retention] Sweep returned without step errors",
      context: { stores: 1, deleted: 0 },
    }]);

    backend.listTerminalRunRetentionCandidates = () => Promise.reject(new Error("OOM private-key"));
    assertEquals(await retentionLogs(() => sweepExpiredWorkflowRuns(stores, NOW)), [{
      message: "[workflow-run-retention] Sweep step failed",
      context: { step: "reap store", errorName: "Error", errorCode: "OOM" },
    }]);
  });

  it("does not claim completion when repair still has work at the call limit", async () => {
    const backend = new MemoryBackend();
    backend.listTerminalRunRetentionCandidates = () =>
      Promise.resolve({ candidates: [], hasMore: true });
    const logs = await retentionLogs(() =>
      sweepExpiredWorkflowRuns({
        listPrefixes: () => Promise.resolve(["private-prefix:"]),
        open: () => backend,
      }, NOW)
    );
    assertEquals(logs, [{
      message: "[workflow-run-retention] Sweep returned without step errors",
      context: { stores: 1, deleted: 0 },
    }]);
  });

  it("returns nothing when stores cannot be listed", async () => {
    const result = await sweepExpiredWorkflowRuns({
      listPrefixes: () => Promise.reject(new Error("down")),
      open: () => new MemoryBackend(),
    }, NOW);

    assertEquals(result, { stores: 0, deleted: 0 });
  });
});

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

describe("sweepExpiredWorkflowRunsWhenDue", () => {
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

describe("startWorkflowRetentionTimer", () => {
  function manualTimer() {
    const timer = {
      tick: undefined as (() => void) | undefined,
      cancelled: false,
      schedule: (tick: () => void) => {
        timer.tick = tick;
        return () => {
          timer.cancelled = true;
        };
      },
    };
    return timer;
  }

  const hostRedis = () => `redis://${crypto.randomUUID()}.example:6379/0`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("sweeps at start and again once the interval has passed, with no workflow run", async () => {
    const stores = countingStores();
    const timer = manualTimer();
    let now = NOW;

    const retention = startWorkflowRetentionTimer(hostRedis(), {
      stores,
      now: () => now,
      schedule: timer.schedule,
    });
    await settle();
    assertEquals(stores.sweeps, 1);

    now += WORKFLOW_RETENTION_SWEEP_INTERVAL_MS - 1;
    timer.tick!();
    await settle();
    assertEquals(stores.sweeps, 1);

    now += 1;
    timer.tick!();
    await settle();
    assertEquals(stores.sweeps, 2);

    retention.stop();
  });

  it("shares the hourly schedule with sweeps started by workflow runs", async () => {
    const url = hostRedis();
    const stores = countingStores();
    await sweepExpiredWorkflowRunsWhenDue(
      workflowRetentionSweepKey(url, PROJECT_WORKFLOW_STORE_PREFIX),
      stores,
      NOW,
    );

    const retention = startWorkflowRetentionTimer(url, {
      stores,
      now: () => NOW + 1,
      schedule: manualTimer().schedule,
    });
    await settle();

    assertEquals(stores.sweeps, 1);
    retention.stop();
  });

  it("stops ticking without waiting for a sweep that is still running", async () => {
    const stores = {
      sweeps: 0,
      listPrefixes: () => {
        stores.sweeps++;
        return new Promise<string[]>(() => {});
      },
      open: () => new MemoryBackend(),
    };
    const timer = manualTimer();
    let now = NOW;
    const retention = startWorkflowRetentionTimer(hostRedis(), {
      stores,
      now: () => now,
      schedule: timer.schedule,
    });

    retention.stop();
    now += 2 * WORKFLOW_RETENTION_SWEEP_INTERVAL_MS;
    timer.tick!();
    await settle();

    assertEquals([timer.cancelled, stores.sweeps], [true, 1]);
  });
});

describe("hostedWorkflowRetentionRedisUrl", () => {
  const url = "redis://host.example:6379/1";
  const hostEnv = (name: string) => name === "REDIS_URL" ? ` ${url} ` : undefined;

  async function withRedisRuntime(fn: () => void | Promise<void>) {
    const provider = createRedisRuntimeProvider();
    register(RedisRuntimeProviderName, provider);
    try {
      await fn();
    } finally {
      unregister(RedisRuntimeProviderName);
      await provider.close();
    }
  }

  it("returns the host Redis for a hosted server with the Redis runtime loaded", async () => {
    await withRedisRuntime(() => assertEquals(hostedWorkflowRetentionRedisUrl(true, hostEnv), url));
  });

  it("returns nothing outside proxy mode", async () => {
    await withRedisRuntime(() =>
      assertEquals(hostedWorkflowRetentionRedisUrl(false, hostEnv), undefined)
    );
  });

  it("returns nothing when the host Redis URL is missing or blank", async () => {
    await withRedisRuntime(() => {
      assertEquals(hostedWorkflowRetentionRedisUrl(true, () => undefined), undefined);
      assertEquals(hostedWorkflowRetentionRedisUrl(true, () => "   "), undefined);
    });
  });

  it("returns nothing when the Redis runtime is not loaded", () => {
    assertEquals(hostedWorkflowRetentionRedisUrl(true, hostEnv), undefined);
  });
});
