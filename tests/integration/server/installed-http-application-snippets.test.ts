import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const snippetText = "Installed snippet fixture";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "snippet-project" },
  source: { type: "release", releaseId: "snippet-release" },
  binding: { allocationId: "allocation-one", invocationId: "invocation-one", generation: 1 },
  environmentId: "environment-one",
  configurationId: "configuration-one",
};
const configuration = {
  projectId: "snippet-project",
  projectSlug: "snippet-project",
  releaseId: "snippet-release",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application snippets", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-snippets-" });
    await mkdir(`${projectDir}/components`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/components/card.snippet.mdx`,
      `# ${snippetText}\n`,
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

  for (const path of ["/@/components/card.snippet.mdx", "/@components/card"]) {
    it(`renders the fixture snippet through ${path}`, async () => {
      const response = await runtime.handle(new Request(`${origin}${path}`));
      assertEquals(response.status, 200);
      assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
      assertStringIncludes(
        await response.text(),
        `<h1 id="installed-snippet-fixture">${snippetText}</h1>`,
      );
    });
  }

  it("returns a not-found problem for an unknown snippet", async () => {
    const response = await runtime.handle(new Request(`${origin}/@components/missing`));
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("content-type"), "application/problem+json");
    const body = await response.text();
    assert(!body.includes(snippetText));
    assertEquals(JSON.parse(body).status, 404);
  });
});
