import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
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
const rootScripts = {
  "/_veryfront/app.js": "export const app = 'App';",
  "/_veryfront/client.js": "export const client = 'Client';",
  "/_veryfront/router.js": "export const router = 'Router';",
  "/_veryfront/prefetch.js": "export const prefetch = 'Prefetch';",
};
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
    for (const [path, body] of Object.entries(rootScripts)) {
      await writeTextFile(output + path, body);
    }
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

  it("serves built root scripts for GET and HEAD and returns 404 when one is missing", async () => {
    const javascript = "application/javascript; charset=utf-8";
    const immutable = "public, max-age=31536000, immutable";
    const noCache = "no-cache, no-store, must-revalidate";
    for (const [path, body] of Object.entries(rootScripts)) {
      const get = await request(path);
      assertEquals(get.status, 200, path);
      assertEquals(get.headers.get("content-type"), javascript, path);
      assertEquals(get.headers.get("cache-control"), immutable, path);
      const etag = get.headers.get("etag");
      assert(etag, `Expected an ETag for ${path}`);
      assertEquals(await get.text(), body, path);

      const head = await request(path, { method: "HEAD" });
      assertEquals(head.status, get.status, path);
      assertEquals(head.headers.get("content-type"), get.headers.get("content-type"), path);
      assertEquals(head.headers.get("cache-control"), get.headers.get("cache-control"), path);
      assertEquals(head.headers.get("etag"), etag, path);
      assertEquals(await head.text(), "", path);
    }

    await remove(`${projectDir}/client-build/_veryfront/router.js`);
    const missing = await request("/_veryfront/router.js");
    const unknown = await request("/_veryfront/chunks/unknown.js");
    assertEquals(missing.status, 404);
    assertEquals(missing.status, unknown.status);
    assertEquals(missing.headers.get("content-type"), "text/plain; charset=utf-8");
    assertEquals(missing.headers.get("content-type"), unknown.headers.get("content-type"));
    assertEquals(missing.headers.get("cache-control"), noCache);
    assertEquals(missing.headers.get("cache-control"), unknown.headers.get("cache-control"));
    assertEquals(await missing.text(), "Not Found");
    assertEquals(await unknown.text(), "Not Found");

    // Unknown root scripts fall through to the HTML 404 page.
    const unknownRoot = await request("/_veryfront/unknown.js");
    assertEquals(unknownRoot.status, missing.status);
    assertEquals(unknownRoot.headers.get("cache-control"), noCache);
    assertEquals(unknownRoot.headers.get("content-type"), "text/html; charset=utf-8");
    assertStringIncludes(await unknownRoot.text(), '<h1 class="title">Not Found</h1>');
  });

  it("returns 404 for a missing chunk", async () => {
    const response = await request("/_veryfront/chunks/missing.js");
    assertEquals(response.status, 404);
    assertEquals(await response.text(), "Not Found");
  });
});
