/**
 * Task runs under `WORKER_ISOLATION_AGENTS`.
 *
 * The server finds the project's tasks, starts their child runs and records
 * their steps. The project's code runs in a real project worker.
 */
import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import type { HandlerContext } from "#veryfront/types";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { snapshotRunSchemaPair } from "#veryfront/schemas/schema-identity.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import {
  executeDiscoveredTaskRun,
} from "#veryfront/server/handlers/request/project-run/task-execution.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  getWorkerPool,
  WorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import type { WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runTask } from "#veryfront/task/runner.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PROJECT_ID = "isolated-task-runs";
const PROJECT_DIR = "/test/isolated-task-runs";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");

const MARK = "globalThis.__vfProjectCodeRan = true;";
const PROJECT_FILES: Record<string, string> = {
  "lib/helper.ts": `export const helper = () => "the project";`,
  "tasks/integrations.ts": `
    import {
      getRemoteIntegrationToolDefinitions,
      getRemoteIntegrationToolDiscovery,
      runRemoteIntegrationTool,
    } from "veryfront/integrations";
    export default {
      name: "Integrations",
      run: async () => ({
        found: await getRemoteIntegrationToolDiscovery(),
        tools: await getRemoteIntegrationToolDefinitions(),
        call: await runRemoteIntegrationTool("github__list_issues", {}).catch((error) => error.detail),
      }),
    };`,
  "tasks/reports/daily.ts": `
    import { defineSchema } from "veryfront/schemas";
    import { helper } from "../../lib/helper.ts";
    ${MARK}
    export default {
      name: "Daily report",
      inputSchema: defineSchema((v) => v.object({ day: v.string(), copies: v.number().default(2) }))(),
      run: (ctx) => ({
        from: helper(),
        input: ctx.input,
        region: ctx.env.REGION,
        token: ctx.env.VERYFRONT_API_TOKEN ?? null,
        attempt: ctx.attempt,
        runId: ctx.runId,
        dataDir: ctx.dataDir ?? null,
      }),
    };
  `,
  // Two exports, so each is named after its export.
  "tasks/several.ts": `
    ${MARK}
    export const first = { run: (ctx) => "first of " + ctx.config.team };
    export const second = { run: () => "second" };
  `,
  "tasks/console.ts": `export default { run: async (ctx) => {
    console.error(ctx.runId);
    await Promise.resolve();
    console.error(ctx.runId);
    throw new Error("fixture failure");
  } };`,
  "tasks/broken.ts": `throw new Error("cannot load");`,
  "tasks/invalid.ts": `export default { run: "not a function" };`,
  "tasks/parent.ts": `
    export default {
      run: async (ctx) => {
        const child = (key) =>
          ctx.runChild({ target: { type: "task", id: "child" }, input: 1, idempotencyKey: key });
        return [await child("ok"), await child("bad").catch((error) => error.message)];
      },
    };
  `,
  "tasks/fails.ts": `
    import { RetryableError } from "veryfront/task";
    export default {
      run: (ctx) => { throw ctx.input === "retry" ? new RetryableError("later") : new Error("no"); },
    };
  `,
  "tasks/asks.ts": `
    import { agent } from "veryfront/agent";
    const helper = agent({ id: "helper", system: "Help.", skills: false });
    export default { run: () => helper.generate({ input: "hello" }) };
  `,
  "tasks/abandons.ts": `
    export default {
      run: (ctx) => {
        ctx.runChild({ target: { type: "task", id: "child" }, idempotencyKey: "one" });
        setTimeout(() => self.close(), 200);
        return new Promise(() => {});
      },
    };
  `,
  "tasks/large.ts": `
    export default {
      run: (ctx) => ctx.input === "text" ? "a".repeat(1_200_000) : Array(150_000).fill(1),
    };
  `,
  "tasks/stops.ts":
    `export default { run: () => { self.close(); return new Promise(() => {}); } };`,
  "tasks/waits.ts": `
    export default {
      run: (ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => setTimeout(() => resolve("cleaned up"), 100));
      }),
    };
  `,
};

function createSharedServerContext(): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(PROJECT_FILES)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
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
}

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function useWorkersThatReadTheFramework(
  onWork: (request: ProjectWorkRequest) => void = () => {},
): Promise<void> {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  __setWorkerPoolForTests(
    new WorkerPool({}, {
      createWorker: (options) => {
        const { read } = options.permissions;
        const worker = new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          },
        });
        const execute = worker.execute.bind(worker);
        worker.execute = (request, ...rest) => {
          if (request.type === "run-work") onWork(request);
          return execute(request, ...rest);
        };
        return worker;
      },
    }),
  );
}

type ProjectWorkRequest = Extract<WorkerRequest, { type: "run-work" }>;
type RunOptions = Partial<Parameters<typeof executeDiscoveredTaskRun>[0]>;

describe("task runs in the project worker", () => {
  let ctx: HandlerContext;
  let steps: string[];

  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework();
    ctx = createSharedServerContext();
    steps = [];
  });

  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    await __resetPoolForTests();
    // The server evaluated none of the project's modules.
    const evaluatedHere = Reflect.get(globalThis, "__vfProjectCodeRan");
    Reflect.deleteProperty(globalThis, "__vfProjectCodeRan");
    assertEquals(evaluatedHere, undefined);
  });

  function run(id: string, request: Record<string, unknown> = {}, options: RunOptions = {}) {
    return runWithCacheKeyContext(
      { projectId: PROJECT_ID, mode: "preview", versionId: "main" },
      () => runInProject(id, request, options),
    );
  }

  function runInProject(id: string, request: Record<string, unknown>, options: RunOptions) {
    return (runWithExactSourceIntegrationPolicy(
      normalizeSourceIntegrationPolicy({ allow: {} }),
      () =>
        runWithTrustedProjectEnv(
          { REGION: "north", VERYFRONT_API_TOKEN: "run-credential" },
          { projectId: PROJECT_ID, projectSlug: PROJECT_ID },
          () =>
            executeDiscoveredTaskRun({
              request: {
                runId: "run-1",
                kind: "task",
                target: `task:${id}`,
                projectId: PROJECT_ID,
                ...request,
              },
              ctx,
              signal: new AbortController().signal,
              deps: { runTask: (options) => runTask(options), ensureProjectDiscovery },
              runChild: () => Promise.reject(new Error("no child runs")),
              lifecycle: {
                started: () => Promise.resolve(void steps.push("started")),
                finished: (success) => Promise.resolve(void steps.push(`finished:${success}`)),
              },
              ...options,
            }),
        ),
    ));
  }

  it("runs a task with its checked input and the project's environment", async () => {
    const response = await run("reports/daily", { input: { day: "monday" }, attempt: 3 });
    assertEquals(response.error, undefined);
    assertEquals(response.result, {
      from: "the project",
      input: { day: "monday", copies: 2 },
      region: "north",
      // The run's credential stays in the server.
      token: null,
      attempt: 3,
      runId: "run-1",
      dataDir: null,
    });
    assertEquals(steps, ["started", "finished:true"]);
  });

  it("attributes failing worker task output to concurrent runs", async () => {
    const lines: { message: string; fields: Record<string, unknown> }[] = [];
    function recording(fields: Record<string, unknown>): Logger {
      const write = (message: string) => {
        if (fields.event_kind === "route_console") lines.push({ message, fields });
      };
      return {
        debug: write,
        info: write,
        warn: write,
        error: write,
        child: (extra) => recording({ ...fields, ...extra }),
        component: () => recording(fields),
        time: (_label, fn) => fn(),
      };
    }
    await runWithRequestContext({
      requestId: "console",
      projectId: PROJECT_ID,
      logger: recording({ project_id: PROJECT_ID }),
    }, () =>
      Promise.all(
        ["worker-one", "worker-two"].map(async (runId) => {
          const response = await run("console", { runId });
          assertEquals(response.success, false);
        }),
      ));
    assertEquals(lines.length, 4);
    for (const line of lines) {
      assertEquals(line.fields.project_id, PROJECT_ID);
      assertEquals(line.fields.run_id, line.message);
    }
  });

  it("offers a task no integration tools and says so when it calls one", async () => {
    const response = await run("integrations");
    assertEquals(response.error, undefined);
    assertEquals(response.result, {
      found: { status: "unavailable", reason: "request_failed" },
      tools: [],
      call: "Integration tools are only available to the code of a tool that an agent " +
        "calls, or that a workflow step names by its id",
    });
  });

  it("refuses input its schema rejects before the task starts", async () => {
    const response = await run("reports/daily", { input: { day: 1 } });
    assertEquals(response.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(steps, []);
  });

  it("names tasks as the server does and skips modules that do not load", async () => {
    assertEquals((await run("first", { config: { team: "ops" } })).result, "first of ops");
    assertEquals((await run("second")).result, "second");
    for (const id of ["several", "broken", "invalid", "missing"]) {
      assertEquals((await run(id)).error, `Task not found: ${id}`);
    }
  });

  it("records the schemas of the task before it starts", async () => {
    const recorded: unknown[] = [];
    const response = await run("reports/daily", { input: { day: "monday" } }, {
      captureSchemas: async (definition) => {
        const pair = await snapshotRunSchemaPair(definition);
        if (pair.state !== "captured") throw new Error("not captured");
        recorded.push(pair.input?.sha256, pair.output, [...steps]);
        return pair;
      },
    });
    assertEquals(response.success, true);
    assertEquals(recorded, [response.input_schema_sha256, null, []]);
  });

  it("starts child runs from the server and hands their failures back", async () => {
    const children: unknown[] = [];
    const response = await run("parent", {}, {
      runChild: (child) => {
        children.push(child);
        return child.idempotencyKey === "ok"
          ? Promise.resolve({ done: true })
          : Promise.reject(new Error("Task child failed"));
      },
    });
    assertEquals(response.result, [{ done: true }, "Task child failed"]);
    assertEquals(children[0], {
      target: { type: "task", id: "child" },
      input: 1,
      idempotencyKey: "ok",
    });
  });

  it("names what a task cannot do in the project worker", async () => {
    const response = await run("asks");
    assertEquals(response.success, false);
    assertStringIncludes(response.error ?? "", "cannot call an agent directly");
  });

  it("returns results of any size a run may report", async () => {
    // The run handler applies the output limit and names it.
    assertEquals((await run("large")).result, Array(150_000).fill(1));
    assertEquals((await run("large", { input: "text" })).result, "a".repeat(1_200_000));
  });

  it("finds tasks beside a module that stops the worker", async () => {
    (ctx.adapter as ReturnType<typeof createMockAdapter>).fs.files.set(
      `${PROJECT_DIR}/tasks/closes.ts`,
      "self.close(); await new Promise(() => {}); export default { run: () => 1 };",
    );
    assertEquals((await run("second")).result, "second");
    assertEquals((await run("closes")).error, "Task not found: closes");
  });

  /** Start a task that stays open until `finish` is called. */
  async function holdTaskOpen() {
    const started = Promise.withResolvers<void>();
    const child = Promise.withResolvers<unknown>();
    const response = run("parent", {}, {
      runChild: () => {
        started.resolve();
        return child.promise;
      },
    });
    await Promise.race([
      started.promise,
      response.then(() => {
        throw new Error("the task ended early");
      }),
    ]);
    return {
      finish: () => {
        child.resolve("done");
        return response;
      },
    };
  }

  it("runs as many tasks at a time beside a module that fails to load", async () => {
    // Each start describes the broken module again, since a preview may have fixed it.
    const open = [];
    for (let count = 0; count < 6; count++) open.push(await holdTaskOpen());
    const responses = await Promise.all(open.map((task) => task.finish()));
    assertEquals(responses.map((response) => response.result), Array(6).fill(["done", "done"]));
  });

  it("keeps a running task when another module stops the worker that describes it", async () => {
    const { files } = (ctx.adapter as ReturnType<typeof createMockAdapter>).fs;
    // It would replace the worker before the other module loads.
    files.delete(`${PROJECT_DIR}/tasks/broken.ts`);
    files.set(
      `${PROJECT_DIR}/tasks/closes.ts`,
      "self.close(); await new Promise(() => {}); export default { run: () => 1 };",
    );
    const open = await holdTaskOpen();
    assertEquals((await run("second")).result, "second");
    assertEquals((await open.finish()).result, ["done", "done"]);
  });

  it("keeps the failure of a run whose end cannot be recorded", async () => {
    const response = await run("second", {}, {
      lifecycle: {
        started: () => Promise.resolve(),
        finished: () => Promise.reject(new Error("not recorded")),
      },
    });
    assertEquals([response.success, response.error, response.error_code, response.retryable], [
      false,
      "not recorded",
      "TASK_EXECUTION_FAILED",
      undefined,
    ]);
  });

  it("stops waiting for a child run whose task is gone", async () => {
    const stopped = Promise.withResolvers<void>();
    const response = await run("abandons", {}, {
      runChild: (_child, signal) => {
        signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
        return new Promise(() => {});
      },
    });
    assertEquals(response.success, false);
    await stopped.promise;
  });

  it("asks for another attempt when the server is too busy to start the task", async () => {
    const busy = new WorkerPoolLimitError("worker_busy", "The project is at its limit");
    const response = await run("second", {}, {
      deps: {
        runTask: () => Promise.reject(new Error("must not run here")),
        ensureProjectDiscovery: () => Promise.reject(busy),
      },
    });
    assertEquals([response.success, response.retryable], [false, true]);
    assertEquals(steps, []);
  });

  it("describes a release with a broken module once", async () => {
    let described = 0;
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework(({ input, projectEnv }) => {
      if (input !== `{"op":"describe-module"}`) return;
      described++;
      // Environments of a release share its descriptions, so none shapes them.
      assertEquals(projectEnv, {});
    });
    // Only workers that describe modules are given up soon after their work.
    const idleTimes = new Map<string, Set<number | undefined>>();
    const pool = getWorkerPool();
    const execute = pool.execute.bind(pool);
    pool.execute = (key, readPaths, request, options) => {
      const op = "input" in request ? JSON.parse(request.input as string).op : request.type;
      idleTimes.set(op, (idleTimes.get(op) ?? new Set()).add(options?.idleTimeoutMs));
      return execute(key, readPaths, request, options);
    };
    const release = { ...ctx, releaseId: "release-1", resolvedEnvironment: "production" };
    const runRelease = () =>
      runWithCacheKeyContext(
        { projectId: PROJECT_ID, mode: "production", versionId: "release-1" },
        () => runInProject("second", {}, { ctx: release as HandlerContext }),
      );
    const results = await Promise.all([runRelease(), runRelease(), runRelease()]);
    assertEquals(results.map((response) => response.result), ["second", "second", "second"]);
    // Runs that start together share the descriptions: one for each module.
    const afterFirstRun = described;
    const modules = Object.keys(PROJECT_FILES).filter((file) => file.startsWith("tasks/"));
    assertEquals(afterFirstRun, modules.length);
    assertEquals((await runRelease()).result, "second");
    assertEquals(described, afterFirstRun);
    assertEquals([...idleTimes.get("describe-module") ?? []], [30_000]);
    idleTimes.delete("describe-module");
    assertEquals([...idleTimes.values()].map((times) => [...times]), [[undefined]]);
  });

  it("asks for another attempt only when the task does", async () => {
    const retry = await run("fails", { input: "retry" });
    assertEquals([retry.success, retry.retryable, retry.error], [false, true, "later"]);
    const fails = await run("fails", { input: "stop" });
    assertEquals([fails.success, fails.retryable, fails.error], [false, undefined, "no"]);
    // The process ended after the task started, so the task may have had effects.
    const lost = await run("stops");
    assertEquals([lost.success, lost.retryable, lost.error_code], [
      false,
      undefined,
      "TASK_EXECUTION_FAILED",
    ]);
    assertEquals(steps, [
      "started",
      "finished:false",
      "started",
      "finished:false",
      "started",
      "finished:false",
    ]);
  });

  it("ends a cancelled run once its code has stopped, without a finished step", async () => {
    const controller = new AbortController();
    let cancelledAt = 0;
    await assertRejects(
      () =>
        run("waits", {}, {
          signal: controller.signal,
          lifecycle: {
            started: () => {
              setTimeout(() => {
                cancelledAt = performance.now();
                controller.abort(new Error("Run cancelled"));
              }, 50);
              return Promise.resolve();
            },
            finished: () => Promise.resolve(void steps.push("finished")),
          },
        }),
      Error,
      "Run cancelled",
    );
    assert(performance.now() - cancelledAt >= 90, "the run ended before its code did");
    assertEquals(steps, []);
  });
});
