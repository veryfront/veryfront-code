import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { generateCsrfToken } from "#veryfront/security/csrf/index.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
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

describe("installed HTTP application framework library modules", () => {
  const moduleBody = 'export const fixture = "Installed framework library module";\n';
  const moduleUrl = `${origin}/_veryfront/lib/markdown.js`;
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-lib-modules-" });
    await mkdir(`${projectDir}/node_modules/veryfront/esm/src/markdown`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" }, client: { moduleResolution: "self-hosted" } };',
    );
    await writeTextFile(
      `${projectDir}/node_modules/veryfront/esm/src/markdown/index.js`,
      moduleBody,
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

  it("serves an allowed installed library module for GET and HEAD", async () => {
    const response = await runtime.handle(new Request(moduleUrl));
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "application/javascript; charset=utf-8");
    assertEquals(await response.text(), moduleBody);
    const etag = response.headers.get("etag");
    assert(etag, "GET must serve an ETag");

    const head = await runtime.handle(new Request(moduleUrl, { method: "HEAD" }));
    assertEquals(head.status, 200);
    assertEquals(head.headers.get("content-type"), response.headers.get("content-type"));
    assertEquals(head.headers.get("etag"), etag);
    assertEquals(await head.text(), "");
  });

  it("answers a matching If-None-Match with an empty 304 response", async () => {
    const response = await runtime.handle(new Request(moduleUrl));
    assertEquals(response.status, 200);
    const etag = response.headers.get("etag");
    assert(etag, "GET must serve an ETag for conditional requests");
    await response.arrayBuffer();

    const cached = await runtime.handle(
      new Request(moduleUrl, { headers: { "If-None-Match": etag } }),
    );
    assertEquals(cached.status, 304);
    assertEquals(cached.headers.get("etag"), etag);
    assertEquals(await cached.text(), "");
  });

  it("rejects POST to the library namespace", async () => {
    // Library GETs do not issue document cookies. Supply a valid double-submit pair.
    const { token, setCookie } = generateCsrfToken();
    const headers = {
      origin,
      cookie: setCookie.slice(0, setCookie.indexOf(";")),
      "x-csrf-token": token,
    };
    const response = await runtime.handle(
      new Request(moduleUrl, { method: "POST", headers }),
    );
    assertEquals(response.status, 405);
    assertEquals(response.headers.get("allow"), "GET, HEAD");
    assertEquals(await response.text(), "Method not allowed");
  });

  it("returns the library not-found answer for a module outside the allow list", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/_veryfront/lib/not-allowed.js`),
    );
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assertEquals(await response.text(), "Module not found");
  });
});
