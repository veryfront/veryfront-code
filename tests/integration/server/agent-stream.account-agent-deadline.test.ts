import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";

import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";
import {
  createAgent,
  createControlPlaneSignature,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";

const projectId = "abcdef00-1000-4000-8000-100000000005";
const sourceProjectId = projectId.toUpperCase();
const canonicalRunId = "22222222-2222-4222-8222-222222222222";

// Signed persistence is verified against the host's own environment, so the
// case runs in a child process that starts with it.
Deno.test("an admitted run cut off during discovery starts nothing afterwards", async () => {
  const child = Deno.env.get("VF_ACCOUNT_DEADLINE_CASE") !== undefined;
  const body = Deno.env.get("VF_ACCOUNT_DEADLINE_BODY") ?? createAgentStreamRequestBody({
    project: { projectId, runtimeTargetBranchName: "trunk" },
    sourceProject: {
      projectId: sourceProjectId,
      projectSlug: "test-project",
      runtimeTargetKind: "main_branch",
    },
    executionProject: {
      projectId,
      projectSlug: "test-project",
      runtimeTargetKind: "main_branch",
      runtimeTargetBranchName: "trunk",
    },
    agentSource: { type: "release", releaseId: "release-1" },
    credentials: { authToken: "execution-token" },
    platformToolDependencies: [],
    effectiveDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
    projectEventPersistence: {
      mode: "runtime-owned-v1",
      canonicalRunId,
      latestEventId: 7,
      latestExternalEventSequence: 3,
    },
  });
  if (!child) {
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
      projectId: sourceProjectId,
      audience: "test-project",
    });
    const coverageDir = Deno.env.get("DENO_COVERAGE_DIR");
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "--no-check",
        "--allow-all",
        "--config",
        "deno.json",
        ...(coverageDir ? [`--coverage=${coverageDir}`, "--coverage-raw-data-only"] : []),
        new URL(import.meta.url).pathname,
      ],
      env: {
        DENO_TESTING: "0",
        NODE_ENV: "production",
        VERYFRONT_API_URL: "https://8.8.8.8",
        VERYFRONT_API_BASE_URL: "https://8.8.8.8",
        CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
        VF_ACCOUNT_DEADLINE_CASE: "1",
        VF_ACCOUNT_DEADLINE_BODY: body,
        VF_ACCOUNT_DEADLINE_JWS: jws,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      output.code,
      0,
      new TextDecoder().decode(output.stdout) + new TextDecoder().decode(output.stderr),
    );
    return;
  }
  const request = new AbortController();
  const entered = Promise.withResolvers<(() => Promise<void>) | undefined>();
  const resume = Promise.withResolvers<void>();
  const sessionManager = new AgentRunSessionManager();
  let claims = 0;
  let runtimes = 0;
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    claimRunAdmission: () => {
      claims += 1;
      return Promise.resolve();
    },
    ensureProjectDiscovery: async (_ctx, assertCurrent) => {
      entered.resolve(assertCurrent);
      // A module that is already evaluating ignores cancellation.
      await resume.promise;
      return createEmptyDiscoveryResult();
    },
    getAgent: () => createAgent("assistant-1"),
    getAllAgentIds: () => ["assistant-1"],
    sessionManager,
    createRuntime: () => {
      runtimes += 1;
      return { stream: () => Promise.resolve(new ReadableStream<Uint8Array>()) };
    },
  });
  const pending = handler.handle(
    sealIngressCredentials(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "x-veryfront-control-plane-jws": Deno.env.get("VF_ACCOUNT_DEADLINE_JWS")!,
          "x-veryfront-run-terminal-token": "terminal-token",
          "x-veryfront-run-event-token": "writer-only-token",
          "x-veryfront-source-token": "source-read-token",
        },
        body,
        signal: request.signal,
      }),
    ),
    {
      ...createSourceCapableAgentStreamContext(
        Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY")!,
      ),
      projectId: sourceProjectId,
      projectSlug: "test-project",
      allowHostProjectCodeExecution: true,
      dedicatedProjectId: projectId,
    },
  );
  const first = await Promise.race([
    entered.promise.then((assertCurrent) => ({ assertCurrent })),
    pending.then(async (result) => ({ early: await result.response?.text() })),
  ]);
  // The same project in another letter case needs no inference credential.
  assertEquals("early" in first ? first.early : undefined, undefined);
  assertEquals(claims, 1);
  request.abort();
  const result = await pending;
  assertEquals(result.response?.status, 503);
  // Discovery checks this before every later import and registry commit.
  await assertRejects(() => ("assertCurrent" in first ? first.assertCurrent : undefined)!());
  resume.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertEquals(runtimes, 0);
  assertEquals(sessionManager.getRunStatus("run_1"), null);
});
