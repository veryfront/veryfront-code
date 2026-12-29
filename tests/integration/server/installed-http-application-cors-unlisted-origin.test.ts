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
const allowedOrigin = "https://client.example.test";
const unlistedOrigin = "https://other.example.test";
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

describe("installed HTTP application CORS", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-cors-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" }, security: { cors: { origin: ["${allowedOrigin}"] } } };`,
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>CORS fixture page</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/pages/api/message.ts`,
      'export function GET() { return Response.json({ message: "hello" }); }',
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

  it("omits the allow-origin header for unlisted page, API and preflight requests", async () => {
    const apiUrl = `${origin}/api/message`;
    const preflight = (origin: string) =>
      runtime.handle(
        new Request(apiUrl, {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "GET" },
        }),
      );
    const allowOrigin = "access-control-allow-origin";

    // Confirm the installed project loaded the allowlist.
    const allowed = await preflight(allowedOrigin);
    assertEquals(allowed.status, 204);
    assertEquals(allowed.headers.get(allowOrigin), allowedOrigin);

    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { origin: unlistedOrigin, accept: "text/html" } }),
    );
    assertEquals(page.status, 200);
    assertStringIncludes(await page.text(), "CORS fixture page");

    const api = await runtime.handle(
      new Request(apiUrl, { headers: { origin: unlistedOrigin } }),
    );
    assertEquals(api.status, 200);
    assertEquals(await api.json(), { message: "hello" });

    const options = await preflight(unlistedOrigin);
    assertEquals(options.status, 403);
    await options.arrayBuffer();
    assertEquals(
      {
        page: page.headers.get(allowOrigin),
        api: api.headers.get(allowOrigin),
        preflight: options.headers.get(allowOrigin),
      },
      { page: null, api: null, preflight: null },
    );
  });
});
