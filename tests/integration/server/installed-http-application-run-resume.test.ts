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
  projectSlug: "run-resume-demo",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application run resumption", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-run-resume-" });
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

  async function resumeRun(runId: string, body: string) {
    const path = `/api/control-plane/runs/${runId}/resume`;
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: configuration.projectSlug,
      projectId: configuration.projectId,
      requestId: runId,
      requestMethod: "POST",
      requestPath: path,
      surface: "studio",
    });
    return withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem },
      () =>
        runtime.handle(
          new Request(`${origin}${path}`, {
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

  const toolResult = {
    type: "tool_result",
    toolCallId: "tool_1",
    result: { message: "tool failed" },
    isError: true,
  };

  it("returns 410 for a run that never started", async () => {
    const response = await resumeRun(crypto.randomUUID(), JSON.stringify(toolResult));
    assertEquals(response.status, 410);
    assertEquals(await response.json(), { error: "RUN_NOT_ACTIVE" });
  });

  for (
    const [reason, body] of [
      ["malformed JSON", "{"],
      ["an empty tool call ID", JSON.stringify({ ...toolResult, toolCallId: "" })],
    ] as const
  ) {
    it(`returns 400 for ${reason}`, async () => {
      const response = await resumeRun(crypto.randomUUID(), body);
      assertEquals(response.status, 400);
      assertEquals(await response.json(), { error: "Invalid resume request" });
    });
  }

  it("returns 409 when the active run has no pending tool call", async () => {
    const runId = crypto.randomUUID();
    const signal = agentRunSessionManager.startRun({ runId, threadId: crypto.randomUUID() });
    try {
      const response = await resumeRun(runId, JSON.stringify(toolResult));
      assertEquals(response.status, 409);
      assertEquals(await response.json(), { error: "TOOL_RESULT_NOT_WAITING" });
    } finally {
      agentRunSessionManager.completeRun(runId, signal);
    }
  });

  it("delivers the result, identifies a duplicate and rejects a conflicting result", async () => {
    const runId = crypto.randomUUID();
    const signal = agentRunSessionManager.startRun({ runId, threadId: crypto.randomUUID() });
    const pending = agentRunSessionManager.waitForToolResult(runId, toolResult.toolCallId);
    try {
      const body = JSON.stringify(toolResult);
      const response = await resumeRun(runId, body);
      assertEquals(response.status, 200);
      assertEquals(await response.json(), { accepted: true });
      assertEquals(await pending, { result: toolResult.result, isError: true });

      const duplicate = await resumeRun(runId, body);
      assertEquals(duplicate.status, 200);
      assertEquals(await duplicate.json(), { accepted: true, duplicate: true });

      const conflict = await resumeRun(runId, JSON.stringify({ ...toolResult, result: "changed" }));
      assertEquals(conflict.status, 409);
      assertEquals(await conflict.json(), { error: "TOOL_RESULT_CONFLICT" });
    } finally {
      agentRunSessionManager.cancelRun(runId, signal);
      await pending.catch(() => undefined);
      agentRunSessionManager.settleCancelledRun(runId, signal);
    }
  });
});
