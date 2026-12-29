import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";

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

async function getDocs(openapi: { title: string } | { docs: false }) {
  const projectDir = await makeTempDir({ prefix: "installed-http-openapi-docs-" });
  try {
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" }, openapi: ${JSON.stringify(openapi)} };`,
    );
    await writeTextFile(
      `${projectDir}/pages/api/example.ts`,
      "export function GET() { return Response.json({ ok: true }); }",
    );
    const runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation,
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
    try {
      const response = await runtime.handle(new Request(`${origin}/_docs`));
      return { status: response.status, headers: response.headers, body: await response.text() };
    } finally {
      await runtime.close();
    }
  } finally {
    try {
      const { projectIsolation } = await import(
        "#veryfront/server/runtime-handler/project-isolation.ts"
      );
      projectIsolation.shutdown();
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
    } finally {
      await remove(projectDir, { recursive: true });
    }
  }
}

describe("installed HTTP application OpenAPI docs", () => {
  it("refuses GET /_docs when isolated OpenAPI generation is unavailable", async () => {
    const { status, headers, body } = await getDocs({ title: "Orders & <Returns>" });
    assertEquals(status, 503);
    assertEquals(headers.get("content-type"), "application/json; charset=utf-8");
    assertEquals(headers.get("cache-control"), "no-cache, no-store, must-revalidate");
    assertEquals(JSON.parse(body), { error: "Isolated OpenAPI generation is unavailable" });
    assertEquals(body.includes('data-url="/_openapi.json"'), false);
  });

  it("falls through to the not-found page for GET /_docs when docs are disabled", async () => {
    const { status, headers, body } = await getDocs({ docs: false });
    assertEquals(status, 404);
    assertEquals(headers.get("content-type"), "text/html; charset=utf-8");
    assertEquals(headers.get("cache-control"), "no-cache, no-store, must-revalidate");
    assertStringIncludes(body, "Not Found");
  });
});
