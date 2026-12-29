import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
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

describe("installed HTTP application RSC manifest", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-rsc-manifest-" });
    await mkdir(`${projectDir}/app`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" }, experimental: { rsc: true } };',
    );
    await writeTextFile(
      `${projectDir}/app/layout.tsx`,
      "export default function Layout({ children }) { return <main>{children}</main>; }",
    );
    await writeTextFile(
      `${projectDir}/app/page.tsx`,
      'import Button from "./Button.client.tsx"; export default function Page() { return <section><h1>Installed RSC page</h1><Button /></section>; }',
    );
    await writeTextFile(
      `${projectDir}/app/Button.client.tsx`,
      '"use client"; export default function Button() { return <button>Installed client button</button>; }',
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

  it("serves a manifest naming the fixture client component", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/_veryfront/rsc/manifest`, { method: "GET" }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    const manifest = await response.json();
    assertStringIncludes(
      manifest.components["app/Button.client.tsx"],
      "/_veryfront/rsc/module?rel=app%2FButton.client.tsx&v=",
    );
    assertEquals(manifest.modules.map((module: { id: string }) => module.id), [
      "app/Button.client.tsx",
    ]);
  });
});
