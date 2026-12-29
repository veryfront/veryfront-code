import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const probeContents = "well-known probe body 7441\n";
const hiddenContents = "hidden dot file body 7441\n";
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

describe("installed HTTP application dot-named static files", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-static-dot-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    await mkdir(`${projectDir}/public/.well-known`, { recursive: true });
    await writeTextFile(`${projectDir}/public/.well-known/probe.txt`, probeContents);
    await writeTextFile(`${projectDir}/public/.hidden.txt`, hiddenContents);
    // Literal encoded names on disk: without the `%2e` rule these would be served.
    await writeTextFile(`${projectDir}/public/%2ehidden.txt`, hiddenContents);
    await writeTextFile(`${projectDir}/public/%2Ehidden.txt`, hiddenContents);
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
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  it("serves a file under public/.well-known/ with its bytes", async () => {
    const response = await runtime.handle(new Request(`${origin}/.well-known/probe.txt`));
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/plain");
    assertEquals(await response.text(), probeContents);
  });

  for (const path of ["/.hidden.txt", "/%2ehidden.txt", "/%2Ehidden.txt"]) {
    it(`answers 404 without the file content for ${path}`, async () => {
      const response = await runtime.handle(new Request(`${origin}${path}`));
      assertEquals(response.status, 404);
      const body = await response.text();
      assertEquals(body.includes(hiddenContents.trim()), false);
    });
  }
});
