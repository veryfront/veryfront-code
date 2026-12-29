import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";

const origin = "https://installed.example.test";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId: "release-one" },
  binding: { allocationId: "allocation-one", invocationId: "invocation-one", generation: 1 },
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

describe("installed HTTP application App Router error boundaries", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-app-error-boundary-" });
    await mkdir(`${projectDir}/app/broken`, { recursive: true });
    await mkdir(`${projectDir}/app/healthy`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/app/layout.tsx`,
      "export default function Layout({ children }) { return <main>{children}</main>; }",
    );
    await writeTextFile(
      `${projectDir}/app/broken/page.tsx`,
      'export default function Broken() { throw new Error("Page render failed"); }',
    );
    await writeTextFile(
      `${projectDir}/app/broken/error.tsx`,
      "export default function BrokenError() { return <h1>Broken page fallback</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/app/healthy/page.tsx`,
      "export default function Healthy() { return <h1>Healthy sibling page</h1>; }",
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation,
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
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

  it("renders error.tsx when a page throws and still serves its sibling", async () => {
    const broken = await runtime.handle(
      new Request(`${origin}/broken`, { headers: { accept: "text/html" } }),
    );
    assertEquals(broken.status, 500);
    assertStringIncludes(broken.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await broken.text(), "<h1>Broken page fallback</h1>");

    const healthy = await runtime.handle(
      new Request(`${origin}/healthy`, { headers: { accept: "text/html" } }),
    );
    assertEquals(healthy.status, 200);
    assertStringIncludes(await healthy.text(), "<h1>Healthy sibling page</h1>");
  });
});
