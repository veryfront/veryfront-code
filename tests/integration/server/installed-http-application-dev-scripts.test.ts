import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { toBase64Url } from "#veryfront/utils/path-utils.ts";

const fileMarker = "installed-project-source-marker";
const filePath = "src/example.ts";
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

describe("installed HTTP application development endpoints", () => {
  let projectDir: string;
  let missing: Awaited<ReturnType<typeof get>>;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-dev-scripts-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    await mkdir(`${projectDir}/src`, { recursive: true });
    await writeTextFile(`${projectDir}/${filePath}`, `export default "${fileMarker}";`);
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Home</h1>; }",
    );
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
    missing = await get("unknown.js");
    assertEquals(missing.status, 404);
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

  async function get(path: string) {
    const response = await runtime.handle(new Request(`${origin}/_veryfront/${path}`));
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: await response.text(),
    };
  }

  function withoutNonce(body: string) {
    return body.replaceAll(/nonce="[^"]+"/g, 'nonce=""');
  }

  function assertUnknownScript(path: string, response: typeof missing) {
    assertEquals(response.status, missing.status);
    assertEquals(response.contentType, missing.contentType);
    // Each fallback page names the requested path and has its own CSP nonce.
    const expected = missing.body.replaceAll("/_veryfront/unknown.js", `/_veryfront/${path}`);
    assertEquals(withoutNonce(response.body), withoutNonce(expected));
  }

  for (const script of ["error-overlay.js", "hmr.js", "preview-hmr.js"]) {
    it(`treats ${script} as an unknown script`, async () => {
      assertUnknownScript(script, await get(script));
    });
  }

  it("treats a dev file request as unknown and keeps the project source private", async () => {
    const path = `fs/${toBase64Url(filePath)}.js`;
    const response = await get(path);
    assertEquals(response.body.includes(fileMarker), false);
    assertUnknownScript(path, response);
  });
});
