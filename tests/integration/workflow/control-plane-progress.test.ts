import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { delay, withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { step, waitForApproval, workflow } from "#veryfront/workflow";
import { dependsOn } from "#veryfront/workflow/dsl/workflow.ts";
import {
  createRuntimeWorkflowClient,
  ProjectRunExecuteHandler,
  type ProjectRunExecuteHandlerDeps,
} from "#veryfront/server/handlers/request/project-run-execute.handler.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";

const RUN_ID = "27714e62-7b05-466e-809e-0d8f1cdf1e62";
const API = "https://api.example.test";

/** The two operations of the control plane, for one run. */
class FakeApi {
  version = 0;
  entries = new Map<string, { kind: string; key: string; value: string }>();
  credentials = new Set<string>();
  refuse = false;
  /** A person asked for a pause. */
  pauseRequested = false;

  answer = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === `/runs/${RUN_ID}/pause-ack`) {
      return Promise.resolve(Response.json({ stop: this.pauseRequested }));
    }
    if (!pathname.startsWith(`/runs/${RUN_ID}/workflow-progress`)) {
      return Promise.resolve(Response.json({}));
    }
    this.credentials.add(`${request.headers.get("authorization")}`);
    if (this.refuse) return Promise.resolve(Response.json({}, { status: 403 }));
    if (request.method === "GET") {
      return Promise.resolve(Response.json({
        format: this.version === 0 ? null : 1,
        version: this.version,
        entries: [...this.entries.values()],
        next_cursor: null,
      }));
    }
    return request.json().then((body) => {
      if (body.base_version !== this.version) {
        return Response.json({ code: "workflow_progress_version_conflict" }, { status: 409 });
      }
      for (const { kind, key } of body.delete) this.entries.delete(`${kind} ${key}`);
      for (const entry of body.put) this.entries.set(`${entry.kind} ${entry.key}`, entry);
      return Response.json({ version: ++this.version });
    });
  };
}

function toolStep(id: string, calls: string[], work?: () => Promise<void>) {
  return step(id, {
    tool: {
      id: `${id}-tool`,
      type: "function",
      description: `Synthetic ${id}`,
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute: async () => {
        calls.push(id);
        await work?.();
        return { id };
      },
    },
  });
}

function release(calls: string[], finishing?: () => Promise<void>) {
  return workflow({
    id: "publish",
    steps: [
      toolStep("prepare", calls),
      dependsOn(waitForApproval("review", { message: "Synthetic review" }), "prepare"),
      dependsOn(toolStep("finish", calls, finishing), "review"),
    ],
    output: (context) => context.finish,
  }).definition;
}

async function dispatch(
  api: FakeApi,
  definition: ReturnType<typeof release>,
  extra: Record<string, unknown> = {},
  eventToken: string | null = "synthetic-event-token",
  deps: Partial<ProjectRunExecuteHandlerDeps> = {},
  stopToken: string | null = "synthetic-stop-token",
) {
  const handler = new ProjectRunExecuteHandler({
    findWorkflowById: () =>
      Promise.resolve({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    createWorkflowClient: createRuntimeWorkflowClient,
    now: () => Date.now(),
    sleep: (ms: number) => delay(Math.min(ms, 10)),
    ...deps,
  } as unknown as ProjectRunExecuteHandlerDeps);
  const path = `/api/control-plane/runs/${RUN_ID}/execute`;
  const body = JSON.stringify({
    runId: RUN_ID,
    canonicalRunId: RUN_ID,
    kind: "workflow",
    target: "workflow:publish",
    projectId: "proj-1",
    workflow_progress_store: "api",
    ...extra,
  });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    requestId: RUN_ID,
    projectId: "proj-1",
    requestMethod: "POST",
    requestPath: path,
  });
  const request = new Request(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-veryfront-control-plane-jws": jws,
      authorization: "Bearer synthetic-invocation",
      ...(stopToken ? { "x-veryfront-run-stop-token": stopToken } : {}),
      ...(eventToken ? { "x-veryfront-run-event-token": eventToken } : {}),
    },
    body,
  });
  return await withEnv(
    { VERYFRONT_API_BASE_URL: API, VERYFRONT_API_URL: API, REDIS_URL: "" },
    () =>
      withMockFetch(api.answer as typeof fetch, async () => {
        const result = await handler.handle(request, createCtx(publicKeyPem));
        assertExists(result.response);
        return { status: result.response.status, body: await result.response.json() };
      }),
  );
}

const approve = {
  resume: { type: "approval", node_id: "review", approved: true, approver: "user:synthetic" },
};

describe("a workflow run whose progress the control plane keeps", () => {
  it("pauses, and finishes on another server without Redis and without repeating a step", async () => {
    const api = new FakeApi();
    const calls: string[] = [];
    const paused = await dispatch(api, release(calls));
    assertEquals(paused.body.status, "waiting", JSON.stringify(paused.body));
    assertEquals(paused.body.waiting.pending_approvals, ["review"]);
    assertEquals(calls, ["prepare"]);
    // Everything the pause needs was saved before it was reported.
    assert([...api.entries.values()].some((entry) => entry.kind === "approval"));
    assertEquals([...api.credentials], ["Bearer synthetic-event-token"]);

    const finished = await dispatch(api, release(calls), approve);
    assertEquals(finished.body.success, true, JSON.stringify(finished.body));
    assertEquals(finished.body.result, { id: "finish" });
    assertEquals(calls, ["prepare", "finish"]);
  });

  it("stays attached to a long step after a resume instead of asking for another dispatch", async () => {
    const api = new FakeApi();
    const calls: string[] = [];
    await dispatch(api, release(calls));
    const slow = release(calls, () => delay(100));
    const finished = await dispatch(api, slow, approve, undefined, { workflowResumeTimeoutMs: 1 });
    assertEquals(finished.body.success, true, JSON.stringify(finished.body));
    assertEquals(finished.body.status, undefined);
    assertEquals(calls, ["prepare", "finish"]);
  });

  it("runs a long workflow over several dispatches, one step boundary at a time", async () => {
    const api = new FakeApi();
    const calls: string[] = [];
    const ids = ["one", "two", "three", "four"];
    const long = () =>
      workflow({
        id: "publish",
        steps: ids.map((id, index) => {
          const node = toolStep(id, calls);
          return index === 0 ? node : dependsOn(node, ids[index - 1]!);
        }),
        output: (context) => context.four,
      }).definition;
    // Every dispatch is out of time as soon as it starts, and still finishes one step.
    const deps = { workflowResumeTimeoutMs: 0 };
    let extra: Record<string, unknown> = {};
    for (const done of [1, 2, 3]) {
      const { body } = await dispatch(api, long(), extra, undefined, deps);
      assertEquals(body.status, "waiting", JSON.stringify(body));
      assertEquals(body.waiting_reason, "event");
      assert(Date.parse(body.waiting.resume_at) <= Date.now());
      assertEquals(calls, ids.slice(0, done));
      extra = { resume: { type: "deadline", wait_id: body.waiting.wait_id } };
    }
    const { body } = await dispatch(api, long(), extra, undefined, deps);
    assertEquals(body.success, true, JSON.stringify(body));
    assertEquals(body.status, undefined);
    assertEquals(body.result, { id: "four" });
    assertEquals(calls, ids);
  });

  it("saves once per step while no pause check is due", async () => {
    const saves = async (now?: () => number) => {
      const api = new FakeApi();
      const calls: string[] = [];
      const ids = Array.from({ length: 10 }, (_, index) => `step-${index}`);
      const { body } = await dispatch(
        api,
        workflow({
          id: "publish",
          steps: ids.map((id, index) => {
            const node = toolStep(id, calls);
            return index === 0 ? node : dependsOn(node, ids[index - 1]!);
          }),
          output: (context) => context["step-9"],
        }).definition,
        {},
        undefined,
        now ? { now } : {},
      );
      assertEquals(body.success, true, JSON.stringify(body));
      assertEquals(calls, ids);
      return api.version;
    };
    const start = Date.now();
    // Time stands still, so only the first boundary asks for a pause.
    const joined = await saves(() => start);
    // Every look at the clock is two seconds later, so every boundary asks.
    let clock = start;
    const separate = await saves(() => clock += 2_000);
    assertEquals(separate - joined, 8);
  });

  it("leaves a pause that a person asked for to that person", async () => {
    const api = new FakeApi();
    api.pauseRequested = true;
    const calls: string[] = [];
    const { body } = await dispatch(api, release(calls), {}, undefined, {
      workflowResumeTimeoutMs: 0,
    });
    assertEquals(body.waiting_reason, "manual_pause");
    assertEquals(calls, ["prepare"]);
  });

  it("finishes in one dispatch when it could not be continued in another", async () => {
    const calls: string[] = [];
    const definition = workflow({
      id: "publish",
      steps: [toolStep("one", calls), dependsOn(toolStep("two", calls), "one")],
      output: (context) => context.two,
    }).definition;
    const { body } = await dispatch(
      new FakeApi(),
      definition,
      {},
      undefined,
      { workflowResumeTimeoutMs: 0 },
      null,
    );
    assertEquals(body.success, true, JSON.stringify(body));
    assertEquals(body.status, undefined);
    assertEquals(calls, ["one", "two"]);
  });

  it("does not stop a workflow that is within its time", async () => {
    const calls: string[] = [];
    const paused = await dispatch(new FakeApi(), release(calls));
    // The approval, not the clock, is what it waits for.
    assertEquals(paused.body.waiting_reason, "approval");
  });

  it("ends a run that was left in the middle of a step", async () => {
    const api = new FakeApi();
    const calls: string[] = [];
    await dispatch(api, release(calls));
    const saved = api.entries.get("run ")!;
    api.entries.set("run ", {
      ...saved,
      value: JSON.stringify({ ...JSON.parse(saved.value), status: "running" }),
    });
    for (const resume of [approve, { resume: { type: "manual" } }]) {
      const ended = await dispatch(api, release(calls), resume);
      assertEquals(ended.body.success, false);
      assertStringIncludes(ended.body.error, "cannot be continued");
    }
    assertEquals(calls, ["prepare"]);
  });

  it("runs no step when it does not own the run", async () => {
    const api = new FakeApi();
    api.refuse = true;
    const calls: string[] = [];
    const refused = await dispatch(api, release(calls));
    assertEquals(refused.body.success, false);
    assertStringIncludes(refused.body.error, "no longer owns the workflow run");
    assertEquals(api.credentials.size, 1);
    assertEquals(calls, []);
  });

  it("does not start again a run that already has progress", async () => {
    const api = new FakeApi();
    const calls: string[] = [];
    await dispatch(api, release(calls));
    const again = await dispatch(api, release(calls));
    assertEquals(again.body.success, false);
    assertStringIncludes(again.body.error, "already has saved progress");
    assertEquals(calls, ["prepare"]);
  });

  it("never falls back to another store without its credential", async () => {
    const calls: string[] = [];
    const refused = await dispatch(new FakeApi(), release(calls), {}, null);
    assertEquals(refused.body.success, false);
    assertStringIncludes(refused.body.error, "event token");
    assertEquals(calls, []);
  });

  it("refuses a store it does not know", async () => {
    const refused = await dispatch(new FakeApi(), release([]), {
      workflow_progress_store: "elsewhere",
    });
    assertEquals(refused.status, 400);
  });
});

describe("runtime workflow storage selection", () => {
  it("uses ephemeral storage without a progress backend or Redis", async () => {
    await withEnv({ REDIS_URL: "" }, async () => {
      const client = await createRuntimeWorkflowClient(undefined, { projectId: "project" });
      try {
        assertEquals(client.statePersistence, "ephemeral");
        assertEquals(client.staysAttached, undefined);
      } finally {
        await client.destroy();
      }
    });
  });
});
