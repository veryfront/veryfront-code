import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import {
  mkdir,
  remove,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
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

describe("installed HTTP application missing routes and methods", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-errors-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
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
    await writeTextFile(
      `${projectDir}/pages/api/echo.ts`,
      `export function GET() { return Response.json({ method: "GET" }); }`,
    );
    await writeTextFile(
      `${projectDir}/middleware.ts`,
      `export default async function middleware(ctx, next) {
        const response = await next();
        response?.headers.set("x-installed-middleware", "applied");
        return response;
      }`,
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

  it("answers an unknown page path with 404", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/missing-page`, {
        headers: { accept: "text/html" },
      }),
    );
    assertEquals(response.status, 404);
    assertEquals(
      response.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertStringIncludes(await response.text(), "<!DOCTYPE html>");
  });

  it("answers an unknown API path with 404", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/api/missing-route`),
    );
    assertEquals(response.status, 404);
    assertEquals(
      response.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(await response.text(), "Not Found");
  });

  it("answers DELETE on a GET-only API route with 405", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/missing-page`, {
        headers: { accept: "text/html" },
      }),
    );
    assertEquals(page.status, 404);
    const cookie = page.headers.getSetCookie().map((value) =>
      value.split(";", 1)[0]
    ).join("; ");
    await page.text();
    const headers = csrfMutationHeadersFor(`${origin}/api/echo`, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin } });
    assert(
      headers.has("x-csrf-token"),
      "Page must issue a CSRF token for the mutation",
    );
    const response = await runtime.handle(
      new Request(`${origin}/api/echo`, { method: "DELETE", headers }),
    );
    assertEquals(response.status, 405);
    assertEquals(
      response.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(response.headers.get("allow"), "GET");
    assertEquals(
      await response.text(),
      "Method not allowed. Allowed methods: GET",
    );
  });
});
