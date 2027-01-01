import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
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

describe("installed HTTP application RSC surfaces", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-rsc-" });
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
      '"use client"; import { useState } from "react"; export default function Button() { const [label] = useState("Installed client button"); return <button>{label}</button>; }',
    );
    await mkdir(`${projectDir}/app/moved`, { recursive: true });
    await writeTextFile(
      `${projectDir}/app/moved/page.tsx`,
      'import { redirect } from "veryfront"; export default function Page() { throw redirect("/?from=moved"); }',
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

  it("serves the App Router page as server-rendered HTML", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    const html = await response.text();
    assertStringIncludes(html, "Installed RSC page");
    assertStringIncludes(html, "Installed client button");
  });

  it("serves an empty redirect response when an App Router page redirects during render", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/moved`, {
        headers: { accept: "text/html" },
        redirect: "manual",
      }),
    );
    assertEquals(response.status, 302);
    assertEquals(response.headers.get("location"), "/?from=moved");
    assertEquals(await response.text(), "");
  });

  it("serves the RSC page bootstrap pointing to its render payload", async () => {
    const response = await runtime.handle(new Request(`${origin}/_veryfront/rsc/page/`));
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    const html = await response.text();
    assertStringIncludes(html, '<div id="rsc-root"></div>');
    assertStringIncludes(html, 'const renderUrl = "/_veryfront/rsc/render"');
    assertStringIncludes(html, "/_veryfront/rsc/client.js?hydrate=1");
  });

  it("serves the RSC render payload with the page text", async () => {
    const response = await runtime.handle(new Request(`${origin}/_veryfront/rsc/render/`));
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    const payload = await response.json();
    assertStringIncludes(payload.html, "Installed RSC page");
    const references = Object.values(payload.clientRefs) as string[];
    assertEquals(references.length, 1);
    assertEquals(references[0], "/_vf_modules/app/Button.client.tsx.js?vf_source=exact#default");
    assertStringIncludes(payload.html, "data-client-ref=");
    assertEquals(payload.html.includes("Installed client button"), false);
  });

  it("returns not found for an unknown RSC endpoint", async () => {
    const response = await runtime.handle(new Request(`${origin}/_veryfront/rsc/unknown`));
    assertEquals(response.status, 404);
    await response.text();
  });

  it("settles on close, closes idempotently and rejects later requests", async () => {
    await runtime.close();
    await runtime.settled;
    await runtime.close();
    await assertRejects(
      () => runtime.handle(new Request(`${origin}/`, { headers: { accept: "text/html" } })),
      Error,
      "Installed application closed",
    );
  });
});
