import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const configuration = {
  projectId: "project-generated-styles",
  projectSlug: "installed-generated-styles",
  releaseId: "release-generated-styles",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application generated stylesheet", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-generated-styles-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(`${projectDir}/globals.css`, '@import "tailwindcss";');
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      'export default function Home() { return <h1 className="text-justify">Home</h1>; }',
    );
    runtime = await withEnv(
      { PROXY_MODE: "0", VERYFRONT_RENDER_PREWARM_MAX_ROUTES: "0" },
      () =>
        createExecutorHttpApplicationRuntime({
          installation: {
            version: 1,
            mode: "http",
            root: "project",
            owner: { scopeKind: "project", projectId: configuration.projectId },
            source: { type: "release", releaseId: configuration.releaseId },
            binding: {
              allocationId: "allocation-one",
              invocationId: "invocation-one",
              generation: 1,
            },
            environmentId: configuration.environmentId,
            configurationId: configuration.configurationId,
          },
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

  it("generates the page utility and returns an empty 304 for its ETag", async () => {
    const url = "https://installed.example.test/_vf_styles/styles.css";
    const response = await runtime.handle(new Request(url));
    assertEquals(response.status, 200);
    assertMatch(response.headers.get("content-type") ?? "", /^text\/css(?:;|$)/i);
    const etag = response.headers.get("etag");
    assert(etag, "Generated stylesheet must have an ETag");
    assertMatch(await response.text(), /\.text-justify\s*\{\s*text-align:\s*justify\s*;?\s*\}/);

    const revalidated = await runtime.handle(
      new Request(url, { headers: { "If-None-Match": etag } }),
    );
    assertEquals(revalidated.status, 304);
    assertEquals(revalidated.headers.get("etag"), etag);
    assertEquals(await revalidated.text(), "");
  });
});
