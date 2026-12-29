import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import type { RuntimeAgentListResponse } from "#veryfront/channels/control-plane.ts";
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
  const { projectId, projectSlug, releaseId } = configuration;
  const requestId = "discovery-request";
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
    // Display names sort in the opposite order to the agent IDs.
    await writeTextFile(
      `${projectDir}/agents/support.md`,
      "---\nname: Assistant\n---\nAnswer support questions.",
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation: {
          version: 1,
          mode: "http",
          root: "project",
          owner: { scopeKind: "project", projectId },
          source: { type: "release", releaseId },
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

  async function postAgentsList(body: string) {
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: projectSlug,
      projectId,
      requestId,
      requestPath: url.pathname,
    });
    return withEnv(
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
  }

  it("lists the installed release's agents by name and reports discovery timing", async () => {
    const response = await postAgentsList(
      JSON.stringify({ requestId, projectId, surface: "studio" }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "application/json");
    assertMatch(
      response.headers.get("Server-Timing") ?? "",
      /(?:^|,\s*)discovery;dur=\d+\.\d{2}(?:,|$)/,
    );
    const result: RuntimeAgentListResponse = await response.json();
    assertEquals(Object.keys(result).sort(), ["agent_sharing_manifest", "agents"]);
    assertEquals(
      result.agents.map(({ id, name }) => ({ id, name })),
      [{ id: "support", name: "Assistant" }, { id: "guide", name: "Guide" }],
    );
    assertEquals(result.agent_sharing_manifest, {
      version: 1,
      project_id: projectId,
      release_id: releaseId,
      agents: [
        { id: "guide", source_path: "agents/guide.md", visibility: null, listed: true },
        { id: "support", source_path: "agents/support.md", visibility: null, listed: true },
      ],
    });
  });

  for (
    const [reason, body] of [
      ["malformed JSON", "{"],
      ["missing surface", JSON.stringify({ requestId, projectId })],
    ] as const
  ) {
    it(`rejects a signed agents list request with ${reason}`, async () => {
      const response = await postAgentsList(body);
      assertEquals(response.status, 400);
      assertEquals(await response.json(), { error: "Invalid internal agents request" });
    });
  }

  it("refuses GET on the discovery route", async () => {
    const response = await runtime.handle(new Request(url));
    await response.arrayBuffer();
    assertEquals(response.status, 404);
  });
});
