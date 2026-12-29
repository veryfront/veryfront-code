import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import {
  mkdir,
  remove,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  getProjectReact,
  getReactDOMServer,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

// Deno's browser renderer owns a process-lifetime MessageChannel. Node must
// load its renderer inside the fixture's environment, alongside its JSX runtime.
if (isDeno) await Promise.all([getProjectReact(), getReactDOMServer()]);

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

describe("installed HTTP application security headers", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-security-headers-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed security headers</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/pages/api/echo.ts`,
      'export function GET() { return Response.json({ message: "Installed API answer" }); }',
    );
    runtime = await withEnv(
      { PROXY_MODE: "0", VERYFRONT_RENDER_PREWARM_MAX_ROUTES: "0" },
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

  it("serves baseline security headers on the rendered page and API answer", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(page.status, 200);
    assertStringIncludes(page.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await page.text(), "<h1>Installed security headers</h1>");
    assertEquals(page.headers.get("x-content-type-options"), "nosniff");
    assertEquals(page.headers.get("x-frame-options"), "DENY");
    assertEquals(page.headers.get("referrer-policy"), "strict-origin-when-cross-origin");

    const api = await runtime.handle(new Request(`${origin}/api/echo`));
    assertEquals(api.status, 200);
    assertEquals(await api.json(), { message: "Installed API answer" });
    assertEquals(api.headers.get("x-content-type-options"), "nosniff");
    assertEquals(api.headers.get("x-frame-options"), "DENY");
    assertEquals(api.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  });
});
