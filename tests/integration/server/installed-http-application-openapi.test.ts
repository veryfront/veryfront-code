import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { exists, mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";

const origin = "https://installed.example.test";
const paths = ["/_openapi.json", "/_openapi.yaml"];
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

for (const enabled of [true, false]) {
  describe(`installed HTTP application OpenAPI (enabled: ${enabled})`, () => {
    let projectDir: string;
    let marker: string;
    let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

    beforeAll(async () => {
      projectDir = await makeTempDir({ prefix: "installed-http-openapi-" });
      marker = `${projectDir}/route-evaluated`;
      await mkdir(`${projectDir}/pages/api`, { recursive: true });
      await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
      await writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `export default { fs: { type: "local" }, openapi: { enabled: ${enabled} } };`,
      );
      await writeTextFile(
        `${projectDir}/pages/api/example.ts`,
        `import { writeFileSync } from "node:fs";
         writeFileSync(${JSON.stringify(marker)}, "evaluated");
         export function GET() { return Response.json({ ok: true }); }`,
      );
      runtime = await withEnv({ PROXY_MODE: "0" }, () =>
        createExecutorHttpApplicationRuntime({
          installation,
          configuration,
          projectDir,
          signal: new AbortController().signal,
        }));
      assertEquals(await exists(marker), false);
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

    for (const path of paths) {
      it(`${enabled ? "refuses" : "falls through for"} ${path} without evaluating route code`, async () => {
        const response = await runtime.handle(new Request(`${origin}${path}`));
        assertEquals(response.status, enabled ? 503 : 404);
        assertEquals(
          response.headers.get("content-type"),
          enabled ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
        );
        assertEquals(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
        if (enabled) {
          // Both document paths return the same JSON refusal, including YAML.
          assertEquals(await response.json(), {
            error: "Isolated OpenAPI generation is unavailable",
          });
        } else {
          assertStringIncludes(await response.text(), "Not Found");
        }
        assertEquals(await exists(marker), false);
      });
    }
  });
}
