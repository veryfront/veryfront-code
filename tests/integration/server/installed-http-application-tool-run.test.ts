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
const toolRunPath = "/api/control-plane/tools/run";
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
  projectSlug: "tool-run-demo",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application direct tool run", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-tool-run-" });
    await mkdir(`${projectDir}/tools`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/tools/echo.ts`,
      `export default {
        id: "echo",
        description: "Echo the fixture input",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
        execute: (input) => ({ value: input.value }),
      };`,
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

  async function post(body: string) {
    const { projectId, projectSlug } = configuration;
    const requestId = "tool-run-one";
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: projectSlug,
      projectId,
      requestId,
      requestMethod: "POST",
      requestPath: toolRunPath,
    });
    return await withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem },
      () =>
        runtime.handle(
          new Request(`${origin}${toolRunPath}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          }),
        ),
    );
  }

  function payload(toolId: string) {
    return JSON.stringify({
      projectId: configuration.projectId,
      requestId: "tool-run-one",
      surface: "studio",
      toolId,
      arguments: { value: "fixture input" },
      userId: "fixture-viewer",
    });
  }

  it("runs a declared tool through the installed application", async () => {
    const response = await post(payload("echo"));
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    assertEquals(await response.json(), {
      content: [{ type: "text", text: '{"value":"fixture input"}' }],
      structuredContent: { value: "fixture input" },
      isError: false,
    });
  });

  it("answers not found for an unknown tool", async () => {
    const response = await post(payload("unknown-tool"));
    assertEquals(response.status, 404);
    assertEquals(await response.json(), { error: "Tool not found" });
  });

  it("rejects a malformed signed body", async () => {
    const response = await post("{");
    assertEquals(response.status, 400);
    assertEquals(await response.json(), { error: "Invalid tool run request" });
  });

  it("answers not found for GET on the tool run path", async () => {
    const response = await runtime.handle(new Request(`${origin}${toolRunPath}`));
    await response.arrayBuffer();
    assertEquals(response.status, 404);
  });
});
