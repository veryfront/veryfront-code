import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId: "release-one" },
  binding: {
    allocationId: "allocation-one",
    invocationId: "invocation-one",
    generation: 1,
  },
  environmentId: "environment-one",
  configurationId: "configuration-one",
};
const configuration = {
  projectId: "project-one",
  projectSlug: "project-one",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application API handler failure", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-api-handler-failure-" });
    await mkdir(`${projectDir}/app/api/broken`, { recursive: true });
    await mkdir(`${projectDir}/app/api/healthy`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" } };`,
    );
    await writeTextFile(
      `${projectDir}/app/api/broken/route.ts`,
      `export function GET() { throw new Error("installed-api-handler-private-marker"); }`,
    );
    await writeTextFile(
      `${projectDir}/app/api/healthy/route.ts`,
      `export function GET() { return Response.json({ healthy: true }); }`,
    );
    runtime = await withEnv(
      { PROXY_MODE: "0" },
      () =>
        createExecutorHttpApplicationRuntime({
          installation,
          configuration,
          projectDir,
          signal: new AbortController().signal,
        }),
    );
  });

  afterAll(async () => {
    try {
      await runtime?.close();
    } finally {
      const { projectIsolation } = await import(
        "#veryfront/server/runtime-handler/project-isolation.ts"
      );
      projectIsolation.shutdown();
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  it("returns a generic 500 for a throwing API handler and still serves a healthy sibling", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/broken`));
    const body = await response.text();
    assertEquals(response.status, 500);
    assertEquals(response.headers.get("content-type"), "application/problem+json");
    const problem = JSON.parse(body);
    assertEquals(problem.status, 500);
    assertEquals(problem.detail, undefined);
    assertEquals(problem.stack, undefined);
    assert(!body.includes("installed-api-handler-private-marker"));
    assert(!body.includes("Error:"));
    assert(!body.includes("\n    at "));
    assert(!body.includes(projectDir));
    assert(!body.includes("file:"));

    const healthy = await runtime.handle(new Request(`${origin}/api/healthy`));
    assertEquals(healthy.status, 200);
    assertEquals(await healthy.json(), { healthy: true });
  });
});
