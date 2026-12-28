import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const agentId = "installed-guide";
const agentName = "Installed guide";
const agentDescription = "Answers questions about the installed fixture.";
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

describe("installed HTTP application public agents", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-agents-" });
    await mkdir(`${projectDir}/agents`, { recursive: true });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await writeTextFile(
      `${projectDir}/agents/${agentId}.md`,
      `---\nname: ${agentName}\ndescription: ${agentDescription}\n---\n\nAnswer fixture questions.\n`,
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

  it("lists the fixture agent through the installed application", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/agents`));
    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.agents, [{
      id: agentId,
      name: agentName,
      description: agentDescription,
    }]);
  });

  it("serves the declared name and description for the fixture agent", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/agents/${agentId}`));
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
      agent: { id: agentId, name: agentName, description: agentDescription },
    });
  });

  it("answers not found for an undeclared agent", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/agents/undeclared`));
    assertEquals(response.status, 404);
    assertEquals(await response.json(), { error: "Agent not found" });
  });
});
