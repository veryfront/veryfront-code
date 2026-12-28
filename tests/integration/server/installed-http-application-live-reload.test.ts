import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const middlewareHeader = "x-installed-middleware";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-live-reload" },
  source: { type: "release", releaseId: "release-live-reload" },
  binding: { allocationId: "allocation-one", invocationId: "invocation-one", generation: 1 },
  environmentId: "environment-one",
  configurationId: "configuration-one",
};
const configuration = {
  projectId: "project-live-reload",
  projectSlug: "installed-live-reload",
  releaseId: "release-live-reload",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application live reload", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-live-reload-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Home</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/middleware.ts`,
      `export default function middleware() {
        return new Response("Middleware answer", { headers: { "${middlewareHeader}": "handled" } });
      }`,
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
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  it("runs project middleware for an ordinary request", async () => {
    const response = await runtime.handle(new Request(origin));
    assertEquals(await response.text(), "Middleware answer");
    assertEquals(response.headers.get(middlewareHeader), "handled");
  });

  for (
    const [description, headers] of [
      ["plain GET", {}],
      ["GET with WebSocket upgrade", { upgrade: "websocket" }],
    ] as const
  ) {
    it(`returns a missing-page response for ${description} /_ws`, async () => {
      const response = await runtime.handle(new Request(`${origin}/_ws`, { headers }));
      const body = await response.text();
      assertEquals(response.headers.get(middlewareHeader), null);
      assertEquals(/"(?:clients|clientDetails|metrics)"\s*:/.test(body), false);
      assertEquals(response.status, 404);
    });
  }
});
