import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const configuration = {
  projectId: "project-discovery-id",
  projectSlug: "installed-discovery",
  releaseId: "release-discovery",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};
const url = new URL("https://other.example.test/api/control-plane/agents/list");

describe("installed HTTP application project discovery", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-discovery-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await mkdir(`${projectDir}/agents`);
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/agents/guide.md`,
      "---\nname: Guide\n---\nGuide visitors.",
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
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

  it("discovers only the installed project's release and agent", async () => {
    const { projectId, projectSlug, releaseId } = configuration;
    const requestId = "discovery-request";
    const body = JSON.stringify({ requestId, projectId, surface: "studio" });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: projectSlug,
      projectId,
      requestId,
      requestPath: url.pathname,
    });
    const response = await withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem },
      () =>
        runtime.handle(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
            body,
          }),
        ),
    );
    const result = await response.json();
    assertEquals(response.status, 200);
    assertEquals(Object.keys(result).sort(), ["agent_sharing_manifest", "agents"]);
    assertEquals(result.agent_sharing_manifest, {
      version: 1,
      project_id: projectId,
      release_id: releaseId,
      agents: [{ id: "guide", source_path: "agents/guide.md", visibility: null, listed: true }],
    });
    assertEquals(result.agents.map((agent: { id: string }) => agent.id), ["guide"]);
  });

  it("refuses GET on the discovery route", async () => {
    const response = await runtime.handle(new Request(url));
    await response.arrayBuffer();
    assertEquals(response.status, 404);
  });
});
