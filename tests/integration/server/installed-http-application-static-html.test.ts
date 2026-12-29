import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const script = "window.fromPublic = true;";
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

describe("installed HTTP application static HTML", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-static-html-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    // Declare scriptSrc so the nonce appears in the enforced policy.
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" }, security: { csp: { scriptSrc: [] } } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    await mkdir(`${projectDir}/public`, { recursive: true });
    await writeTextFile(
      `${projectDir}/public/page.html`,
      `<!doctype html><script>${script}</script>`,
    );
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

  async function getPage() {
    const response = await runtime.handle(new Request(`${origin}/page.html`));
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type")?.split(";")[0], "text/html");

    const csp = response.headers.get("content-security-policy") ?? "";
    const nonce = /(?:^|;)\s*script-src\s+[^;]*'nonce-([^']+)'/.exec(csp)?.[1];
    assert(nonce, "Expected a nonce in the script-src directive");
    assertStringIncludes(await response.text(), `<script nonce="${nonce}">${script}</script>`);

    const etag = response.headers.get("etag");
    assert(etag, "Expected an ETag for the HTML response");
    return { nonce, etag };
  }

  it("serves the inline script with a fresh CSP nonce and ETag on each GET", async () => {
    const first = await getPage();
    const second = await getPage();
    assertNotEquals(second.nonce, first.nonce);
    assertNotEquals(second.etag, first.etag);
  });
});
