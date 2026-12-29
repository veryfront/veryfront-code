import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { agentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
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
  projectSlug: "run-cancel-demo",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application run cancellation", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-run-cancel-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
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

  async function cancelRun(runId: string) {
    const path = `/api/control-plane/runs/${runId}`;
    const { jws, publicKeyPem } = await createControlPlaneSignature("", {
      audience: configuration.projectSlug,
      projectId: configuration.projectId,
      requestId: runId,
      requestMethod: "DELETE",
      requestPath: path,
      surface: "studio",
    });
    return withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem },
      () =>
        runtime.handle(
          new Request(`${origin}${path}`, {
            method: "DELETE",
            headers: { "x-veryfront-control-plane-jws": jws },
          }),
        ),
    );
  }

  it("returns 204 with an empty body for a signed DELETE of an unknown run", async () => {
    const response = await cancelRun(crypto.randomUUID());
    assertEquals(response.status, 204);
    assertEquals(await response.text(), "");
  });

  it("accepts a signed DELETE and aborts the active run", async () => {
    const runId = crypto.randomUUID();
    const signal = agentRunSessionManager.startRun({ runId, threadId: crypto.randomUUID() });
    try {
      assertEquals(signal.aborted, false);
      const response = await cancelRun(runId);
      assertEquals(response.status, 202);
      assertEquals(await response.json(), { accepted: true });
      assertEquals(signal.aborted, true);

      const repeated = await cancelRun(runId);
      assertEquals(repeated.status, 204);
      assertEquals(await repeated.text(), "");
    } finally {
      agentRunSessionManager.cancelRun(runId, signal);
      agentRunSessionManager.settleCancelledRun(runId, signal);
    }
  });
});
