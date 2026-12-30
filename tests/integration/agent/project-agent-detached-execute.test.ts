import { createRecoverySourceManifest } from "#veryfront/internal-agents/recovery-source-manifest.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";

it("normal project agent execute authenticates the exact native route before discovery", async () => {
  const handler = new AgentStreamHandler();
  const { publicKeyPem } = await createControlPlaneSignature(createAgentStreamRequestBody());
  const context = createSourceCapableAgentStreamContext(publicKeyPem);
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    const result = await handler.handle(request, context);
    return result.response ?? new Response("Not found", { status: 404 });
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.addr.port}/api/control-plane/runs/run_1/execute`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: createAgentStreamRequestBody(),
      },
    );
    await response.text();
    assertEquals(response.status, 401);
  } finally {
    await server.shutdown();
  }
});

async function signedExecuteIngress(body: string) {
  const { prepareControlPlaneExecuteIngress, consumeControlPlaneExecuteIngress } = await import(
    "#veryfront/internal-agents/control-plane-auth.ts"
  );
  const path = "/api/control-plane/runs/run_1/execute";
  const { publicKeyPem, jws } = await createControlPlaneSignature(body, {
    requestId: "run_1",
    requestPath: path,
  });
  const context = createSourceCapableAgentStreamContext(publicKeyPem);
  const request = new Request(`https://veryfront.test${path}`, {
    method: "POST",
    headers: { "x-veryfront-control-plane-jws": jws },
    body,
  });
  await prepareControlPlaneExecuteIngress(request, context);
  return {
    request,
    context,
    consume: () => consumeControlPlaneExecuteIngress(request, context, "run_1"),
  };
}

it("normal project execute ingress authenticates nested run identity before tenant configuration", async () => {
  const body = createAgentStreamRequestBody({
    project: { projectId: "proj-1", projectSlug: "demo-project" },
  });
  const receipt = (await signedExecuteIngress(body)).consume();
  assertEquals(receipt?.kind, "agent");
  assertEquals(receipt?.rawBody, body);
});

it("leaves a signed project task receipt for the project execute handler", async () => {
  const body = JSON.stringify({
    runId: "run_1",
    projectId: "proj-1",
    kind: "task",
    target: "task:echo",
  });
  const { request, context, consume } = await signedExecuteIngress(body);
  const result = await new AgentStreamHandler().handle(request, context);
  assertEquals(result.response, undefined);
  const receipt = consume();
  assertEquals(receipt?.kind, "project");
  assertEquals(receipt?.rawBody, body);
});

for (const scenario of ["branch", "sealed", "interrupted publication"]) {
  const sealedSource = scenario !== "branch";
  const interruptPublication = scenario === "interrupted publication";
  it(`verifies signed detached execution with production terminal JWT (${scenario})`, async () => {
    const projectId = "10000000-1000-4000-8000-100000000005";
    const canonicalRunId = "10000000-1000-4000-8000-100000000007";
    const base64url = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll(
        "=",
        "",
      );
    const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    const keys = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const publicDer = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
    const publicPem = `-----BEGIN PUBLIC KEY-----\n${
      btoa(String.fromCharCode(...publicDer)).match(/.{1,64}/g)!.join("\n")
    }\n-----END PUBLIC KEY-----`;
    const signingInput = `${encode({ alg: "RS256", typ: "vf-run-events+jwt" })}.${
      encode({
        aud: "veryfront-api/run-events",
        actorType: "service_account",
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        serviceAccountId: "test-server",
        userId: "test-server",
        projectId,
        runId: "run_1",
        canonicalRunId,
        dispatchNonce: crypto.randomUUID(),
        scopes: ["agent-runs:terminal:complete"],
        exp: Math.floor(Date.now() / 1000) + 60,
      })
    }`;
    const terminalToken = `${signingInput}.${
      base64url(
        new Uint8Array(
          await crypto.subtle.sign(
            "RSASSA-PKCS1-v1_5",
            keys.privateKey,
            new TextEncoder().encode(signingInput),
          ),
        ),
      )
    }`;
    const invocation = JSON.parse(
      createAgentStreamRequestBody({
        project: { projectId, projectSlug: "demo-project" },
        tools: [],
        context: [],
        credentials: { authToken: "test-invocation" },
      }),
    );
    const sourceFiles = [{
      path: "agents/owned.ts",
      entityType: "function",
      content: "original sealed agent",
    }, {
      path: "veryfront.config.ts",
      entityType: "function",
      content: 'export default { title: "Sealed native configuration" };',
    }];
    const sourceManifest = createRecoverySourceManifest(sourceFiles);
    const source = {
      kind: "execution_snapshot",
      projectId,
      executionSnapshotId: crypto.randomUUID(),
      manifestVersion: 1,
      manifestHash: sourceManifest.hash,
      fileCount: sourceManifest.fileCount,
      totalBytes: sourceManifest.totalBytes,
    };
    if (sealedSource) invocation.nativeExecutionSource = source;
    invocation.run.project.runtimeTargetKind = "preview_branch";
    invocation.run.project.runtimeTargetBranchId = "10000000-1000-4000-8000-100000000006";
    invocation.run.project.sourceTargetBranchId = "10000000-1000-4000-8000-100000000006";
    if (interruptPublication) {
      invocation.agentSource = { type: "release", releaseId: "release-1" };
      invocation.agentEntrypoint = { path: "agents/owned.ts" };
      invocation.effectiveDeadlineAt = new Date(Date.now() + 60_000).toISOString();
    }
    const hash = base64url(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(invocation))),
      ),
    );
    const body = JSON.stringify({
      ...invocation,
      detachedExecution: {
        receipt: {
          type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED",
          version: 2,
          state: "intent_recorded",
          runId: "run_1",
          projectId,
          leaseOwner: `agent-run-detached:${crypto.randomUUID()}`,
          dispatchAttemptId: crypto.randomUUID(),
          transportRecoveryAttempt: 0,
          requestHash: hash,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        renewalToken: "test-renewal",
        completionToken: "test-completion",
        expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
        latestExternalEventSequence: 0,
        hasPriorAcceptedExecution: false,
      },
    });
    const signed = await createControlPlaneSignature(body, {
      projectId,
      requestId: "run_1",
      requestPath: "/api/control-plane/runs/run_1/execute",
    });
    const callbacks: Array<{ path: string; body: unknown }> = [];
    let sequence = 3;
    let externalSequence = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/runtime/execution-source")) {
          assertEquals(request.headers.get("authorization"), "Bearer test-invocation");
          assertEquals(request.headers.get("x-veryfront-run-terminal-token"), terminalToken);
          return Response.json({
            source,
            files: sourceFiles.map((file, ordinal) => ({
              ...file,
              ordinal,
              contentHash: privateSha256Hex(file.content),
              byteSize: new TextEncoder().encode(file.content).length,
            })),
          });
        }
        if (path.endsWith("/approval-requirements")) {
          assertEquals(path, `/runs/${canonicalRunId}/approval-requirements`);
          assertEquals(request.headers.get("authorization"), "Bearer test-invocation");
          return Response.json({ data: [] });
        }
        if (request.method === "GET") return Response.json({ after_event_id: 3 });
        const content = await request.json();
        callbacks.push({ path, body: content });
        if (path.endsWith("/heartbeats")) {
          return Response.json({
            run_id: canonicalRunId,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        if (path.endsWith("/events")) {
          const starts: Array<{ occurrence_id: string; event_index: number }> =
            content.tool_call_starts ?? [];
          const firstEvent = sequence + 1;
          sequence += content.events.length + starts.length;
          externalSequence += content.events.length;
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: sequence,
            latest_external_event_sequence: externalSequence,
            appended_count: content.events.length,
            tool_call_admissions: starts.map((start) => ({
              occurrence_id: start.occurrence_id,
              admission_event_id: String(sequence),
              start_event_id: String(firstEvent + start.event_index),
              tool_call_id: content.events[start.event_index]?.toolCallId,
              public_tool_call_id: content.events[start.event_index]?.toolCallId,
              run_id: canonicalRunId,
              project_id: projectId,
            })),
            model_call_captures: content.events.filter((event: { type: string }) =>
              event.type === "MODEL_CALL_CONTEXT"
            ).map((event: { modelCallId: string }) => ({
              event_id: String(sequence),
              model_call_id: event.modelCallId,
              run_id: canonicalRunId,
              project_id: projectId,
            })),
          });
        }
        return Response.json({ id: canonicalRunId, status: "completed" });
      },
    );
    const env: Record<string, string> = {
      DENO_TESTING: "0",
      NODE_ENV: "production",
      OAUTH_PUBLIC_KEY: publicPem,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "test-server",
      VERYFRONT_API_URL: `${
        sealedSource ? "https" : "http"
      }://runtime-api.test:${server.addr.port}`,
      CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: signed.publicKeyPem,
    };
    for (const key of ["HOME", "DENO_DIR"]) {
      const value = Deno.env.get(key);
      if (value) env[key] = value;
    }
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-all",
        "--unstable-worker-options",
        "--preload=tests/integration/agent/project-agent-detached-execute.preload.ts",
        "--config",
        "deno.json",
        "tests/integration/agent/project-agent-detached-execute.fixture.ts",
      ],
      clearEnv: true,
      env,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const timeout = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* already exited */ }
    }, 20_000);
    try {
      const writer = child.stdin.getWriter();
      await writer.write(
        new TextEncoder().encode(
          JSON.stringify({
            ...signed,
            body,
            terminalToken,
            projectId,
            sealedSource,
            interruptPublication,
          }),
        ),
      );
      await writer.close();
      const result = await child.output();
      const stdout = new TextDecoder().decode(result.stdout),
        stderr = new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 0, stderr + stdout);
      if (interruptPublication) {
        assertStringIncludes(stdout, "publication interrupted during sealed discovery");
        assertEquals(callbacks, []);
        return;
      }
      assertStringIncludes(
        stdout,
        '"proof":"signed-native-handler","status":202,"accepted":true,"discoveryCalls":1,"modelCalls":2',
      );
      assertEquals(
        callbacks.find((callback) => callback.path.endsWith("/owned-tool-write"))?.body,
        { branch: invocation.run.project.runtimeTargetBranchId, originalRunCredential: false },
      );
      assertEquals(callbacks.at(-1)?.body, {
        status: "completed",
        final_text: "Signed normal execute result.",
      });
      assertEquals(
        callbacks.filter((callback) => callback.path.endsWith("/events")).length > 0,
        true,
      );
    } finally {
      clearTimeout(timeout);
      await server.shutdown();
    }
  });
}
