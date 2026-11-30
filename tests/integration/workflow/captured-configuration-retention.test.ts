import { createWorkflowClient } from "#veryfront/workflow/api/workflow-client.ts";
import { workflow } from "#veryfront/workflow/dsl/workflow.ts";
import { step } from "#veryfront/workflow/dsl/step.ts";
import { waitForEvent } from "#veryfront/workflow/dsl/wait.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RedisBackend } from "#veryfront/workflow/backends/redis/index.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createRedisRuntimeProvider } from "../../../extensions/ext-redis/src/redis-runtime-provider.ts";
import { NodeRedisAdapter } from "#veryfront/platform/adapters/redis/node.ts";
import { projectWorkflowRedisConfig } from "#veryfront/server/handlers/request/project-run-execute.handler.ts";

describe("captured workflow durable backend retention", () => {
  it({
    name:
      "replacement workflow engine resumes a captured event wait without rerunning the completed step",
    ignore: !Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL"),
  }, async () => {
    const projectId = crypto.randomUUID(),
      environmentId = crypto.randomUUID(),
      releaseId = crypto.randomUUID(),
      canonicalRunId = crypto.randomUUID();
    const reference = {
      version: 1 as const,
      projectId,
      environmentId,
      releaseId,
      deploymentId: crypto.randomUUID(),
      configurationId: `configuration-${"a".repeat(64)}`,
    };
    const config = projectWorkflowRedisConfig(projectId, {
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: environmentId,
      canonicalRunId,
      runtimeConfiguration: reference,
    });
    const open = async () => {
      const module = await createRedisRuntimeProvider().loadModule();
      const client = module.createClient({ url: Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL") });
      await client.connect();
      return new RedisBackend({ ...config, client: new NodeRedisAdapter(client) });
    };
    let completedStepCalls = 0;
    const definition = workflow({
      id: "captured-engine-proof",
      steps: [
        step("record", {
          tool: {
            id: "record-capture",
            type: "function",
            description: "Record one synthetic completed step",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute() {
              completedStepCalls++;
              return Promise.resolve({ capture: "A" });
            },
          },
          checkpoint: true,
          input: {},
        }),
        waitForEvent("receive", { eventName: "ready" }),
      ],
      output: (context) => ({ recorded: context.record, event: context.receive }),
    });
    const firstBackend = await open(), first = createWorkflowClient({ backend: firstBackend });
    let secondBackend: RedisBackend | undefined,
      second: ReturnType<typeof createWorkflowClient> | undefined,
      runId: string | undefined;
    try {
      first.register(definition);
      const handle = await first.start(definition.id, {});
      runId = handle.runId;
      await handle.settled();
      assertEquals((await firstBackend.getRun(runId))?.status, "waiting");
      assertEquals(completedStepCalls, 1);
      await first.destroy();
      secondBackend = await open();
      second = createWorkflowClient({ backend: secondBackend });
      second.register(definition);
      assertEquals(await second.publishEvent(runId, "ready", { released: "A" }), "delivered");
      const completed = await secondBackend.getRun(runId);
      assertExists(completed);
      assertEquals(completed.status, "completed");
      assertEquals(completed.context.record, { capture: "A" });
      assertEquals(completedStepCalls, 1);
      assertEquals(await secondBackend.getPendingEventWaits(runId), []);
    } finally {
      if (runId) {
        const cleanup = secondBackend ?? await open();
        try {
          await cleanup.deleteRun(runId);
        } finally {
          if (!secondBackend) await cleanup.destroy();
        }
      }
      await first.destroy();
      await second?.destroy();
    }
  });

  it({
    name:
      "fresh backend recovers the original capture and wait without aliasing a new configuration",
    ignore: !Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL"),
  }, async () => {
    const url = Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL")!;
    const id = () => crypto.randomUUID();
    const projectId = id(), environmentId = id(), releaseId = id(), canonicalRunId = id();
    const reference = {
      version: 1 as const,
      projectId,
      environmentId,
      releaseId,
      deploymentId: id(),
      configurationId: `configuration-${"a".repeat(64)}`,
    };
    const target = {
      runtimeTargetKind: "environment" as const,
      runtimeTargetEnvironmentId: environmentId,
      canonicalRunId,
      runtimeConfiguration: reference,
    };
    const scopes = [target, {
      ...target,
      runtimeConfiguration: {
        ...reference,
        deploymentId: id(),
        configurationId: `configuration-${"b".repeat(64)}`,
      },
    }];
    const open = async (scope = target) => {
      const module = await createRedisRuntimeProvider().loadModule();
      const client = module.createClient({ url });
      await client.connect();
      return new RedisBackend({
        ...projectWorkflowRedisConfig(projectId, scope),
        client: new NodeRedisAdapter(client),
      });
    };
    const runId = id(), workerId = "captured-worker";
    const a = await open(), foreign = await open(scopes[1]);
    let resumed: RedisBackend | undefined;
    try {
      await a.createRun({
        id: runId,
        workflowId: "captured-proof",
        status: "running",
        workerId,
        input: {},
        nodeStates: {},
        currentNodes: [],
        context: { input: {}, retainedValue: "A" },
        checkpoints: [],
        pendingApprovals: [],
        createdAt: new Date(),
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
      });
      await a.savePendingEventWait(runId, {
        id: "wait-ready",
        runId,
        nodeId: "ready",
        eventName: "ready",
        waitKind: "event",
        requestedAt: new Date(),
        status: "pending",
      });
      const before = await a.getRun(runId);
      assertExists(before);
      const wait = await a.getPendingEventWaits(runId);
      assertEquals(wait.length, 1);
      await a.destroy();
      resumed = await open();
      assertEquals(await resumed.getRun(runId), before);
      assertEquals(await resumed.getPendingEventWaits(runId), wait);
      assertEquals(await foreign.getRun(runId), null);
      assertEquals(await foreign.getPendingEventWaits(runId), []);
      await resumed.appendRunEvent(runId, {
        id: "event-ready",
        eventName: "ready",
        payload: { selected: "A" },
        publishedAt: new Date(),
      });
      const claimed = await resumed.claimRunEventForWait(runId, "wait-ready", "ready");
      assertExists(claimed);
      assertEquals(claimed.payload, { selected: "A" });
      assertEquals(await foreign.getRun(runId), null);
    } finally {
      const cleanup = resumed ?? await open();
      try {
        await cleanup.deleteRun(runId);
      } finally {
        await cleanup.destroy();
        await a.destroy();
        await foreign.destroy();
      }
    }
  });
});
