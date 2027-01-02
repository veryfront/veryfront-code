/**
 * Eval runs under `WORKER_ISOLATION_AGENTS`.
 *
 * The server finds the project's evals, calls their agent or tool, reads their
 * dataset files and stores the report. The project's code runs in a real
 * project worker.
 */
import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { createAgentServiceEvalAdapter } from "#veryfront/eval/agent-service.ts";
import { findEvalById } from "#veryfront/eval/discovery.ts";
import type { EvalReport, RunEvalOptions } from "#veryfront/eval/types.ts";
import { DenoFileSystemAdapter } from "#veryfront/platform/adapters/runtime/deno/filesystem-adapter.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import type { HandlerContext } from "#veryfront/types";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { clearModelProviders } from "#veryfront/provider";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { seedServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  ProjectRunExecuteHandler,
  type ProjectRunExecuteHandlerDeps,
} from "#veryfront/server/handlers/request/project-run-execute.handler.ts";
import {
  createDatasetFileReader,
  createWorkerEvalLoader,
  runWorkerEval,
  type WorkerEvalRunOptions,
} from "#veryfront/server/handlers/request/project-run/worker-eval-execution.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { runTask } from "#veryfront/task/runner.ts";
import { type MetricsAPI, setGlobalMetricsAPI } from "#veryfront/observability/tracing/api-shim.ts";
import { metrics as runtimeMetrics } from "#veryfront/metrics";
import { makeTempDir, withEnv } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { observeWorkerAccess, type WorkerAccess } from "./tool-test-access.fixture.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PROJECT_ID = "isolated-eval-runs";
const PROJECT_DIR = "/test/isolated-eval-runs";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const INFERENCE_TOKEN = "run-inference-token";

const MARK = "globalThis.__vfProjectCodeRan = true;";
const PROJECT_FILES: Record<string, string> = {
  "lib/expected.ts": `export const expected = "Paris";`,
  "data/cities.jsonl": `{"id":"one","input":"France"}\n{"id":"two","input":"Spain"}\n`,
  "tools/lookup.ts": `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    ${MARK}
    export default tool({
      id: "lookup",
      description: "Look up a city",
      inputSchema: defineSchema((v) => v.object({ country: v.string() }))(),
      execute: ({ country }) => ({ city: country === "France" ? "Paris" : "Madrid" }),
    });
  `,
  "tools/issues.ts": `
    import { tool } from "veryfront/tool";
    import { runRemoteIntegrationTool } from "veryfront/integrations";
    import { defineSchema } from "veryfront/schemas";
    export default tool({
      id: "issues",
      description: "List issues",
      delegatedIntegrationTools: ["github__list_issues"],
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: (_input, context) => runRemoteIntegrationTool("github__list_issues", {}, context),
    });
  `,
  "evals/issues.eval.ts": `
    import { datasets, evalTool } from "veryfront/eval";
    export default evalTool({
      target: "tool:issues",
      dataset: datasets.inline([{ id: "one", input: {} }]),
      metrics: [],
    });
  `,
  "tools/ask.ts": `
    import { agent } from "veryfront/agent";
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    const helper = agent({ id: "tool-helper", system: "Help.", skills: false });
    export default tool({
      id: "ask",
      description: "Ask an agent",
      inputSchema: defineSchema((v) => v.object({ question: v.string() }))(),
      execute: ({ question }) => helper.generate({ input: question }),
    });
  `,
  "evals/asking-tool.eval.ts": `
    import { datasets, evalTool } from "veryfront/eval";
    export default evalTool({
      target: "tool:ask",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      input: (example) => ({ question: example.input }),
      metrics: [],
    });
  `,
  "evals/capital.eval.ts": `
    import { datasets, evalAgent, metrics } from "veryfront/eval";
    import { defineSchema } from "veryfront/schemas";
    import { expected } from "../lib/expected.ts";
    ${MARK}
    export default evalAgent({
      target: "agent:guide",
      dataset: datasets.jsonl("data/cities.jsonl"),
      inputSchema: defineSchema((v) => v.object({ round: v.number() }).optional())(),
      metrics: [metrics.agent.noFailedTools().gate()],
      check: ({ expect }) => {
        if (process.env.REGION !== "north" || process.env.VERYFRONT_API_TOKEN) {
          throw new Error("wrong environment");
        }
        expect.outputContains(expected).gate();
      },
    });
  `,
  "evals/tool.eval.ts": `
    import { datasets, evalTool } from "veryfront/eval";
    ${MARK}
    export default evalTool({
      target: "tool:lookup",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      input: (example) => ({ country: example.input }),
      metrics: [],
    });
  `,
  "evals/judged.eval.ts": `
    import { datasets, evalAgent, judges, metrics } from "veryfront/eval";
    export default evalAgent({
      target: "agent:guide",
      dataset: datasets.inline([{ id: "one", input: "France" }, { id: "two", input: "Spain" }]),
      metrics: [metrics.judge.rubric({
        rubric: "Names a city",
        judge: judges.llm.rubric({ model: "veryfront-cloud/openai/gpt-test" }),
      }).gate()],
    });
  `,
  "evals/two-judges.eval.ts": `
    import { datasets, evalAgent, judges } from "veryfront/eval";
    const ask = (model, record) =>
      judges.llm.rubric({ model: "veryfront-cloud/openai/" + model })({
        input: record.input, output: "x", rubric: "Names a city",
      });
    export default evalAgent({
      target: "agent:guide",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      metrics: [],
      check: async ({ record }) => {
        const [required, optional] = await Promise.allSettled([
          ask("gpt-test", record), ask("gpt-other", record),
        ]);
        if (required.status !== "fulfilled") throw required.reason;
        throw new Error("optional: " + optional.reason?.message);
      },
    });
  `,
  "evals/outside.eval.ts": `
    import { datasets, evalAgent } from "veryfront/eval";
    export default evalAgent({
      target: "agent:guide", dataset: datasets.json("../other/cities.json"), metrics: [],
    });
  `,
  "evals/twice-a.eval.ts": `
    import { datasets, evalDataset } from "veryfront/eval";
    export default evalDataset({ id: "eval:twice", dataset: datasets.inline([]), metrics: [] });
  `,
  "evals/twice-b.eval.ts": `
    import { datasets, evalDataset } from "veryfront/eval";
    export default evalDataset({ id: "eval:twice", dataset: datasets.inline([]), metrics: [] });
  `,
  "evals/mocked.eval.ts": `
    import { datasets, evalAgent } from "veryfront/eval";
    export default evalAgent({
      target: "agent:guide",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      mockTools: () => ({}),
    });
  `,
  "evals/asks.eval.ts": `
    import { agent } from "veryfront/agent";
    import { datasets, evalDataset } from "veryfront/eval";
    const helper = agent({ id: "helper", system: "Help.", skills: false });
    export default evalDataset({
      id: "eval:asks",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      check: async () => { await helper.generate({ input: "hello" }); },
    });
  `,
  "evals/waits.eval.ts": `
    import { datasets, evalDataset } from "veryfront/eval";
    export default evalDataset({
      id: "eval:waits",
      dataset: datasets.inline([{ id: "one", input: "France" }]),
      check: () => { self.close(); return new Promise(() => {}); },
    });
  `,
  "evals/broken.eval.ts": `throw new Error("cannot load");`,
};

let grantsHostExecution = true;

function createSharedServerContext(publicKeyPem: string): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(PROJECT_FILES)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
    ...createCtx(publicKeyPem),
    config: {},
    projectDir: PROJECT_DIR,
    projectId: PROJECT_ID,
    projectSlug: PROJECT_ID,
    resolvedEnvironment: "preview",
    requestContext: { slug: PROJECT_ID, branch: "main", mode: "preview", token: "" },
    adapter: { ...adapter, fs: adapter.fs, env: createCtx(publicKeyPem).adapter.env },
    // Marks a server that many projects share.
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
    // Without it, only a runner process may run the project's code.
    allowHostProjectCodeExecution: grantsHostExecution,
  } as unknown as HandlerContext;
}

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function useWorkersThatReadTheFramework(access?: WorkerAccess[]): Promise<void> {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  __setWorkerPoolForTests(
    new WorkerPool({ allowInternalEgress: !!access }, {
      createWorker: (options) => {
        const { read } = options.permissions;
        const worker = new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          },
        });
        if (access) {
          observeWorkerAccess(worker, options, access);
        }
        return worker;
      },
    }),
  );
}

interface RunResponse {
  success: boolean;
  error?: string;
  error_code?: string;
  retryable?: boolean;
  logs: string | null;
  result: EvalReport["summary"];
}

describe("eval runs in the project worker", () => {
  let asked: unknown[];
  let uploaded: EvalReport[];

  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework();
    asked = [];
    uploaded = [];
    grantsHostExecution = true;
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

  const answer: NonNullable<RunEvalOptions["adapters"]["agent"]> = ({ example }) => {
    asked.push(example.input);
    return Promise.resolve({ text: "Paris" });
  };

  function inProject<T>(fn: () => Promise<T>): Promise<T> {
    return runWithCacheKeyContext(
      { projectId: PROJECT_ID, mode: "preview", versionId: "main" },
      () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            runWithTrustedProjectEnv(
              { REGION: "north", VERYFRONT_API_TOKEN: "run-credential" },
              { projectId: PROJECT_ID, projectSlug: PROJECT_ID },
              fn,
            ),
        ),
    );
  }

  async function run(
    id: string,
    { config, ...request }: {
      config?: Record<string, unknown>;
      input?: unknown;
      runCreatedByUserId?: string;
      evalTarget?: { kind: "tool" | "agent"; id: string; delegatedIntegrationTools?: string[] };
    } = {},
    overrides: Partial<ProjectRunExecuteHandlerDeps> = {},
  ): Promise<RunResponse> {
    const body = JSON.stringify({
      runId: "run-1",
      kind: "task",
      target: "task:eval",
      projectId: PROJECT_ID,
      ...request,
      config: { eval_id: `eval:${id}`, ...config },
    });
    const path = "/api/control-plane/runs/run-1/execute";
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: PROJECT_ID,
      requestId: "run-1",
      projectId: PROJECT_ID,
      requestMethod: "POST",
      requestPath: path,
    });
    const handler = new ProjectRunExecuteHandler({
      runTask: (options) => runTask(options),
      findEvalById,
      ensureProjectDiscovery,
      runEval: () => Promise.reject(new Error("must not run here")),
      createEvalAgentAdapter: () => answer,
      uploadEvalReport: ({ content, reportPath }) => {
        uploaded.push(JSON.parse(content!));
        return Promise.resolve(reportPath);
      },
      sleep: () => Promise.resolve(),
      now: () => Date.now(),
      ...overrides,
    } as ProjectRunExecuteHandlerDeps);
    const result = await inProject(() =>
      handler.handle(
        new Request(`https://example.com${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
            "x-token": "run-credential",
            "x-veryfront-inference-token": INFERENCE_TOKEN,
          },
          body,
        }),
        createSharedServerContext(publicKeyPem),
      )
    );
    assert(result.response);
    return await result.response.json() as RunResponse;
  }

  it("refuses an agent definition for an admitted tool without invoking a model", async () => {
    const response = await run("capital", { evalTarget: { kind: "tool", id: "guide" } });
    assertEquals(asked, []);
    assertEquals(uploaded, []);
    assertEquals(response.success, false);
    assertStringIncludes(response.error ?? "", "Eval target changed");
  });

  it("tells a tool under test that it cannot call its integration tools", async () => {
    grantsHostExecution = false;
    const response = await withEnv({
      WORKER_ISOLATION_PROCESS: "1",
      WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
    }, () =>
      run("issues", {
        runCreatedByUserId: "92868236-dc7c-4cba-9e6d-96a1d9a51ac1",
        evalTarget: {
          kind: "tool",
          id: "issues",
          delegatedIntegrationTools: ["github__list_issues"],
        },
      }));
    assertEquals(asked, []);
    assertEquals(response.success, false);
    assertStringIncludes(
      JSON.stringify(uploaded),
      "Integration tools are not available in a tool test",
    );
  });

  it("grades an agent's answers for a dataset file of the project", async () => {
    const response = await run("capital", {
      config: { repetitions: 2 },
      evalTarget: { kind: "agent", id: "guide" },
    });
    assertEquals([response.success, response.error], [true, undefined]);
    assertEquals(asked, ["France", "France", "Spain", "Spain"]);
    assertEquals([response.result.records, response.result.passed], [4, 4]);
    assertEquals(uploaded.length, 1);
    const { definitionId, runId, target, records } = uploaded[0]!;
    assertEquals([definitionId, runId, target], ["eval:capital", "run-1", "agent:guide"]);
    assertEquals(records.map((record) => record.checks?.[0]?.pass), [true, true, true, true]);
    // The cases are logged in order, before the run ends.
    const cases = (response.logs ?? "").split("\n").map((line) => JSON.parse(line).case_index);
    assertEquals(cases, [1, 2, 3, 4]);
  });

  it("reports a failed check", async () => {
    const response = await run("capital", {}, {
      createEvalAgentAdapter: () => () => Promise.resolve({ text: "Rome" }),
    });
    assertEquals([response.success, response.error], [false, "2 eval records failed"]);
  });

  it("refuses input its schema rejects before the eval starts", async () => {
    const response = await run("capital", { input: { round: "one" } });
    assertEquals([response.success, response.error_code], [false, "INPUT_VALIDATION_FAILED"]);
    assertEquals(asked, []);
  });

  it("runs a tool eval through the project's tool", async () => {
    await __resetPoolForTests();
    const access: WorkerAccess[] = [];
    await useWorkersThatReadTheFramework(access);
    const response = await run("tool");
    assertEquals([response.success, response.error], [true, undefined]);
    assertEquals(uploaded[0]?.records[0]?.output, { city: "Paris" });
    // The dataset and grading code see the inputs and results as well as the tool.
    assertEquals(access, [
      { op: "run", network: false, internal: false, projectServices: [] },
      { op: "call-tool", network: false, internal: false, projectServices: [] },
    ]);
  });

  it("calls a judge's model from the server with the run's inference credential", async () => {
    const authorizations: Array<string | null> = [];
    seedServedCatalogForTests();
    installMockFetch(
      ((input: URL | Request | string, init?: RequestInit) => {
        authorizations.push(new Request(input, init).headers.get("authorization"));
        const text = JSON.stringify({ score: 1, pass: true, explanation: "Names Paris" });
        const chunks = [
          { choices: [{ delta: { content: text } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
        return Promise.resolve(
          new Response(`${chunks.join("")}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
        );
      }) as typeof fetch,
    );
    try {
      const response = await run("judged");
      assertEquals(uploaded[0]?.records[0]?.metrics?.[0]?.explanation, "Names Paris");
      assertEquals(response.success, true);
      assertEquals(authorizations, Array(2).fill(`Bearer ${INFERENCE_TOKEN}`));
    } finally {
      restoreMockFetch();
      clearModelProviders();
      __resetVeryfrontCloudCatalogForTests();
    }
  });

  for (
    const { status, body, detail } of [
      { status: 401, body: {}, detail: "rejected the API credential" },
      { status: 403, body: {}, detail: "denied the credential access" },
      {
        status: 402,
        body: { slug: "insufficient-credits", status: 402, detail: "No credits left" },
        detail: "nsufficient",
      },
    ]
  ) {
    it(`stops at the first judge model refused with ${status}`, async () => {
      seedServedCatalogForTests();
      installMockFetch(
        (() => Promise.resolve(Response.json(body, { status }))) as typeof fetch,
      );
      try {
        const response = await run("judged");
        assertEquals(response.success, false);
        assertStringIncludes(response.error ?? "", "stopped at its first refused model request");
        assertStringIncludes(response.error ?? "", 'metric "judge.rubric"');
        assertStringIncludes(response.error ?? "", detail);
        assertEquals([asked, uploaded], [["France"], []]);
      } finally {
        restoreMockFetch();
        clearModelProviders();
        __resetVeryfrontCloudCatalogForTests();
      }
    });
  }

  it("records how long each case took", async () => {
    const durations: unknown[] = [];
    const ignored = { add() {}, addCallback() {}, record() {} };
    setGlobalMetricsAPI({
      getMeter: () => ({
        createCounter: () => ignored,
        createUpDownCounter: () => ignored,
        createObservableGauge: () => ignored,
        createHistogram: (name: string) => ({
          record(value: number, attributes?: Record<string, unknown>) {
            if (name === "vf_eval_duration_ms") durations.push([value, attributes?.outcome]);
          },
        }),
      }),
    } as unknown as MetricsAPI);
    try {
      await run("capital", {}, {
        createEvalAgentAdapter: () => ({ example }) =>
          Promise.resolve({ text: example.id === "one" ? "Paris" : "Madrid", durationMs: 42 }),
      });
      assertEquals(durations, [[42, "pass"], [42, "fail"]]);
    } finally {
      runtimeMetrics.__resetForTests();
    }
  });

  it("blames a refused model on the judge that called it", async () => {
    seedServedCatalogForTests();
    installMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = await new Request(input, init).text();
        // The refusal arrives first, so it is there when the other judge fails.
        if (body.includes("gpt-other")) return Response.json({}, { status: 403 });
        await new Promise((resolve) => setTimeout(resolve, 200));
        return Response.json({}, { status: 400 });
      }) as typeof fetch,
    );
    try {
      const response = await run("two-judges");
      assertEquals([response.success, response.error], [false, "1 eval record failed"]);
      assertStringIncludes(
        uploaded[0]?.records[0]?.error ?? "",
        "optional: Veryfront Cloud denied",
      );
    } finally {
      restoreMockFetch();
      clearModelProviders();
      __resetVeryfrontCloudCatalogForTests();
    }
  });

  it("stores a report larger than one message to the server", async () => {
    const text = `Paris ${"a".repeat(3_000_000)}`;
    const response = await run("capital", { config: { repetitions: 2 } }, {
      createEvalAgentAdapter: () => () => Promise.resolve({ text }),
    });
    assertEquals([response.success, response.error], [true, undefined]);
    assertEquals(
      uploaded[0]?.records.map((record) => (record.output as { text: string }).text === text),
      Array(4).fill(true),
    );
  });

  it("stops at the case that makes the report too large", async () => {
    let calls = 0;
    const response = await run("capital", { config: { repetitions: 4 } }, {
      createEvalAgentAdapter: () => () => {
        calls++;
        return Promise.resolve({ text: "a".repeat(9 * 1024 * 1024) });
      },
    });
    assertEquals(response.success, false);
    assertStringIncludes(response.error ?? "", "report is too large");
    // The first four of eight cases pass the limit together.
    assertEquals([calls, uploaded], [4, []]);
  });

  it("names the reason when a tool under test calls an agent", async () => {
    const response = await run("asking-tool");
    assertEquals(response.success, false);
    assertStringIncludes(
      uploaded[0]?.records[0]?.error ?? "",
      "A tool in a project worker cannot call an agent directly",
    );
  });

  it("reads dataset files on disk only inside the project", async () => {
    const root = await makeTempDir({ prefix: "vf-eval-dataset-" });
    try {
      const project = `${root}/project`;
      await Deno.mkdir(`${project}/data`, { recursive: true });
      await Deno.mkdir(`${root}/other`);
      await Deno.writeTextFile(`${project}/data/own.json`, "[1]");
      await Deno.writeTextFile(`${root}/other/secret.json`, "[2]");
      await Deno.symlink(`${root}/other/secret.json`, `${project}/data/link.json`);
      await Deno.symlink(`${root}/other`, `${project}/linked`);
      await Deno.writeTextFile(`${project}/data/large.json`, "a".repeat(10 * 1024 * 1024 + 1));

      const read = createDatasetFileReader(new DenoFileSystemAdapter(), project);
      assertEquals(await read("data/own.json"), "[1]");
      for (const path of ["data/link.json", "linked/secret.json", "data/large.json"]) {
        await assertRejects(() => read(path), Error, "Cannot read the dataset file");
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("refuses a run that has neither a runner process nor host execution", async () => {
    grantsHostExecution = false;
    const response = await run("capital");
    assertEquals(response.success, false);
    assertStringIncludes(response.error ?? "", "WORKER_ISOLATION_PROCESS");
    assertEquals(asked, []);
  });

  it("names what an eval cannot do in the project worker", async () => {
    const response = await run("asks");
    assertEquals(response.success, false);
    assertStringIncludes(JSON.stringify(uploaded), "cannot call an agent directly");
  });

  it("refuses mock tools as the server does", async () => {
    const response = await run("mocked", {}, {
      createEvalAgentAdapter: ({ agentId: _, ...config }) => createAgentServiceEvalAdapter(config),
    });
    assertEquals(response.success, false);
    assertStringIncludes(JSON.stringify([response, uploaded]), "mockTools");
  });

  /** Run an eval whose agent answers only once its call is cancelled. */
  async function runUnanswered(options: Partial<WorkerEvalRunOptions>, onCall = () => {}) {
    const ctx = createSharedServerContext("");
    const cancelled: string[] = [];
    const outcome = inProject(async () => {
      const { moduleLoader } = createWorkerEvalLoader(ctx);
      const found = await findEvalById("eval:mocked", {
        projectDir: PROJECT_DIR,
        adapter: ctx.adapter,
        moduleLoader,
      });
      assert(found);
      return await runWorkerEval(found.definition, {
        adapters: {
          agent: ({ example, signal }) =>
            new Promise((_, reject) => {
              signal?.addEventListener("abort", () => {
                cancelled.push(example.id);
                reject(new Error("cancelled"));
              }, { once: true });
              onCall();
            }),
        },
        baseDir: PROJECT_DIR,
        runId: "run-1",
        input: undefined,
        isFailedRecord: (record) => !record.completed,
        readTextFile: () => Promise.reject(new Error("no files")),
        context: { projectId: PROJECT_ID },
        ...options,
      });
    });
    return { outcome: (await Promise.allSettled([outcome]))[0], cancelled };
  }

  it("cancels the call of a case that takes too long", async () => {
    const { outcome, cancelled } = await runUnanswered({ recordTimeoutMs: 100 });
    assert(outcome.status === "fulfilled" && outcome.value.outcome === "report");
    assertEquals(outcome.value.report.summary.failed, 1);
    assertStringIncludes(JSON.parse(outcome.value.records[0]!).error, "did not finish");
    assertEquals(cancelled, ["one"]);
  });

  it("cancels the open call of a cancelled run", async () => {
    const controller = new AbortController();
    const { outcome, cancelled } = await runUnanswered(
      { signal: controller.signal },
      () => controller.abort(new Error("Run cancelled")),
    );
    assert(outcome.status === "rejected");
    assertEquals([outcome.reason.message, cancelled], ["Run cancelled", ["one"]]);
  });

  it("refuses dataset files outside the project", async () => {
    const response = await run("outside");
    assertEquals(response.success, false);
    assertStringIncludes(response.error ?? "", "must not contain '..' segments");
  });

  it("names evals as the server does and refuses duplicates", async () => {
    assertStringIncludes((await run("twice")).error ?? "", "declared by more than one file");
    assertStringIncludes((await run("broken")).error ?? "", "cannot load");
    assertStringIncludes((await run("missing")).error ?? "", "eval:missing");
  });

  it("does not repeat an eval whose process ended", async () => {
    const response = await run("waits");
    assertEquals([response.success, response.retryable], [false, undefined]);
  });

  it("asks for another attempt when the project's process is too busy", async () => {
    await __resetPoolForTests();
    __setWorkerPoolForTests({
      execute: () => Promise.reject(new WorkerPoolLimitError("pool_queue_full", "busy")),
      shutdown: () => Promise.resolve(),
    } as unknown as WorkerPool);
    const { createEmptyDiscoveryResult } = await import("#veryfront/discovery");
    const response = await run("capital", {}, {
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    });
    assertEquals([response.success, response.retryable], [false, true]);
    assertEquals(asked, []);
  });
});
