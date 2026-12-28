import "#veryfront/schemas/_test-setup.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { Buffer } from "node:buffer";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { createHostedServiceAuth } from "#veryfront/agent/service/auth.ts";
import { createAgentServiceRuntime } from "#veryfront/agent/service/runtime.ts";
import { createHostedAgentServiceRouteSet } from "#veryfront/agent/service/routes.ts";
import { createHostedRunControlHandler } from "#veryfront/agent/service/run-control-handler.ts";
import { createCanonicalBrokerAuthorizer } from "#veryfront/agent/service/canonical-broker-authorization.ts";
import { createDetachedRunTracker } from "#veryfront/agent/service/detached-run-tracker.ts";
import type { AgUiResumeValue } from "#veryfront/agent/ag-ui/tool-shared.ts";
import {
  boundJwtHeader,
  RUN_BINDING,
  RUN_CONTROL_BINDING,
  type TokenBinding,
  withBindingAudience,
} from "#veryfront/agent/service/token-binding.test-helpers.ts";
import apiRunCancellationContract from "../../fixtures/contracts/api-run-cancellation-jwt-payload.json" with {
  type: "json",
};

it("accepts the API's cancellation contracts and refuses the retired session shape under real RS256 verification", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // The API stamps every run cancellation bearer, whatever its `tokenUse`, with
  // the run control binding. `legacy` signs a shape the way it was signed
  // before that.
  const signContract = (payload: Record<string, unknown>, legacy = false) => {
    const header = encode(
      legacy ? { alg: "RS256", typ: "JWT" } : boundJwtHeader(RUN_CONTROL_BINDING),
    );
    const claims = legacy ? payload : withBindingAudience(payload, RUN_CONTROL_BINDING);
    const body = `${header}.${encode({ ...claims, exp: Math.floor(Date.now() / 1000) + 900 })}`;
    return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
  };

  const auth = createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: publicKeyPem,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID:
        apiRunCancellationContract.projectScoped.payload.serviceAccountId,
      NODE_ENV: "production",
    }),
  });
  for (const shape of ["projectScoped", "projectlessCancellationOnly"] as const) {
    const { payload } = apiRunCancellationContract[shape];
    const token = signContract(payload);
    assertEquals(
      await auth.verifyRunCancellationToken({ token, runId: payload.runId }),
      true,
      `${shape} cancellation contract must be accepted`,
    );
    assertEquals(
      await auth.verifyRunCancellationToken({ token, runId: "run_other" }),
      false,
      `${shape} cancellation contract must stay bound to its own run`,
    );
    assertEquals(
      await auth.verifyRunCancellationToken({
        token: signContract(payload, true),
        runId: payload.runId,
      }),
      false,
      `${shape} cancellation contract without the run control binding must be refused`,
    );
  }
  // The retired projectless shape, a plain user session, is genuinely signed
  // and names this run, but it is no longer cancellation authority.
  const sessionPayload = apiRunCancellationContract.projectless.payload;
  const sessionToken = signContract(sessionPayload);
  assertEquals(
    await auth.verifyRunCancellationToken({ token: sessionToken, runId: sessionPayload.runId }),
    false,
    "the session-shaped projectless bearer must be refused for cancellation",
  );

  // End to end through the hosted route with the project contract, the shape
  // the API mints for every run that has a projectId.
  const bundle = createAgentServiceRuntime({
    serviceName: "test-service",
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: publicKeyPem,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID:
        apiRunCancellationContract.projectScoped.payload.serviceAccountId,
      NODE_ENV: "production",
      PORT: 3000,
      ALLOWED_ORIGINS: [],
    }),
    getAgentConfig: () => ({ id: "test", name: "Test", instructions: "Test", description: "Test" }),
    logger: { info() {}, error() {} },
    prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
    streamExecutionToAgUiResponse: () => new Response(),
    startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
  });
  // The projectless cancellation-only bearer through the same route: the base
  // authenticator must admit it before the cancellation verifier sees it.
  const narrowRunId = apiRunCancellationContract.projectlessCancellationOnly.payload.runId;
  const narrowToken = signContract(apiRunCancellationContract.projectlessCancellationOnly.payload);
  const narrowRunning = bundle.tracker.sessionManager.startRun({
    runId: narrowRunId,
    threadId: "narrow-thread",
  });
  const otherRunning = bundle.tracker.sessionManager.startRun({
    runId: "run_other",
    threadId: "other-thread",
  });
  try {
    const session = await bundle.runtime.request(`/api/runs/${narrowRunId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    assertEquals(session.status, 403);
    assertEquals(narrowRunning.aborted, false);
    const denied = await bundle.runtime.request("/api/runs/run_other", {
      method: "DELETE",
      headers: { authorization: `Bearer ${narrowToken}` },
    });
    assertEquals(denied.status, 403);
    assertEquals(otherRunning.aborted, false);
    const accepted = await bundle.runtime.request(`/api/runs/${narrowRunId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${narrowToken}` },
    });
    assertEquals(accepted.status, 202);
    assertEquals(narrowRunning.aborted, true);
  } finally {
    bundle.tracker.reset();
  }
  const projectRunId = apiRunCancellationContract.projectScoped.payload.runId;
  const running = bundle.tracker.sessionManager.startRun({
    runId: projectRunId,
    threadId: "thread",
  });
  try {
    const response = await bundle.runtime.request(`/api/runs/${projectRunId}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${signContract(apiRunCancellationContract.projectScoped.payload)}`,
      },
    });
    assertEquals(response.status, 202);
    assertEquals(running.aborted, true);
  } finally {
    bundle.tracker.reset();
  }
});

it("verifies cancellation signatures and exact run binding with the real JWT provider", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode(boundJwtHeader(RUN_CONTROL_BINDING));
  const claims = {
    userId: "synthetic-user",
    tokenUse: "projectless_run_cancellation",
    scope: [],
    runId: "run-owned",
    aud: RUN_CONTROL_BINDING.audience,
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const body = `${header}.${encode(claims)}`;
  const signature = sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
  const token = `${body}.${signature}`;
  const auth = createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
      NODE_ENV: "production",
    }),
  });
  assertEquals(await auth.verifyRunCancellationToken({ token, runId: "run-owned" }), true);
  assertEquals(await auth.verifyRunCancellationToken({ token, runId: "run-other" }), false);
  const forged = `${header}.${encode({ ...claims, runId: "run-other" })}.${signature}`;
  assertEquals(await auth.verifyRunCancellationToken({ token: forged, runId: "run-other" }), false);

  const bundle = createAgentServiceRuntime({
    serviceName: "test-service",
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
      NODE_ENV: "production",
      PORT: 3000,
      ALLOWED_ORIGINS: [],
    }),
    getAgentConfig: () => ({ id: "test", name: "Test", instructions: "Test", description: "Test" }),
    logger: { info() {}, error() {} },
    prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
    streamExecutionToAgUiResponse: () => new Response(),
    startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
  });
  const owned = bundle.tracker.sessionManager.startRun({ runId: "run-owned", threadId: "thread" });
  const other = bundle.tracker.sessionManager.startRun({
    runId: "run-other",
    threadId: "other-thread",
  });
  try {
    const denied = await bundle.runtime.request("/api/runs/run-other", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    assertEquals(denied.status, 403);
    assertEquals(other.aborted, false);
    const accepted = await bundle.runtime.request("/api/runs/run-owned", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    assertEquals(accepted.status, 202);
    assertEquals(owned.aborted, true);
    assertEquals(other.aborted, false);
  } finally {
    bundle.tracker.reset();
  }
});

// veryfront-issue-inbox#4962. The cancellation-only bearer names one run and
// identifies nobody anywhere else, so the base authenticator must refuse it on
// every route but cancellation. Each refusal is paired with the session bearer
// on the same request, which proves the 401 comes from the token use and not
// from the request shape.
const NON_CANCEL_ROUTES = [
  ["POST", "/api/ag-ui"],
  ["POST", "/api/runs"],
  ["POST", "/api/runs/run_1/resume"],
  ["POST", "/api/control-plane/runs/run_1/resume"],
  ["POST", "/api/control-plane/runs/run_1/stream"],
] as const;

function createRouteRefusalFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // A login session carries no binding. `binding` stamps a purpose-limited
  // token the way the API does.
  const signContract = (payload: Record<string, unknown>, binding?: TokenBinding) => {
    const header = encode(binding ? boundJwtHeader(binding) : { alg: "RS256", typ: "JWT" });
    const claims = binding ? withBindingAudience(payload, binding) : payload;
    const body = `${header}.${encode({ ...claims, exp: Math.floor(Date.now() / 1000) + 300 })}`;
    return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
  };
  const getConfig = () => ({
    VERYFRONT_API_URL: "https://api.example.test",
    OAUTH_PUBLIC_KEY: publicKeyPem,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID:
      apiRunCancellationContract.projectScoped.payload.serviceAccountId,
    NODE_ENV: "production",
    PORT: 3000,
    ALLOWED_ORIGINS: [],
  });
  return {
    getConfig,
    auth: createHostedServiceAuth({ getConfig }),
    narrowRunId: apiRunCancellationContract.projectlessCancellationOnly.payload.runId,
    narrowToken: signContract(
      apiRunCancellationContract.projectlessCancellationOnly.payload,
      RUN_CONTROL_BINDING,
    ),
    sessionToken: signContract(apiRunCancellationContract.projectless.payload),
    // The project service account's run credential.
    projectToken: signContract(apiRunCancellationContract.projectScoped.payload, RUN_BINDING),
    // The same project service account's run cancellation bearer.
    projectCancellationToken: signContract(
      apiRunCancellationContract.projectScoped.payload,
      RUN_CONTROL_BINDING,
    ),
  };
}

function routeRequest(method: string, path: string, token: string) {
  return new Request(`https://agent.example.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
}

it("refuses the cancellation-only bearer in the base authenticator", async () => {
  const { auth, narrowToken, sessionToken, projectToken, projectCancellationToken } =
    createRouteRefusalFixture();

  const refused = await auth.verifyJwt(narrowToken);
  assertEquals(refused.success, false);
  if (!refused.success) {
    assertEquals(refused.error.statusCode, 401);
    assertEquals(refused.error.errorCode, "UNAUTHENTICATED");
  }
  const refusedRequest = await auth.authenticateRequest(
    routeRequest("POST", "/api/ag-ui", narrowToken),
  );
  assertEquals(refusedRequest instanceof Response && refusedRequest.status, 401);
  // The cookie carrier reaches the same verifier.
  const refusedCookie = await auth.authenticateRequest(
    new Request("https://agent.example.test/api/ag-ui", {
      method: "POST",
      headers: { cookie: `authToken=${narrowToken}` },
    }),
  );
  assertEquals(refusedCookie instanceof Response && refusedCookie.status, 401);
  // The method and the path are not what admits the bearer: only the run
  // cancellation route's own request is.
  const refusedDelete = await auth.authenticateRequest(
    routeRequest("DELETE", "/api/runs/run_1", narrowToken),
  );
  assertEquals(refusedDelete instanceof Response && refusedDelete.status, 401);

  // Session and project service-account bearers are unaffected.
  for (const token of [sessionToken, projectToken]) {
    const admitted = await auth.verifyJwt(token);
    assertEquals(admitted.success, true);
    const admittedRequest = await auth.authenticateRequest(
      routeRequest("POST", "/api/ag-ui", token),
    );
    assertEquals(admittedRequest instanceof Response, false);
  }
  // The run control binding is cancellation authority only, whatever the use.
  assertEquals((await auth.verifyJwt(projectCancellationToken)).success, false);
  const session = await auth.authenticateRequest(routeRequest("POST", "/api/ag-ui", sessionToken));
  assertEquals(session, {
    authToken: sessionToken,
    userId: apiRunCancellationContract.projectless.payload.userId,
  });

  // The canonical broker ingress identifies its principal with `verifyJwt`.
  let writerVerifications = 0;
  const authorize = createCanonicalBrokerAuthorizer({
    verifyJwt: auth.verifyJwt,
    verifyRunEventAppendToken: () => {
      writerVerifications++;
      return Promise.resolve({ verified: true });
    },
    verifyRunTerminalToken: () => Promise.resolve(true),
  });
  const brokerInput = (token: string) =>
    ({
      authorization: `Bearer ${token}`,
      terminalAuthToken: "terminal-token",
      runEventToken: "writer-token",
      run: { runId: "run_1", agentId: "agent-1", project: { projectId: "project-1" } },
    }) as unknown as Parameters<typeof authorize>[0];
  assertEquals(await authorize(brokerInput(narrowToken)), undefined);
  assertEquals(writerVerifications, 0);
  assertEquals((await authorize(brokerInput(sessionToken)))?.principal, {
    userId: apiRunCancellationContract.projectless.payload.userId,
  });
});

it("refuses the cancellation-only bearer without a configured public key", async () => {
  // Outside production, when explicitly allowed, the authenticator decodes an unsigned token. That path
  // must apply the same token-use rule as the verified one.
  const { narrowToken, sessionToken } = createRouteRefusalFixture();
  const auth = createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      NODE_ENV: "development",
      VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT: true,
    }),
  });
  assertEquals((await auth.verifyJwt(narrowToken)).success, false);
  const refused = await auth.authenticateRequest(routeRequest("POST", "/api/ag-ui", narrowToken));
  assertEquals(refused instanceof Response && refused.status, 401);
  assertEquals((await auth.verifyJwt(sessionToken)).success, true);
});

it("refuses the cancellation-only bearer on every hosted runtime route but cancellation", async () => {
  const { getConfig, narrowRunId, narrowToken, sessionToken } = createRouteRefusalFixture();
  const bundle = createAgentServiceRuntime({
    serviceName: "test-service",
    getConfig,
    getAgentConfig: () => ({ id: "test", name: "Test", instructions: "Test", description: "Test" }),
    logger: { info() {}, error() {} },
    prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
    streamExecutionToAgUiResponse: () => new Response(),
    startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
  });
  const running = bundle.tracker.sessionManager.startRun({
    runId: narrowRunId,
    threadId: "thread",
  });
  try {
    for (const [method, path] of NON_CANCEL_ROUTES) {
      const refused = await bundle.runtime.request(routeRequest(method, path, narrowToken));
      assertEquals(refused.status, 401, `${method} ${path} must refuse the narrow bearer`);
      assertEquals(await refused.json(), { errorCode: "UNAUTHENTICATED" });
      const session = await bundle.runtime.request(routeRequest(method, path, sessionToken));
      assertEquals(
        session.status === 401,
        false,
        `${method} ${path} must still authenticate a session bearer`,
      );
      await session.body?.cancel();
    }
    assertEquals(running.aborted, false);
    const accepted = await bundle.runtime.request(`/api/runs/${narrowRunId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${narrowToken}` },
    });
    assertEquals(accepted.status, 202);
    assertEquals(running.aborted, true);
  } finally {
    bundle.tracker.reset();
  }
});

it("refuses the cancellation-only bearer on a custom route set and run-control owner", async () => {
  const { auth, narrowRunId, narrowToken, sessionToken } = createRouteRefusalFixture();
  const tracker = createDetachedRunTracker<AgUiResumeValue>();
  // A host that assembles its own route set, and wraps the authenticator
  // instead of passing it through.
  let authentications = 0;
  const routeSet = createHostedAgentServiceRouteSet({
    tracker,
    authenticateRequest: (request) => {
      authentications++;
      return auth.authenticateRequest(request);
    },
    verifyProjectAccess: () => Promise.resolve({ success: true }),
    verifyRunCancellationToken: auth.verifyRunCancellationToken,
    verifyRunResumeToken: auth.verifyRunResumeToken,
    prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
    streamExecutionToAgUiResponse: () => new Response(),
    startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
  });
  const handlers = {
    "ag-ui": (request: Request) => routeSet.handleAgUiRequest(request),
    "run execute": (request: Request) => routeSet.handleDurableChatRunExecuteRequest({ request }),
    "control-plane stream": (request: Request) =>
      routeSet.handleRuntimeAgentRunInvocationExecuteRequest({ request, runId: narrowRunId }),
  };
  const running = tracker.sessionManager.startRun({ runId: narrowRunId, threadId: "thread" });
  try {
    for (const [name, handle] of Object.entries(handlers)) {
      const refused = await handle(routeRequest("POST", "/custom", narrowToken));
      assertEquals(refused.status, 401, `${name} must refuse the narrow bearer`);
      const session = await handle(routeRequest("POST", "/custom", sessionToken));
      assertEquals(session.status === 401, false, `${name} must authenticate a session bearer`);
      await session.body?.cancel();
    }
    assertEquals(authentications, 6);
    const denied = await routeSet.handleDurableChatRunCancelRequest({
      request: routeRequest("DELETE", "/custom/run_other", narrowToken),
      runId: "run_other",
    });
    assertEquals(denied.status, 403);
    assertEquals(running.aborted, false);
    const accepted = await routeSet.handleDurableChatRunCancelRequest({
      request: routeRequest("DELETE", `/custom/${narrowRunId}`, narrowToken),
      runId: narrowRunId,
    });
    assertEquals(accepted.status, 202);
    assertEquals(running.aborted, true);
  } finally {
    tracker.reset();
  }

  // The run-control owner the canonical managed service builds: cancel admits
  // the bearer, resume shares the handler and must not.
  const controlTracker = createDetachedRunTracker<AgUiResumeValue>();
  const control = createHostedRunControlHandler({
    tracker: controlTracker,
    authenticateRequest: auth.authenticateRequest.bind(auth),
    verifyRunCancellationToken: auth.verifyRunCancellationToken.bind(auth),
    verifyRunResumeToken: auth.verifyRunResumeToken.bind(auth),
  });
  const controlled = controlTracker.sessionManager.startRun({
    runId: narrowRunId,
    threadId: "thread",
  });
  try {
    const resume = await control({
      request: routeRequest("POST", `/runs/${narrowRunId}/resume`, narrowToken),
      runId: narrowRunId,
    }, "resume");
    assertEquals(resume.status, 401);
    assertEquals(controlled.aborted, false);
    const cancel = await control({
      request: routeRequest("DELETE", `/runs/${narrowRunId}`, narrowToken),
      runId: narrowRunId,
    }, "cancel");
    assertEquals(cancel.status, 202);
    assertEquals(controlled.aborted, true);
  } finally {
    controlTracker.reset();
  }
});
