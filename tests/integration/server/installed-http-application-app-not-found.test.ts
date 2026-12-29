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

describe("installed HTTP application App Router not-found pages", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-app-not-found-" });
    await mkdir(`${projectDir}/app/blog`, { recursive: true });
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
      `${projectDir}/app/page.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/app/not-found.tsx`,
      "export default function NotFound() { return <h1>Root page missing</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/app/blog/page.tsx`,
      "export default function Blog() { return <h1>Installed blog page</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/app/blog/not-found.tsx`,
      "export default function NotFound() { return <h1>Blog page missing</h1>; }",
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

  it("renders the root not-found page for an unknown root path", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/missing`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 404);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "<h1>Root page missing</h1>");
  });

  it("renders the nearest not-found page for an unknown nested path", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/blog/missing`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 404);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "<h1>Blog page missing</h1>");
  });

  it("serves the existing nested page", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/blog`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "<h1>Installed blog page</h1>");
  });
});
