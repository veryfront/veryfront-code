import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const chunkPath = "/_veryfront/chunks/home.a1b2c3d4.js";
const cssPath = "/_vf/assets/home.1234abcd.css";
const manifestPath = "/_veryfront/manifest.json";
const chunk = "export const title = 'Home';";
const css = "body { color: navy; }";
const manifest = JSON.stringify({
  chunks: { chunks: { home: { file: chunkPath, css: cssPath } } },
});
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

describe("installed HTTP application build assets", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-build-assets-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    const output = `${projectDir}/client-build`;
    await mkdir(`${output}/_veryfront/chunks`, { recursive: true });
    await mkdir(`${output}/_vf/assets`, { recursive: true });
    await writeTextFile(output + chunkPath, chunk);
    await writeTextFile(output + cssPath, css);
    await writeTextFile(output + manifestPath, manifest);
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" }, build: { outDir: "client-build" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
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

  function request(path: string, init?: RequestInit) {
    return runtime.handle(new Request(origin + path, init));
  }

  it("serves the built JavaScript chunk", async () => {
    const response = await request(chunkPath);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "application/javascript; charset=utf-8");
    assertEquals(await response.text(), chunk);
  });

  it("returns JavaScript headers without a body for HEAD", async () => {
    const response = await request(chunkPath, { method: "HEAD" });
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "application/javascript; charset=utf-8");
    assertEquals(await response.text(), "");
  });

  it("serves hashed CSS and returns 304 for its matching ETag", async () => {
    const response = await request(cssPath);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "text/css; charset=utf-8");
    assertEquals(await response.text(), css);
    const etag = response.headers.get("etag");
    assert(etag, "Expected an ETag for the CSS asset");

    const cached = await request(cssPath, { headers: { "if-none-match": etag } });
    assertEquals(cached.status, 304);
    assertEquals(await cached.text(), "");
  });

  it("serves the build manifest as JSON", async () => {
    const response = await request(manifestPath);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "application/json; charset=utf-8");
    assertEquals(await response.text(), manifest);
  });

  it("returns 404 for a missing chunk", async () => {
    const response = await request("/_veryfront/chunks/missing.js");
    assertEquals(response.status, 404);
    assertEquals(await response.text(), "Not Found");
  });
});
