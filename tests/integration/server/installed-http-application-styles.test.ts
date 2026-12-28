import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  getProjectReact,
  getReactDOMServer,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

// Initialize Deno's process-lifetime renderer before test resource tracking starts.
if (isDeno) await Promise.all([getProjectReact(), getReactDOMServer()]);

const origin = "https://installed.example.test";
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

describe("installed HTTP application stylesheets", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-styles-" });
    await mkdir(`${projectDir}/pages`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" }, styles: { stylesheet: "globals.css" } };',
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1 className='flex'>Installed stylesheet page</h1>; }",
    );
    await writeTextFile(`${projectDir}/globals.css`, ".flex { display: flex; }");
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
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  it("serves the rendered page's stylesheet for GET and HEAD", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(page.status, 200);
    const html = await page.text();
    assertStringIncludes(html, "Installed stylesheet page");
    const link = html.match(/<link\b[^>]*rel="stylesheet"[^>]*>/);
    assert(link, "Rendered page must link its stylesheet");
    const href = link[0].match(/\bhref="([^"]+)"/)?.[1];
    assert(href, "Stylesheet link must have an href");
    const stylesheet = new URL(href, origin);
    assertEquals(stylesheet.origin, origin);
    assert(/^\/_vf\/css\/[a-f0-9]{64}\.css$/.test(stylesheet.pathname));

    const response = await runtime.handle(new Request(stylesheet));
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/css");
    const css = await response.text();
    assertStringIncludes(css, ".flex");

    const head = await runtime.handle(new Request(stylesheet, { method: "HEAD" }));
    assertEquals(head.status, 200);
    assertStringIncludes(head.headers.get("content-type") ?? "", "text/css");
    assertEquals(await head.text(), "");
  });

  it("answers 404 for a well-formed unknown stylesheet hash", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/_vf/css/${"0".repeat(64)}.css`),
    );
    assertEquals(response.status, 404);
    await response.arrayBuffer();
  });
});
