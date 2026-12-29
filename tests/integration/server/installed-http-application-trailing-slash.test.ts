import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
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
// Different fixture sources must not share an immutable release's persistent cache.
const releaseId = `trailing-slash-${crypto.randomUUID()}`;
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId },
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
  releaseId,
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application trailing slash", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-trailing-slash-" });
    await mkdir(`${projectDir}/pages/catalog`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/catalog/details.tsx`,
      "export default function Details() { return <h1>Installed nested page</h1>; }",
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
    it(`serves ${method} /catalog/details/ like the clean page path without redirecting`, async () => {
      const clean = await runtime.handle(
        new Request(`${origin}/catalog/details`, {
          method,
          headers: { accept: "text/html" },
        }),
      );
      const cleanBody = await clean.text();
      const trailing = await runtime.handle(
        new Request(`${origin}/catalog/details/`, {
          method,
          headers: { accept: "text/html" },
        }),
      );
      const trailingBody = await trailing.text();

      assertEquals(clean.status, 200);
      assertEquals(clean.headers.get("content-type"), "text/html; charset=utf-8");
      assertEquals(clean.headers.get("location"), null);
      assertEquals(trailing.status, clean.status);
      assertEquals(trailing.headers.get("content-type"), clean.headers.get("content-type"));
      assertEquals(trailing.headers.get("location"), clean.headers.get("location"));
      if (method === "GET") {
        assertStringIncludes(cleanBody, "<h1>Installed nested page</h1>");
        assertStringIncludes(trailingBody, "<h1>Installed nested page</h1>");
      } else {
        assertEquals(cleanBody, "");
        assertEquals(trailingBody, "");
      }
    });
  }
});
