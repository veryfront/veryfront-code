import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  AgentRunSessionManager,
  type RunServingIdentity,
} from "#veryfront/internal-agents/session-manager.ts";
import { INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES } from "#veryfront/internal-agents/request-body.ts";
import { RouteRegistry } from "#veryfront/routing/registry/index.ts";
import { AgentRunResumeHandler } from "./agent-run-resume.handler.ts";
import {
  createControlPlaneSignature as createTestControlPlaneSignature,
  createCtx,
  createCtxWithUnreadableProject,
  stubApplicationErrorReporter,
  withRecordedActiveSpan,
} from "./internal-agent-run.test-helpers.ts";

function createControlPlaneSignature(
  body: string,
  overrides: Parameters<typeof createTestControlPlaneSignature>[1] = {},
): ReturnType<typeof createTestControlPlaneSignature> {
  return createTestControlPlaneSignature(body, {
    requestMethod: "POST",
    requestPath: "/api/control-plane/runs/run_1/resume",
    ...overrides,
  });
}

describe("server/handlers/request/agent-run-resume.handler", () => {
  it("accepts a signed tool result for a waiting run", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), { accepted: true });
    assertEquals(await pending, { result: { ok: true }, isError: false });
  });

  it("resumes a waiting run without opening the project filesystem", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const { ctx, projectContexts } = createCtxWithUnreadableProject(publicKeyPem);
    const result = await new AgentRunResumeHandler(sessionManager).handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
        body,
      }),
      ctx,
    );
    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), { accepted: true });
    assertEquals(await pending, { result: { ok: true }, isError: false });
    assertEquals(projectContexts, []);
  });

  it("refuses an unsigned resume before touching the run or the project", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    let delivered = false;
    const pending = sessionManager.waitForToolResult("run_1", "tool_1").then(() => {
      delivered = true;
    }, () => {});
    const { publicKeyPem } = await createControlPlaneSignature("{}", { requestId: "run_1" });
    const { ctx, projectContexts } = createCtxWithUnreadableProject(publicKeyPem);
    const result = await new AgentRunResumeHandler(sessionManager).handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "tool_result", toolCallId: "tool_1", result: { ok: true } }),
      }),
      ctx,
    );
    assertExists(result.response);
    assertEquals(result.response.status, 401);
    await Promise.resolve();
    assertEquals(delivered, false);
    assertEquals(projectContexts, []);
    sessionManager.cancelRun("run_1");
    await pending;
  });

  it("accepts the public control-plane resume route", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await pending, { result: { ok: true }, isError: false });
  });

  it("returns duplicate=true for a repeated identical tool result", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");
    sessionManager.submitToolResult("run_1", { toolCallId: "tool_1", result: { ok: true } });
    await pending;

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), { accepted: true, duplicate: true });
  });

  it("rejects oversized resume payloads before parsing", async () => {
    const handler = new AgentRunResumeHandler(new AgentRunSessionManager());
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: "x".repeat(INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES + 1024),
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 413);
    assertEquals(await result.response.json(), { error: "Payload too large" });
  });

  it("returns 400 for malformed resume payloads", async () => {
    const handler = new AgentRunResumeHandler(new AgentRunSessionManager());
    const body = '{"type":"tool_result"';
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(await result.response.json(), { error: "Invalid resume request" });
  });

  it("returns 409 for conflicting duplicate tool results", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");
    sessionManager.submitToolResult("run_1", { toolCallId: "tool_1", result: { ok: true } });
    await pending;

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: false },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 409);
    assertEquals(await result.response.json(), { error: "TOOL_RESULT_CONFLICT" });
  });

  it("accepts a tool result before the runtime registers the wait", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    sessionManager.prepareForToolResult("run_1", "tool_1");

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), { accepted: true });
    assertEquals(await sessionManager.waitForToolResult("run_1", "tool_1"), {
      result: { ok: true },
      isError: false,
    });
    sessionManager.completeRun("run_1");
  });

  it("returns 409 when a different tool call is submitted while another wait is active", async () => {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForToolResult("run_1", "tool_1");

    const handler = new AgentRunResumeHandler(sessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_2",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 409);
    assertEquals(await result.response.json(), { error: "TOOL_RESULT_NOT_WAITING" });
    assertEquals(sessionManager.cancelRun("run_1"), true);
    await pending.catch(() => undefined);
  });

  it("returns 410 when the run is no longer active", async () => {
    const handler = new AgentRunResumeHandler(new AgentRunSessionManager());
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 410);
    assertEquals(await result.response.json(), { error: "RUN_NOT_ACTIVE" });
  });

  it("returns 500 when session resume fails unexpectedly, and reports it", async () => {
    const thrown = new Error("resume boom");
    const { captures, restore } = stubApplicationErrorReporter();

    try {
      const handler = new AgentRunResumeHandler({
        getServingSpanAttributes: () => undefined,
        submitToolResult() {
          throw thrown;
        },
      } as unknown as AgentRunSessionManager);
      const body = JSON.stringify({
        type: "tool_result",
        toolCallId: "tool_1",
        result: { ok: true },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/resume", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 500);
      assertEquals(await result.response.json(), { error: "Internal resume failed" });

      assertEquals(captures.length, 1);
      const captured = captures[0];
      assertExists(captured);
      assertEquals(captured.error, thrown);
      assertEquals(captured.context.boundary, "agent.run.resume");
      assertEquals(captured.context.requestId, "run_1");
      assertEquals(captured.context.attributes?.["http.status"], 500);
    } finally {
      restore();
    }
  });

  it("returns 401 when the control-plane signature is missing", async () => {
    let submitCalls = 0;
    const handler = new AgentRunResumeHandler({
      getServingSpanAttributes: () => undefined,
      submitToolResult() {
        submitCalls++;
        return { accepted: true };
      },
    } as unknown as AgentRunSessionManager);

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_1",
          result: { ok: true },
        }),
      }),
      createCtx("-----BEGIN PUBLIC KEY-----\nZmFrZQ==\n-----END PUBLIC KEY-----"),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 401, "an unsigned resume must be rejected");
    assertEquals(await result.response.json(), { error: "Missing control-plane signature" });
    assertEquals(submitCalls, 0, "an unsigned resume must not inject a tool result");
  });

  it("refuses a signature minted for a different run", async () => {
    let submitCalls = 0;
    const handler = new AgentRunResumeHandler({
      getServingSpanAttributes: () => undefined,
      submitToolResult() {
        submitCalls++;
        return { accepted: true };
      },
    } as unknown as AgentRunSessionManager);
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_2",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 401, "a signature for another run must be rejected");
    assertEquals(
      submitCalls,
      0,
      "a replayed signature must not inject a tool result into another run",
    );
  });
});

describe("agent-run-resume.handler serving identity", () => {
  const productionIdentity = {
    projectId: "proj-1",
    spanAttributes: { "veryfront.environment_name": "staging", "release.id": "rel-1" },
  };

  async function resume(sessionManager: AgentRunSessionManager) {
    const body = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool_1",
      result: { ok: true },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    // Through the registry, so the attributes are those of routing.registry.execute.
    const { result, attributes } = await withRecordedActiveSpan(() =>
      new RouteRegistry().register(new AgentRunResumeHandler(sessionManager)).execute(
        new Request("https://example.com/api/control-plane/runs/run_1/resume", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
            "x-release-id": "rel-untrusted",
            "x-environment-name": "untrusted",
          },
          body,
        }),
        {
          ...createCtx(publicKeyPem),
          resolvedEnvironment: "production",
          releaseId: "rel-untrusted",
          environmentName: "untrusted",
        },
      )
    );
    return { status: result?.status, attributes };
  }

  function startRun(servingIdentity: RunServingIdentity) {
    const sessionManager = new AgentRunSessionManager();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID(), servingIdentity });
    return { sessionManager, pending: sessionManager.waitForToolResult("run_1", "tool_1") };
  }

  it("stamps the release the owned run's stream was served from", async () => {
    const { sessionManager, pending } = startRun(productionIdentity);

    const { status, attributes } = await resume(sessionManager);

    assertEquals(status, 200);
    await pending;
    assertEquals(attributes["release.id"], "rel-1");
    assertEquals(attributes["veryfront.environment_name"], "staging");
  });

  it("stamps the branch of an owned preview run", async () => {
    const { sessionManager, pending } = startRun({
      projectId: "proj-1",
      spanAttributes: { "branch.id": "branch-1", "branch.name": "feature" },
    });

    const { status, attributes } = await resume(sessionManager);

    assertEquals(status, 200);
    await pending;
    assertEquals(attributes["branch.name"], "feature");
    assertEquals(attributes["release.id"], undefined);
  });

  it("stamps no release for a run this pod does not own", async () => {
    const { status, attributes } = await resume(new AgentRunSessionManager());

    assertEquals(status, 410);
    assertEquals(attributes["release.id"], undefined);
    assertEquals(attributes["veryfront.environment_name"], undefined);
  });

  it("stamps nothing when the run was served for another project", async () => {
    const { sessionManager, pending } = startRun({
      ...productionIdentity,
      projectId: "proj-other",
    });

    const { status, attributes } = await resume(sessionManager);

    assertEquals(status, 200);
    await pending;
    assertEquals(attributes["release.id"], undefined);
    assertEquals(attributes["veryfront.environment_name"], undefined);
  });
});
