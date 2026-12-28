import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const allowedOrigin = "https://client.example.test";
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

describe("installed HTTP application surfaces", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-surfaces-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" }, security: { cors: { origin: ["${allowedOrigin}"] } } };`,
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/pages/api/echo.ts`,
      `export function GET(ctx) { return Response.json({ method: "GET", query: ctx.query.get("q") }); }
       export async function POST(ctx) { return Response.json({ method: "POST", body: await ctx.request.text() }); }`,
    );
    await writeTextFile(
      `${projectDir}/middleware.ts`,
      `export default async function middleware(ctx, next) {
        const response = await next();
        response?.headers.set("x-installed-middleware", "applied");
        return response;
      }`,
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation,
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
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

  it("serves the fixture page as HTML with the project middleware header", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertStringIncludes(await response.text(), "Installed application home");
  });

  it("serves the fixture API GET with its query and middleware header", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/echo?q=installed`));
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(await response.json(), { method: "GET", query: "installed" });
  });

  it("echoes a POST body using the CSRF cookies issued by the page", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await page.text();
    const headers = csrfMutationHeadersFor(`${origin}/api/echo`, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin, "content-type": "text/plain" } });
    assert(headers.has("x-csrf-token"), "Page must issue a CSRF token for the mutation");
    const response = await runtime.handle(
      new Request(`${origin}/api/echo`, {
        method: "POST",
        headers,
        body: "installed body with unicode: café",
      }),
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(await response.json(), {
      method: "POST",
      body: "installed body with unicode: café",
    });
  });

  it("answers preflight with the configured CORS origin and exported methods", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/api/echo`, {
        method: "OPTIONS",
        headers: { origin: allowedOrigin, "access-control-request-method": "POST" },
      }),
    );
    assertEquals(response.status, 204);
    assertEquals(response.headers.get("access-control-allow-origin"), allowedOrigin);
    assertEquals(response.headers.get("access-control-allow-methods"), "GET, HEAD, POST, OPTIONS");
    await response.arrayBuffer();
  });

  it("rejects an aborted application request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Synthetic caller abort"));
    await assertRejects(
      () => runtime.handle(new Request(`${origin}/api/echo`, { signal: controller.signal })),
      Error,
      "Synthetic caller abort",
    );
  });

  it("settles on close, closes idempotently and rejects later requests", async () => {
    await runtime.close();
    await runtime.settled;
    await runtime.close();
    await assertRejects(
      () => runtime.handle(new Request(`${origin}/`, { headers: { accept: "text/html" } })),
      Error,
      "Installed application closed",
    );
  });
});
