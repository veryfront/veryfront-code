import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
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

for (const rscEnabled of [true, false]) {
  describe(`installed HTTP application removed Flight endpoint (RSC ${rscEnabled ? "enabled" : "disabled"})`, () => {
    let projectDir: string;
    let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

    beforeAll(async () => {
      projectDir = await makeTempDir({ prefix: "installed-http-flight-page-" });
      await mkdir(`${projectDir}/app`, { recursive: true });
      await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
      await writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `export default { fs: { type: "local" }, experimental: { rsc: ${rscEnabled} } };`,
      );
      await writeTextFile(
        `${projectDir}/app/page.tsx`,
        "export default function Page() { return <h1>Installed application</h1>; }",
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

    it("returns 410 and the removal message for GET /_veryfront/rsc/flight_page", async () => {
      const response = await runtime.handle(
        new Request(`${origin}/_veryfront/rsc/flight_page`, { method: "GET" }),
      );
      const body = await response.text();
      assertEquals(response.status, 410);
      assertEquals(body, "Flight endpoint removed. Use custom RSC endpoints.");
    });
  });
}
