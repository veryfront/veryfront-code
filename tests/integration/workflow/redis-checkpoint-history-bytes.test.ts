import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RedisBackend } from "#veryfront/workflow/backends/redis/index.ts";
import { CheckpointManager } from "#veryfront/workflow/executor/checkpoint-manager.ts";
import { MAX_WORKFLOW_CHECKPOINT_HISTORY_BYTES } from "#veryfront/workflow/limits.ts";
import type { Checkpoint, WorkflowNode } from "#veryfront/workflow/types.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createRedisRuntimeProvider } from "../../../extensions/ext-redis/src/redis-runtime-provider.ts";
import { NodeRedisAdapter } from "#veryfront/platform/adapters/redis/node.ts";

const redisUrl = Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL");
const RAW_COMMAND_SCRIPT = "return redis.call(unpack(ARGV))";
const WORKER_ID = "worker-current";

interface Store {
  backend: RedisBackend;
  /** Serialized checkpoint list entries, oldest first. */
  rawCheckpoints(runId: string): Promise<string[]>;
}

async function withStore(fn: (store: Store) => Promise<void>): Promise<void> {
  const prefix = `checkpoint-bytes-test:${crypto.randomUUID()}:`;
  const module = await createRedisRuntimeProvider().loadModule();
  const client = module.createClient({ url: redisUrl });
  await client.connect();
  const adapter = new NodeRedisAdapter(client);
  const raw = (args: string[]) => adapter.eval(RAW_COMMAND_SCRIPT, [], args);
  const backend = new RedisBackend({
    client: adapter,
    prefix,
    streamKey: `${prefix}stream`,
    groupName: `${prefix}workers`,
    consumerName: "checkpoint-bytes",
  });
  await backend.initialize();
  try {
    await fn({
      backend,
      async rawCheckpoints(runId) {
        const keys = await raw(["KEYS", `${prefix}*checkpoints:${runId}`]) as string[];
        assertEquals(keys.length, 1);
        return await raw(["LRANGE", keys[0]!, "0", "-1"]) as string[];
      },
    });
  } finally {
    const keys = await raw(["KEYS", `${prefix}*`]) as string[];
    if (keys.length > 0) await raw(["DEL", ...keys]);
    await backend.destroy().catch(() => undefined);
    await (client as unknown as { close(): Promise<unknown> }).close().catch(() => undefined);
  }
}

async function createRunningRun(backend: RedisBackend, runId: string): Promise<void> {
  await backend.createRun({
    id: runId,
    workflowId: "checkpoint-bytes",
    status: "running",
    workerId: WORKER_ID,
    input: {},
    nodeStates: {},
    currentNodes: [],
    context: { input: {} },
    checkpoints: [],
    pendingApprovals: [],
    createdAt: new Date(),
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  });
}

/** A checkpoint whose serialized form carries about `payloadBytes` bytes of context. */
function largeCheckpoint(index: number, payloadBytes: number): Checkpoint {
  return {
    id: `cp-${index}`,
    nodeId: `step-${index}`,
    timestamp: new Date(1_000 + index),
    context: { input: {}, [`step-${index}`]: { transcript: "x".repeat(payloadBytes) } },
    nodeStates: {
      [`step-${index}`]: {
        nodeId: `step-${index}`,
        status: "completed",
        attempt: 1,
        output: { transcript: "x".repeat(16) },
      },
    },
  };
}

function totalBytes(entries: string[]): number {
  return entries.reduce((sum, entry) => sum + new TextEncoder().encode(entry).byteLength, 0);
}

/** Assert the list is a contiguous run of the newest appends, ending at `lastIndex`. */
function assertNewestTail(entries: string[], lastIndex: number): void {
  const ids = entries.map((entry) => (JSON.parse(entry) as { id: string }).id);
  const expected = ids.map((_, position) => `cp-${lastIndex - (ids.length - 1) + position}`);
  assertEquals(ids, expected);
}

const PAYLOAD_BYTES = Math.ceil(MAX_WORKFLOW_CHECKPOINT_HISTORY_BYTES / 8);
const APPENDS = 40;

describe("Redis checkpoint history byte bound", () => {
  it({
    name: "keeps a long run's checkpoint list under the byte cap with the newest entries",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ backend, rawCheckpoints }) => {
      const runId = crypto.randomUUID();
      await createRunningRun(backend, runId);
      for (let index = 0; index < APPENDS; index++) {
        await backend.saveCheckpoint(runId, largeCheckpoint(index, PAYLOAD_BYTES));
      }

      const entries = await rawCheckpoints(runId);
      assertEquals(totalBytes(entries) <= MAX_WORKFLOW_CHECKPOINT_HISTORY_BYTES, true);
      assertEquals(entries.length > 1, true);
      assertNewestTail(entries, APPENDS - 1);
    });
  });

  it({
    name: "bounds owner-fenced checkpoint appends by the same byte cap",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ backend, rawCheckpoints }) => {
      const runId = crypto.randomUUID();
      await createRunningRun(backend, runId);
      for (let index = 0; index < APPENDS; index++) {
        assertEquals(
          await backend.saveCheckpointIfStatusAndWorker(
            runId,
            runId,
            ["running"],
            WORKER_ID,
            largeCheckpoint(index, PAYLOAD_BYTES),
          ),
          true,
        );
      }

      const entries = await rawCheckpoints(runId);
      assertEquals(totalBytes(entries) <= MAX_WORKFLOW_CHECKPOINT_HISTORY_BYTES, true);
      assertNewestTail(entries, APPENDS - 1);
    });
  });

  it({
    name: "keeps the newest checkpoint when it alone exceeds the cap, so resume still works",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ backend, rawCheckpoints }) => {
      const runId = crypto.randomUUID();
      await createRunningRun(backend, runId);
      await backend.saveCheckpoint(runId, largeCheckpoint(0, PAYLOAD_BYTES));
      await backend.saveCheckpoint(
        runId,
        largeCheckpoint(1, MAX_WORKFLOW_CHECKPOINT_HISTORY_BYTES + 1),
      );

      const entries = await rawCheckpoints(runId);
      assertNewestTail(entries, 1);
      assertEquals(entries.length, 1);

      const nodes: WorkflowNode[] = [
        { id: "step-1", config: { type: "step" } },
        { id: "step-2", config: { type: "step" }, dependsOn: ["step-1"] },
      ] as WorkflowNode[];
      const resume = await new CheckpointManager({ backend }).prepareResume(runId, nodes);
      assertExists(resume);
      assertEquals(resume.checkpoint.id, "cp-1");
      assertEquals(resume.startFromNode, "step-2");
    });
  });

  it({
    name: "resumes from the newest checkpoint after the oldest entries were dropped",
    ignore: !redisUrl,
  }, async () => {
    await withStore(async ({ backend, rawCheckpoints }) => {
      const runId = crypto.randomUUID();
      await createRunningRun(backend, runId);
      for (let index = 0; index < APPENDS; index++) {
        await backend.saveCheckpoint(runId, largeCheckpoint(index, PAYLOAD_BYTES));
      }
      const entries = await rawCheckpoints(runId);
      assertEquals(entries.length < APPENDS, true);

      const last = APPENDS - 1;
      const nodes = [
        { id: `step-${last}`, config: { type: "step" } },
        { id: "finish", config: { type: "step" }, dependsOn: [`step-${last}`] },
      ] as WorkflowNode[];
      const resume = await new CheckpointManager({ backend }).prepareResume(runId, nodes);
      assertExists(resume);
      assertEquals(resume.checkpoint.id, `cp-${last}`);
      assertEquals(resume.startFromNode, "finish");
      assertEquals(
        (resume.context[`step-${last}`] as { transcript: string }).transcript.length,
        PAYLOAD_BYTES,
      );
    });
  });
});
