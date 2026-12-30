import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const fileContents = "Hello from the installed public directory! café\n";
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

describe("installed HTTP application static files", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-static-" });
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
    await mkdir(`${projectDir}/public`, { recursive: true });
    await writeTextFile(`${projectDir}/public/hello.txt`, fileContents);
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

  it("serves public file bytes with a text content type and an ETag", async () => {
    const response = await runtime.handle(new Request(`${origin}/hello.txt`));
    assertEquals(response.status, 200);
    assertStringIncludes(
      response.headers.get("content-type") ?? "",
      "text/plain",
    );
    assert(response.headers.get("etag"), "Static file must have an ETag");
    assertEquals(await response.text(), fileContents);
  });

  it("answers a matching If-None-Match with a bodiless 304", async () => {
    const initial = await runtime.handle(new Request(`${origin}/hello.txt`));
    assertEquals(initial.status, 200);
    const etag = initial.headers.get("etag");
    assert(etag, "Static file must have an ETag");
    await initial.arrayBuffer();
    const response = await runtime.handle(
      new Request(`${origin}/hello.txt`, {
        headers: { "if-none-match": etag },
      }),
    );
    assertEquals(response.status, 304);
    assertEquals(await response.text(), "");
  });

  it("answers HEAD for a public file without a body", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/hello.txt`, { method: "HEAD" }),
    );
    assertEquals(response.status, 200);
    assertEquals(await response.text(), "");
  });

  it("answers 404 for an absent public file", async () => {
    const response = await runtime.handle(new Request(`${origin}/missing.txt`));
    assertEquals(response.status, 404);
    await response.arrayBuffer();
  });

  it("redirects GET and HEAD for /favicon.ico only when /favicon.svg exists", async () => {
    const url = `${origin}/favicon.ico`;
    const missing = await runtime.handle(new Request(url));
    assertEquals(missing.status, 404);
    assertEquals(missing.headers.get("location"), null);
    await missing.arrayBuffer();

    const svg = `${projectDir}/public/favicon.svg`;
    await writeTextFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    try {
      for (const method of ["GET", "HEAD"]) {
        const response = await runtime.handle(new Request(url, { method }));
        assertEquals(response.status, 307);
        assertEquals(response.headers.get("location"), `${origin}/favicon.svg`);
        assertEquals(
          response.headers.get("cache-control"),
          "no-cache, no-store, must-revalidate",
        );
        assertEquals(response.headers.get("pragma"), "no-cache");
        assertEquals(response.headers.get("expires"), "0");
        assertEquals(await response.text(), "");
      }
    } finally {
      await remove(svg);
    }
  });
});
