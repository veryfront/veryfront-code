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

describe("installed HTTP application page data", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-page-data-" });
    await mkdir(`${projectDir}/pages/catalog`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/catalog/details.tsx`,
      `export function getServerData() { return { props: { message: "Installed page data" } }; }
       export default function Details({ message }) { return <h1>{message}</h1>; }`,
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

  for (const prefix of ["/_veryfront/data/", "/_veryfront/page-data/"]) {
    const suffix = prefix === "/_veryfront/data/" ? ".json" : "";

    it(`serves the page's data through ${prefix}`, async () => {
      const response = await runtime.handle(
        new Request(`${origin}${prefix}catalog/details${suffix}`),
      );
      assertEquals(response.status, 200);
      assertStringIncludes(
        response.headers.get("content-type") ?? "",
        "application/json",
      );
      const body = await response.json();
      assertEquals(body.slug, "catalog/details");
      if (prefix === "/_veryfront/data/") {
        assertStringIncludes(body.html, "<h1>Installed page data</h1>");
      } else {
        assertEquals(body.props, { message: "Installed page data" });
        assertEquals(body.pagePath, "pages/catalog/details.tsx");
      }
    });

    it(`returns JSON not found for an unknown slug through ${prefix}`, async () => {
      const response = await runtime.handle(
        new Request(`${origin}${prefix}catalog/missing${suffix}`),
      );
      assertEquals(response.status, 404);
      assertStringIncludes(
        response.headers.get("content-type") ?? "",
        "application/json",
      );
      assertEquals(await response.json(), {
        error: "Page not found",
        status: 404,
      });
    });
  }
});
