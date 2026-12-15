import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RedisBackend } from "#veryfront/workflow/backends/redis/index.ts";
import type { TerminalRunRetentionBatch } from "#veryfront/workflow/backends/types.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createRedisRuntimeProvider } from "../../../extensions/ext-redis/src/redis-runtime-provider.ts";
import { NodeRedisAdapter } from "#veryfront/platform/adapters/redis/node.ts";

const redisUrl = Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL");
const HOUR_MS = 60 * 60 * 1000;

interface RawClient {
  sendCommand(args: string[]): Promise<unknown>;
}

const RAW_COMMAND_SCRIPT = "return redis.call(unpack(ARGV))";

/** One isolated store shared by a worker and a separate maintenance process. */
async function withStore(
  fn: (store: {
    open(consumerName: string, onScript?: (script: string) => void): Promise<RedisBackend>;
    raw: RawClient;
    stream: string;
    group: string;
    prefix: string;
  }) => Promise<void>,
) {
  const prefix = `retention-repair-test:${crypto.randomUUID()}:`;
  const module = await createRedisRuntimeProvider().loadModule();
  const clients: Array<{ close(): Promise<unknown> }> = [];
  const backends: RedisBackend[] = [];
  const connect = async () => {
    const client = module.createClient({ url: redisUrl });
    await client.connect();
    clients.push(client as unknown as { close(): Promise<unknown> });
    return client;
  };
  const rawAdapter = new NodeRedisAdapter(await connect());
  const raw: RawClient = {
    sendCommand: (args) => rawAdapter.eval(RAW_COMMAND_SCRIPT, [], args),
  };
  try {
    await fn({
      async open(consumerName, onScript) {
        const adapter = new NodeRedisAdapter(await connect());
        if (onScript) {
          const evalScript = adapter.eval.bind(adapter);
          adapter.eval = (script, keys, args) => {
            onScript(script);
            return evalScript(script, keys, args);
          };
        }
        const backend = new RedisBackend({
          client: adapter,
          prefix,
          streamKey: `${prefix}stream`,
          groupName: `${prefix}workers`,
          consumerName,
        });
        await backend.initialize();
        backends.push(backend);
        return backend;
      },
      raw,
      stream: `${prefix}stream:schema-v1`,
      group: `${prefix}workers:schema-v1`,
      prefix,
    });
  } finally {
    const keys = await raw.sendCommand(["KEYS", `${prefix}*`]) as string[];
    if (keys.length > 0) await raw.sendCommand(["DEL", ...keys]);
    for (const backend of backends) await backend.destroy().catch(() => undefined);
    for (const client of clients) await client.close().catch(() => undefined);
  }
}

async function createFailedRun(
  backend: RedisBackend,
  runId: string,
  status: "failed" | "waiting" = "failed",
): Promise<void> {
  const createdAt = new Date(Date.now() - 2 * HOUR_MS);
  await backend.createRun({
    id: runId,
    workflowId: "retention-proof",
    status,
    input: {},
    nodeStates: {},
    currentNodes: [],
    context: { input: {} },
    checkpoints: [],
    pendingApprovals: [],
    createdAt,
    completedAt: status === "failed" ? new Date(createdAt.getTime() + 1) : undefined,
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  });
}

/** Run retention until repair finishes or the backend stops for now. */
async function drainRepair(backend: RedisBackend): Promise<TerminalRunRetentionBatch> {
  let batch = await backend.listTerminalRunRetentionCandidates(new Date(), 10);
  for (let call = 0; call < 50 && batch.hasMore && batch.candidates.length === 0; call++) {
    batch = await backend.listTerminalRunRetentionCandidates(new Date(), 10);
  }
  return batch;
}

async function pendingOwners(raw: RawClient, stream: string, group: string) {
  const entries = await raw.sendCommand(["XPENDING", stream, group, "-", "+", "10"]) as Array<
    [string, string, number, number]
  >;
  return entries.map(([id, consumer]) => ({ id, consumer }));
}

/** Make a pending delivery look abandoned for longer than any repair threshold. */
async function ageDelivery(
  raw: RawClient,
  stream: string,
  group: string,
  consumer: string,
  id: string,
): Promise<void> {
  await raw.sendCommand([
    "XCLAIM",
    stream,
    group,
    consumer,
    "0",
    id,
    "IDLE",
    String(HOUR_MS),
    "JUSTID",
  ]);
}

describe("Redis terminal-run retention repair beside live workers", () => {
  it({
    name: "does not reclaim a delivery pending on a live worker",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, stream, group }) => {
      const worker = await open("worker-live");
      const runId = crypto.randomUUID();
      await createFailedRun(worker, runId);
      await worker.enqueue({
        runId,
        workflowId: "retention-proof",
        input: {},
        createdAt: new Date(),
      });
      const delivery = await worker.dequeue();
      assertExists(delivery);

      const maintenance = await open("retention-sweeper");
      await drainRepair(maintenance);

      assertEquals(await pendingOwners(raw, stream, group), [
        { id: delivery.deliveryId!, consumer: "worker-live" },
      ]);
    });
  });

  it({
    name: "does not reclaim an old delivery while its run is locked by a worker",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, stream, group }) => {
      const worker = await open("worker-long-run");
      const runId = crypto.randomUUID();
      await createFailedRun(worker, runId);
      await worker.enqueue({
        runId,
        workflowId: "retention-proof",
        input: {},
        createdAt: new Date(),
      });
      const delivery = await worker.dequeue();
      assertExists(delivery);
      assertExists(await worker.acquireLock(runId, 30_000));
      await ageDelivery(raw, stream, group, "worker-long-run", delivery.deliveryId!);

      const maintenance = await open("retention-sweeper");
      await drainRepair(maintenance);

      assertEquals(await pendingOwners(raw, stream, group), [
        { id: delivery.deliveryId!, consumer: "worker-long-run" },
      ]);
    });
  });

  it({
    name: "does not reclaim an old delivery whose run is paused in waiting",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, stream, group }) => {
      // The executor releases the run lock while a run waits, but the consumer still holds it.
      const worker = await open("worker-waiting");
      const runId = crypto.randomUUID();
      await createFailedRun(worker, runId, "waiting");
      await worker.enqueue({
        runId,
        workflowId: "retention-proof",
        input: {},
        createdAt: new Date(),
      });
      const delivery = await worker.dequeue();
      assertExists(delivery);
      await ageDelivery(raw, stream, group, "worker-waiting", delivery.deliveryId!);

      const maintenance = await open("retention-sweeper");
      await drainRepair(maintenance);

      assertEquals(await pendingOwners(raw, stream, group), [
        { id: delivery.deliveryId!, consumer: "worker-waiting" },
      ]);
    });
  });

  it({
    name: "restarts the run-key scan when the saved cursor came from another server",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, prefix }) => {
      const sweeper = await open("retention-sweeper");
      const runId = crypto.randomUUID();
      await createFailedRun(sweeper, runId);
      await raw.sendCommand(["DEL", `${prefix}schema-v1:index:terminal-completed-at`]);
      await raw.sendCommand(["DEL", `${prefix}schema-v1:index:terminal-completed-at-members`]);
      // A cursor from the old primary: on this server it resumes at the last bucket only.
      await raw.sendCommand([
        "HSET",
        `${prefix}schema-v1:index:terminal-retention-repair`,
        "runCursor",
        String(2n ** 62n - 1n),
        "runCursorServer",
        "old-primary",
        "runDone",
        "0",
      ]);

      const batch = await drainRepair(sweeper);

      assertEquals(batch.candidates.map((candidate) => candidate.runId), [runId]);
      const info = await raw.sendCommand(["INFO", "server"]) as string;
      const serverRunId = info.match(/run_id:(\w+)/)?.[1];
      assertExists(serverRunId);
      assertEquals(
        await raw.sendCommand([
          "HGET",
          `${prefix}schema-v1:index:terminal-retention-repair`,
          "runCursorServer",
        ]),
        serverRunId,
      );
    });
  });

  it({
    name: "requeues a delivery abandoned by a dead worker",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, stream, group }) => {
      const worker = await open("worker-dead");
      const runId = crypto.randomUUID();
      await createFailedRun(worker, runId);
      await worker.enqueue({
        runId,
        workflowId: "retention-proof",
        input: {},
        createdAt: new Date(),
      });
      const abandoned = await worker.dequeue();
      assertExists(abandoned);
      await ageDelivery(raw, stream, group, "worker-dead", abandoned.deliveryId!);

      const maintenance = await open("retention-sweeper");
      await drainRepair(maintenance);

      assertEquals(await pendingOwners(raw, stream, group), []);
      const replacement = await maintenance.dequeue();
      assertExists(replacement);
      assertEquals(replacement.runId, runId);
      assertEquals(replacement.deliveryId === abandoned.deliveryId, false);
    });
  });

  it({
    name: "requeues a delivery that was too young during repair once it is abandoned",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, stream, group }) => {
      const worker = await open("worker-dies-later");
      const runId = crypto.randomUUID();
      await createFailedRun(worker, runId);
      await worker.enqueue({
        runId,
        workflowId: "retention-proof",
        input: {},
        createdAt: new Date(),
      });
      const delivery = await worker.dequeue();
      assertExists(delivery);
      const maintenance = await open("retention-sweeper");
      await drainRepair(maintenance);
      assertEquals(await pendingOwners(raw, stream, group), [
        { id: delivery.deliveryId!, consumer: "worker-dies-later" },
      ]);

      // The worker dies after repair finished; a later sweep must still free the delivery.
      await ageDelivery(raw, stream, group, "worker-dies-later", delivery.deliveryId!);
      await maintenance.listTerminalRunRetentionCandidates(new Date(), 10);

      assertEquals(await pendingOwners(raw, stream, group), []);
      const replacement = await maintenance.dequeue();
      assertExists(replacement);
      assertEquals(replacement.runId, runId);
      assertEquals(replacement.deliveryId === delivery.deliveryId, false);
    });
  });

  it({
    name: "repairs a store once across processes",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open }) => {
      const runId = crypto.randomUUID();
      const first = await open("retention-sweeper-a");
      await createFailedRun(first, runId);
      await drainRepair(first);

      const scripts: string[] = [];
      const second = await open("retention-sweeper-b", (script) => scripts.push(script));
      const batch = await second.listTerminalRunRetentionCandidates(new Date(), 10);

      assertEquals(batch.candidates.map((candidate) => candidate.runId), [runId]);
      assertEquals(
        scripts.filter((script) => script.includes("backfill-workflow-queue-message-index")),
        [],
      );
    });
  });

  it({
    name: "skips repair while another process holds the store's repair lock",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ open, raw, prefix }) => {
      const scripts: string[] = [];
      const sweeper = await open("retention-sweeper", (script) => scripts.push(script));
      await raw.sendCommand([
        "SET",
        `${prefix}schema-v1:index:terminal-retention-repair-lock`,
        "other-process",
        "PX",
        "30000",
      ]);

      const batch = await sweeper.listTerminalRunRetentionCandidates(new Date(), 10);

      assertEquals(batch, { candidates: [], hasMore: false });
      assertEquals(
        scripts.filter((script) => script.includes("backfill-workflow-queue-message-index")),
        [],
      );
    });
  });
});
