import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { setServerInitialized } from "#veryfront/server/handlers/monitoring/health.handler.ts";
import { RUNTIME_VERSION } from "#veryfront/utils/version.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  getProjectReact,
  getReactDOMServer,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

// Deno's browser renderer owns a process-lifetime MessageChannel. Node must
// load its renderer inside the fixture's environment, alongside its JSX runtime.
if (isDeno) await Promise.all([getProjectReact(), getReactDOMServer()]);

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

describe("installed HTTP application health checks", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-health-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    // Exercise both exact public file collisions and a dynamic page on a nearby URL.
    await mkdir(`${projectDir}/public`);
    for (const name of ["healthz", "readyz", "_health"]) {
      await writeTextFile(`${projectDir}/public/${name}`, "Project file");
    }
    await writeTextFile(
      `${projectDir}/pages/[slug].tsx`,
      "export default function Page() { return <h1>Project health page</h1>; }",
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
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  function get(path: string) {
    return runtime.handle(new Request(origin + path, { headers: { accept: "text/html" } }));
  }

  function preflight(path: string) {
    return new Request(origin + path, {
      method: "OPTIONS",
      headers: {
        origin: "https://browser.example.test",
        "access-control-request-method": "GET",
      },
    });
  }

  async function assertMonitoringPreflight(response: Response) {
    assertEquals(response.status, 204);
    assertEquals(response.headers.get("allow"), "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    // The fixture uses the default CORS policy: public preflight does not
    // grant browser access to a cross-origin caller.
    for (
      const header of [
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-allow-credentials",
        "access-control-max-age",
      ]
    ) {
      assertEquals(response.headers.get(header), null, header);
    }
    assertEquals(await response.text(), "");
  }

  it("serves public monitoring preflights through the installed application", async () => {
    for (const path of ["/healthz", "/readyz", "/_health"]) {
      await assertMonitoringPreflight(await runtime.handle(preflight(path)));
    }
  });

  it("answers the readiness preflight while the managed broker is not ready", async () => {
    // Managed brokers belong to proxy hosts, never to installed applications.
    const { createVeryfrontHandler } = await import("#veryfront/server/runtime-handler/index.ts");
    let readinessCalls = 0;
    const unused = {
      handle: () => {
        throw new Error("Monitoring must not invoke a managed operation");
      },
    };
    const handler = createVeryfrontHandler(projectDir, createMockAdapter(), {
      projectDir,
      config: { fs: { veryfront: { proxyMode: true } } },
      managedAgents: {
        handlers: {
          signedStream: unused,
          durableStart: unused,
          agUi: unused,
          cancel: unused,
          resume: unused,
        },
        readiness: () => {
          readinessCalls++;
          return false;
        },
      },
    });
    setServerInitialized(true);
    try {
      const notReady = await handler(new Request(origin + "/readyz"));
      assertEquals(notReady.status, 503);
      assertEquals(await notReady.text(), "not-ready");
      assertEquals(readinessCalls, 1);

      await assertMonitoringPreflight(await handler(preflight("/readyz")));
      assertEquals(readinessCalls, 1, "Preflight must not consult managed readiness");
    } finally {
      setServerInitialized(false);
      await handler.close();
    }
  });

  it("renders a nearby project page that shares the liveness prefix", async () => {
    const response = await get("/healthz-info");
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "Project health page");
  });

  it("serves the liveness document ahead of the project page at /healthz", async () => {
    const response = await get("/healthz");
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    assertEquals(await response.json(), { service: "veryfront-server", status: "ok" });
  });

  it("serves plain text at /readyz before and after server initialization", async () => {
    // The installed runtime does not start the production server listener.
    const pending = await get("/readyz");
    assertEquals(pending.status, 503);
    assertStringIncludes(pending.headers.get("content-type") ?? "", "text/plain");
    assertEquals(await pending.text(), "not-ready");

    setServerInitialized(true);
    try {
      const ready = await get("/readyz");
      assertEquals(ready.status, 200);
      assertStringIncludes(ready.headers.get("content-type") ?? "", "text/plain");
      assertEquals(await ready.text(), "ready");
    } finally {
      setServerInitialized(false);
    }
  });

  it("serves runtime diagnostics ahead of the project page at /_health", async () => {
    const response = await get("/_health");
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    const body = await response.json() as Record<string, unknown>;
    assert(typeof body.timestamp === "string");
    assertEquals(body, {
      service: "veryfront-server",
      status: "ok",
      timestamp: new Date(body.timestamp).toISOString(),
      mode: "static+ssr",
      version: RUNTIME_VERSION,
      capabilities: ["dependency-artifact-build-v1", "run-schema-snapshot-v1"],
      tracing: { enabled: false, degraded: false },
    });
  });
});
