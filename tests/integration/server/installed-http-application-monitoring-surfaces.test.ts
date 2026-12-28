import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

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

describe("installed HTTP application local-only monitoring surfaces", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-monitoring-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" } };`,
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
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  for (
    const [method, path] of [
      ["GET", "/_metrics"],
      ["GET", "/_debug/memory"],
      ["GET", "/_debug/memory/anything"],
      ["POST", "/_veryfront/log"],
    ]
  ) {
    it(`leaves ${method} ${path} to the installed application's unknown-path response`, async () => {
      const page = await runtime.handle(
        new Request(`${origin}/missing-page`, { headers: { accept: "text/html" } }),
      );
      assertEquals(page.status, 404);
      const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
      await page.text();
      const headers = csrfMutationHeadersFor(`${origin}${path}`, {
        cookie,
        baseURI: `${origin}/`,
        origin,
      }, { headers: { cookie, origin, accept: "application/json" } });
      if (method === "POST") {
        assert(headers.has("x-csrf-token"), "The log request must pass CSRF validation");
        headers.set("content-type", "application/json");
      }
      const init = {
        method,
        headers,
        ...(method === "POST" ? { body: JSON.stringify({ level: "info", message: "probe" }) } : {}),
      };
      const unknown = await runtime.handle(new Request(`${origin}/missing-monitoring-path`, init));
      const response = await runtime.handle(new Request(`${origin}${path}`, init));
      const unknownBody = await unknown.text();
      const body = await response.text();
      assertEquals(unknown.status, 404);
      assertEquals(unknown.headers.get("content-type"), "text/html; charset=utf-8");
      const heading = '<h1 class="title">Not Found</h1>';
      assertStringIncludes(unknownBody, heading);
      assertEquals(response.status, unknown.status);
      assertEquals(response.headers.get("content-type"), unknown.headers.get("content-type"));
      assertStringIncludes(body, "<!DOCTYPE html>");
      assertStringIncludes(body, heading);
      assertStringIncludes(body, "could not be found.");
      // Monitoring responses contain JSON metrics, heap fields or a log acknowledgement.
      assert(!/"(?:counters|profiling|memory|uptime|heapUsed|heapTotal|rss|ok)"\s*:/.test(body));
    });
  }
});
