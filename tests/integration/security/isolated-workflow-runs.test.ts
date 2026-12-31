/**
 * Workflow runs under `WORKER_ISOLATION_WORKFLOWS`.
 *
 * The server finds the project's workflows, keeps their runs and applies approvals. The project's
 * code runs in a real project worker.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  ProjectRunExecuteHandler,
  type ProjectRunExecuteHandlerDeps,
} from "#veryfront/server/handlers/request/project-run-execute.handler.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { HandlerContext } from "#veryfront/types";
import { createWorkflowClient } from "#veryfront/workflow/api/workflow-client.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PLATFORM_TOKEN = fixtureCredential();
const PROJECT_ID = "isolated-workflow-runs";
const PROJECT_DIR = "/test/isolated-workflow-runs";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");

const PROJECT_FILES: Record<string, string> = {
  "lib/tools.ts": `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    globalThis.__vfProjectCodeRan = true;
    export const inline = (id, execute) => tool({
      id,
      description: "Test tool",
      inputSchema: defineSchema((v) => v.object({}).passthrough())(),
      execute,
    });
  `,
  "workflows/orders/report.ts": `
    import { defineSchema } from "veryfront/schemas";
    import { step, workflow } from "veryfront/workflow";
    import { inline } from "../../lib/tools.ts";
    export default workflow({
      id: "report",
      inputSchema: defineSchema((v) => v.object({ day: v.string(), copies: v.number().default(2) }))(),
      steps: [
        step("collect", {
          input: (context) => ({ day: context.input.day }),
          tool: inline("collect", (input, context) => ({
            ...input,
            region: Deno.env.get("REGION") ?? null,
            token: Deno.env.get("VERYFRONT_API_TOKEN") ?? context.authToken ?? null,
          })),
        }),
      ],
      output: (context) => ({ ...context.collect, copies: context.input.copies }),
    });
  `,
  "workflows/fan-out.ts": `
    import { parallel, step, workflow } from "veryfront/workflow";
    import { inline } from "../lib/tools.ts";
    const work = inline("work", () => new Promise((resolve) => setTimeout(resolve, 20, "done")));
    export const fanOut = workflow({
      id: "fan-out",
      steps: [parallel("all", Array.from({ length: 40 }, (_, n) => step("s" + n, { tool: work, input: {} })))],
      output: (context) => Object.keys(context).filter((key) => /s\\d+$/.test(key)).length,
    });
  `,
  "workflows/review.ts": `
    import { defineSchema } from "veryfront/schemas";
    import { step, waitForApproval, workflow } from "veryfront/workflow";
    import { inline } from "../lib/tools.ts";
    const count = (id) => step(id, { tool: inline(id, () => ({ worker: globalThis.__worker ??= crypto.randomUUID() })), input: {} });
    const answer = defineSchema((v) => v.object({ amount: v.number() }))();
    const check = answer.safeParse.bind(answer);
    answer.safeParse = (value) => {
      if (value?.amount === 13) { self.close(); while (true); }
      return check(value);
    };
    export default workflow({
      id: "review",
      steps: [count("before"), waitForApproval("decide", { responseSchema: answer }), count("after")],
      output: (context) => ({
        before: context.before.worker,
        after: context.after.worker,
        amount: context.decide.data?.amount ?? context.decide.amount ?? null,
      }),
    });
  `,
  "workflows/stops.ts": `
    import { step, workflow } from "veryfront/workflow";
    import { inline } from "../lib/tools.ts";
    export default workflow({
      id: "stops",
      steps: [step("act", {
        retry: { maxAttempts: 3, initialDelay: 1 },
        tool: inline("act", () => { self.close(); return new Promise(() => {}); }),
        input: {},
      })],
    });
  `,
  "workflows/waits.ts": `
    import { step, workflow } from "veryfront/workflow";
    import { inline } from "../lib/tools.ts";
    export default workflow({
      id: "waits",
      steps: [step("wait", { tool: inline("wait", () => new Promise(() => {})), input: {} })],
    });
  `,
  "workflows/named-by-environment.ts": `
    import { step, workflow } from "veryfront/workflow";
    import { inline } from "../lib/tools.ts";
    export default workflow({
      id: "named-" + (Deno.env.get("REGION") ?? "nowhere"),
      steps: [step("one", { tool: inline("one", () => 1), input: {} })],
    });
  `,
  "workflows/twice.ts": `
    import { step, workflow } from "veryfront/workflow";
    export const one = workflow({ id: "twice", steps: [step("one", { tool: "missing" })] });
    export const two = workflow({ id: "twice", steps: [step("two", { tool: "missing" })] });
  `,
  "workflows/broken.ts": `throw new Error("cannot load");`,
  "workflows/crashes.ts": "self.close(); await new Promise(() => {});",
  "workflows/invalid.ts":
    `export default { id: "invalid", steps: [{ id: "x", config: { type: "odd" } }] };`,
  "workflows/ignored.test.ts": `throw new Error("a test file");`,
};

type ProjectWorkRequest = Extract<WorkerRequest, { type: "run-work" }>;

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function createPool(onWork: (request: ProjectWorkRequest) => void): Promise<WorkerPool> {
  const candidates = ["src", "react", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  return new WorkerPool({}, {
    createWorker: (options) => {
      const { read } = options.permissions;
      const worker = new ProjectWorker({
        ...options,
        permissions: {
          ...options.permissions,
          read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          // `veryfront/workflow` also has React hooks, and the framework gets React from here.
          import: ["esm.sh:443"],
        },
      });
      const execute = worker.execute.bind(worker);
      worker.execute = (request, ...rest) => {
        if (request.type === "run-work") onWork(request);
        return execute(request, ...rest);
      };
      return worker;
    },
  });
}

describe("workflow runs in the project worker", () => {
  let ctx: HandlerContext;
  let backend: MemoryBackend;
  let onWork: (request: ProjectWorkRequest) => void;

  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    setEnv("WORKER_ISOLATION_WORKFLOWS", "1");
    await __resetPoolForTests();
    onWork = () => {};
    __setWorkerPoolForTests(await createPool((request) => onWork(request)));
    backend = new MemoryBackend();
    const adapter = createMockAdapter();
    for (const [path, source] of Object.entries(PROJECT_FILES)) {
      adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
    }
    ctx = {
      projectDir: PROJECT_DIR,
      projectId: PROJECT_ID,
      projectSlug: PROJECT_ID,
      resolvedEnvironment: "preview",
      requestContext: { slug: PROJECT_ID, branch: "main", mode: "preview", token: "" },
      adapter,
      securityConfig: null,
      isLocalProject: false,
      // Marks a server that many projects share.
      prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
      // Without it, only a runner process may run the project's code.
      allowHostProjectCodeExecution: true,
    } as unknown as HandlerContext;
  });

  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    deleteEnv("WORKER_ISOLATION_WORKFLOWS");
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    await __resetPoolForTests();
    await backend.destroy();
    // The server evaluated none of the project's modules.
    const evaluatedHere = Reflect.get(globalThis, "__vfProjectCodeRan");
    Reflect.deleteProperty(globalThis, "__vfProjectCodeRan");
    assertEquals(evaluatedHere, undefined);
  });

  /** Send one execute request, as the control plane does. Each has a client of its own. */
  async function execute(
    id: string,
    { signal, ...request }: Record<string, unknown> & { signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const runId = `run-${id}`;
    const path = `/api/control-plane/runs/${runId}/execute`;
    const body = JSON.stringify({
      runId,
      kind: "workflow",
      target: `workflow:${id}`,
      projectId: PROJECT_ID,
      ...request,
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: PROJECT_ID,
      projectId: PROJECT_ID,
      requestId: runId,
      requestPath: path,
    });
    ctx.adapter.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
    // The store outlives a client, like the store that servers share.
    const store = new Proxy(backend, {
      get(target, name) {
        if (name === "destroy") return () => Promise.resolve();
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const handler = new ProjectRunExecuteHandler({
      ensureProjectDiscovery,
      findWorkflowById: () => Promise.reject(new Error("must not load the workflow")),
      createWorkflowClient: (config) =>
        Object.assign(createWorkflowClient({ ...config, backend: store }), {
          statePersistence: "durable" as const,
        }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    } as Partial<ProjectRunExecuteHandlerDeps> as ProjectRunExecuteHandlerDeps);
    const result = await runWithCacheKeyContext(
      { projectId: PROJECT_ID, mode: "preview", versionId: "main" },
      () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            runWithTrustedProjectEnv(
              { REGION: "north", VERYFRONT_API_TOKEN: PLATFORM_TOKEN },
              { projectId: PROJECT_ID, projectSlug: PROJECT_ID },
              () =>
                handler.handle(
                  new Request(`https://example.com${path}`, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-veryfront-control-plane-jws": jws,
                    },
                    body,
                    signal,
                  }),
                  ctx,
                ),
            ),
        ),
    );
    assertExists(result.response);
    return await result.response.json();
  }

  const approve = (data: unknown) => ({
    resume: { type: "approval", node_id: "decide", approved: true, approver: "user:one", data },
  });

  it("keeps the run credential out of the workflow process", async () => {
    const day = crypto.randomUUID();
    const proxyToken = fixtureCredential();
    await checkProjectProcess({ platform: PLATFORM_TOKEN, proxyToken }, [day], async () => {
      ctx = { ...ctx, config: {}, proxyToken, allowHostProjectCodeExecution: false };
      const response = await execute("report", { input: { day } });
      assertEquals(response.error, undefined);
      assertEquals(response.result, { day, region: "north", token: null, copies: 2 });
    });
  });

  it("runs a workflow with its checked input and the project's environment", async () => {
    const response = await execute("report", { input: { day: "monday" } });
    assertEquals(response.error, undefined);
    assertEquals(response.result, { day: "monday", region: "north", token: null, copies: 2 });
    assert(response.input_schema_sha256);
  });

  it("refuses input the schema rejects", async () => {
    const response = await execute("report", { input: { day: 1 } });
    assertEquals(response.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(await backend.getRun("run-report"), null);
  });

  it("runs more steps at once than the project may have requests", async () => {
    let calls = 0;
    onWork = (request) => {
      if (request.input.includes('"op":"call"')) calls++;
    };
    const response = await execute("fan-out");
    assertEquals(response.error, undefined);
    assertEquals(response.result, 40);
    // Each step once, and the output of the workflow.
    assertEquals(calls, 41);
  });

  it("finds workflows beside files that do not load", async () => {
    assertEquals((await execute("report", { input: { day: "x" } })).success, true);
    for (const id of ["invalid", "twice", "missing", "named-north", "named-nowhere"]) {
      assertEquals((await execute(id)).error, `Workflow not found: ${id}`);
    }
  });

  it("continues after an approval in another worker", async () => {
    const paused = await execute("review");
    assertEquals(
      [paused.status, paused.waiting_reason],
      ["waiting", "approval"],
      JSON.stringify(paused),
    );
    await __resetPoolForTests();
    __setWorkerPoolForTests(await createPool(() => {}));
    const done = await execute("review", approve({ amount: 5 }));
    assertEquals(done.error, undefined);
    const result = done.result as Record<string, unknown>;
    assert(result.before && result.after && result.before !== result.after);
    assertEquals(result.amount, 5);
  });

  it("keeps an approval open when its answer was refused or not checked", async () => {
    await execute("review");
    for (const amount of ["many", 13]) {
      const paused = await execute("review", approve({ amount }));
      assertEquals([paused.status, paused.waiting_reason], ["waiting", "approval"], `${amount}`);
    }
    assertEquals((await execute("review", approve({ amount: 5 }))).success, true);
  });

  it("does not repeat a step whose worker stopped", async () => {
    let calls = 0;
    onWork = (request) => {
      if (request.input.includes('"op":"call"')) calls++;
    };
    const response = await execute("stops");
    assertEquals(response.success, false);
    assertEquals(response.retryable, undefined);
    assertStringIncludes(String(response.error), "Project code");
    assertEquals(calls, 1);
  });

  it("stops the project's code when the run is cancelled", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    onWork = (request) => {
      if (request.input.includes('"op":"call"')) started.resolve();
    };
    const running = execute("waits", { signal: controller.signal });
    await started.promise;
    controller.abort();
    assertEquals((await running).success, false);
    assertEquals((await backend.getRun("run-waits"))?.status, "cancelled");
  });

  it("cancels a paused run while the server is busy", async () => {
    await execute("review");
    const controller = new AbortController();
    onWork = () => {
      controller.abort();
      throw new WorkerPoolLimitError("project_thread_limit", "busy");
    };
    const response = await execute("review", {
      ...approve({ amount: 5 }),
      signal: controller.signal,
    });
    assertEquals(response.success, false);
    assertEquals((await backend.getRun("run-review"))?.status, "cancelled");
  });

  it("waits for a busy worker pool", async () => {
    let refusals = 2;
    onWork = (request) => {
      if (request.input.includes('"op":"call"') && refusals-- > 0) {
        throw new WorkerPoolLimitError("queue_timeout", "busy");
      }
    };
    assertEquals((await execute("report", { input: { day: "monday" } })).success, true);
    assertEquals(refusals < 0, true);
  });

  it("lets a run start again when its input was never checked", async () => {
    // The server stays busy for longer than a check waits.
    const { timeout } = AbortSignal;
    AbortSignal.timeout = () => timeout.call(AbortSignal, 1_500);
    onWork = (request) => {
      if (!request.input.includes('"op":"call"')) return;
      throw new WorkerPoolLimitError("queue_timeout", "busy");
    };
    try {
      const response = await execute("report", { input: { day: "monday" } });
      assertEquals([response.success, response.retryable], [false, true]);
      assertStringIncludes(String(response.error), "did not start");
      assertEquals(await backend.getRun("run-report"), null);
    } finally {
      AbortSignal.timeout = timeout;
    }
  });

  it("refuses workflows without the setting", async () => {
    deleteEnv("WORKER_ISOLATION_WORKFLOWS");
    await __resetPoolForTests();
    const response = await execute("report", { input: { day: "monday" } });
    assertStringIncludes(String(response.error), "Workflows cannot run");
  });
});
