import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { createApplicationRequestHeaders } from "#veryfront/security/http/application-request.ts";
import { mkdir, readTextFile, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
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

describe("installed HTTP application middleware", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-middleware-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    // Both the redirect and its destination match this page.
    await writeTextFile(
      `${projectDir}/pages/[slug].tsx`,
      "export default function Page() { return <h1>Installed page</h1>; }",
    );
    const calls = `${projectDir}/api-calls.txt`;
    await writeTextFile(calls, "");
    await writeTextFile(
      `${projectDir}/pages/api/probe.ts`,
      `import { appendFileSync } from "node:fs";
       export function GET() {
         appendFileSync(${JSON.stringify(calls)}, "GET");
         return new Response("Route answer");
       }`,
    );
    await writeTextFile(
      `${projectDir}/middleware.ts`,
      `export default function middleware(ctx, next) {
        const url = new URL(ctx.request.url);
        if (url.pathname === "/old") {
          return new Response(null, { status: 307, headers: { Location: "/current" } });
        }
        if (url.pathname === "/api/probe" && !url.searchParams.has("control")) {
          return new Response("Middleware answer", { status: 202 });
        }
        return next();
      }`,
    );
    // This fixture has one page. Background route probes can outlive its temporary directory.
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

  it("redirects a page request without returning the page body", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/old`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 307);
    assertEquals(response.headers.get("location"), "/current");
    assertEquals(await response.text(), "");
  });

  it("answers an API request without running the route handler", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/probe`));
    assertEquals(response.status, 202);
    assertEquals(await response.text(), "Middleware answer");
    assertEquals(await readTextFile(`${projectDir}/api-calls.txt`), "");

    // Confirm the same route is reachable and records a call when middleware delegates.
    const control = await runtime.handle(new Request(`${origin}/api/probe?control`));
    assertEquals(control.status, 200);
    assertEquals(await control.text(), "Route answer");
    assertEquals(await readTextFile(`${projectDir}/api-calls.txt`), "GET");
  });

  it("passes the destination through to the page", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/current`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "Installed page");
  });

  it("answers a click with the page's data or the redirect", async () => {
    const open = (path: string) => {
      // The project's server gets the headers that an application may see.
      const headers = createApplicationRequestHeaders(
        new Headers({ "x-vf-page-data": "page-address", "x-veryfront-navigation": "spa" }),
      );
      return runtime.handle(new Request(`${origin}${path}?__vf_page_data=1`, { headers }));
    };
    const moved = await open("/old");
    assertEquals(moved.status, 200);
    assertEquals(await moved.json(), { redirect: { destination: "/current", permanent: false } });
    const current = await open("/current");
    assertEquals([current.status, (await current.json()).slug], [200, "current"]);
    assertEquals(current.headers.get("cache-control"), "private, no-store");
  });
});
