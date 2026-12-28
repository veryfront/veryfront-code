import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { getProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";

const origin = "https://installed.example.test";
const plainUrl = `${origin}/_veryfront/hydration-runtime.js`;
const javascript = "application/javascript; charset=utf-8";
const noCache = "no-cache, no-store, must-revalidate";
const immutable = "public, max-age=31536000, immutable";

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

describe("installed HTTP application hydration runtime", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-hydration-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    runtime = await withEnv(
      { PROXY_MODE: "0" },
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

  async function getRuntimeEtag(url: string, cacheControl: string) {
    const get = await runtime.handle(new Request(url));
    assertEquals(get.status, 200);
    assertEquals(get.headers.get("content-type"), javascript);
    assertEquals(get.headers.get("cache-control"), cacheControl);
    const etag = get.headers.get("etag");
    assert(etag);
    assertMatch(etag, /^"[^"]+"$/);
    assertStringIncludes(await get.text(), "renderPage");
    return etag;
  }

  it("serves the plain runtime with the same strong ETag and cache policy on GET and HEAD", async () => {
    const etag = await getRuntimeEtag(plainUrl, noCache);
    const head = await runtime.handle(new Request(plainUrl, { method: "HEAD" }));
    assertEquals(head.status, 200);
    assertEquals(head.headers.get("content-type"), javascript);
    assertEquals(head.headers.get("cache-control"), noCache);
    assertEquals(head.headers.get("etag"), etag);
    assertEquals(await head.text(), "");
  });

  it("serves the current version immutably and returns an empty 304 for its ETag", async () => {
    const url = `${origin}${getProdHydrationModulePath()}`;
    const etag = await getRuntimeEtag(url, immutable);
    const repeat = await runtime.handle(new Request(url, { headers: { "if-none-match": etag } }));
    assertEquals(repeat.status, 304);
    assertEquals(repeat.headers.get("etag"), etag);
    assertEquals(repeat.headers.get("cache-control"), immutable);
    assertEquals(await repeat.text(), "");
  });

  it("returns a non-cacheable 404 for an unknown runtime hash", async () => {
    const hash = getProdHydrationModulePath().endsWith(".00000000.js") ? "11111111" : "00000000";
    const response = await runtime.handle(
      new Request(`${origin}/_veryfront/hydration-runtime.${hash}.js`),
    );
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("cache-control"), noCache);
    assertEquals(await response.text(), "Not Found");
  });
});
