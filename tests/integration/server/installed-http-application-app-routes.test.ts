import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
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

describe("installed HTTP application App Router route handlers", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-app-routes-" });
    await mkdir(`${projectDir}/app/api/hello`, { recursive: true });
    await mkdir(`${projectDir}/app/api/items/[id]`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" } };`,
    );
    await writeTextFile(
      `${projectDir}/app/api/hello/route.ts`,
      'export function GET() { return Response.json({ message: "hello" }); }',
    );
    await writeTextFile(
      `${projectDir}/app/api/items/[id]/route.ts`,
      "export function GET(_request, { params }) { return Response.json({ id: params.id }); }",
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

  it("serves JSON from a static GET handler", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/hello`));
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { message: "hello" });
  });

  it("passes the item id from the path to the dynamic GET handler", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/items/item-42`));
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { id: "item-42" });
  });

  it("answers DELETE on a GET-only API route with 405", async () => {
    const url = `${origin}/api/hello`;
    const initial = await runtime.handle(
      new Request(url, {
        headers: { accept: "text/html" },
      }),
    );
    const cookie = initial.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await initial.text();
    const headers = csrfMutationHeadersFor(url, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin } });
    assert(
      headers.has("x-csrf-token"),
      "GET must issue a CSRF token for the mutation",
    );
    const response = await runtime.handle(
      new Request(url, { method: "DELETE", headers }),
    );
    assertEquals(response.status, 405);
    assertEquals(response.headers.get("allow"), "GET");
    await response.text();
  });
});
