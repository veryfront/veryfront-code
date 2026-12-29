import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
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

describe("installed HTTP application index redirect", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-index-redirect-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Home</h1>; }",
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

  for (const method of ["GET", "HEAD"]) {
    it(`redirects ${method} /index to the home page and preserves the query`, async () => {
      const response = await runtime.handle(
        new Request(`${origin}/index?x=1`, {
          method,
          headers: { accept: "text/html" },
          redirect: "manual",
        }),
      );
      assertEquals(response.status, 308);
      assertEquals(response.headers.get("location"), "/?x=1");
      assertEquals(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
      assertEquals(await response.text(), "");
    });
  }

  it("lets POST /index fall through without redirecting", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(page.status, 200);
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await page.arrayBuffer();

    const url = `${origin}/index`;
    const headers = csrfMutationHeadersFor(url, { cookie, baseURI: `${origin}/`, origin }, {
      headers: { cookie, origin, accept: "text/html" },
    });
    assert(headers.has("x-csrf-token"), "Page must issue a CSRF token for the mutation");
    const response = await runtime.handle(
      new Request(url, { method: "POST", headers, redirect: "manual" }),
    );
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("location"), null);
    await response.arrayBuffer();
  });
});
