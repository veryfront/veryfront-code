import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const capabilitiesPath = "/api/control-plane/runtime/capabilities";
// The /api/ tree is reserved for API modules. One extra letter makes this a page route.
const pagePath = "/apis/control-plane/runtime/capabilities";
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
  projectSlug: "capabilities-demo",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application runtime capabilities", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-capabilities-" });
    await mkdir(`${projectDir}/pages/apis/control-plane/runtime`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/pages${pagePath}.tsx`,
      "export default function Guide() { return <h1>Installed capabilities guide</h1>; }",
    );
    // Keep background route discovery from racing removal of the single-page fixture.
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

  it("returns the installed project's capabilities on a signed POST", async () => {
    const { projectId, projectSlug } = configuration;
    const requestId = "capabilities-one";
    const body = JSON.stringify({ projectId, requestId, surface: "studio" });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: projectSlug,
      projectId,
      requestId,
      requestMethod: "POST",
      requestPath: capabilitiesPath,
    });
    const request = new Request(`${origin}${capabilitiesPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veryfront-control-plane-jws": jws,
      },
      body,
    });
    const response = await withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem },
      () => runtime.handle(request),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    assertEquals(await response.json(), {
      project_id: projectId,
      capabilities: { account_agent_publications: { version: 1 } },
    });
  });

  it("renders the fixture page one character away from the capabilities path", async () => {
    const response = await runtime.handle(
      new Request(`${origin}${pagePath}`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await response.text(), "Installed capabilities guide");
  });
});
