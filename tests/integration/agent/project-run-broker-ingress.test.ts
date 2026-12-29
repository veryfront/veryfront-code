import { FakeTime } from "#std/testing/time";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import {
  consumeControlPlaneExecuteIngress,
  prepareControlPlaneExecuteIngress,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { prepareProjectRunBrokerIngress } from "#veryfront/agent/service/project-run-broker-ingress.ts";

// Dispatch and admission capture Date.now at module load. Follow the active
// Date instead of capturing a FakeTime instance, whose behavior varies by runtime.
async function loadDispatch() {
  const NativeDate = Date, nativeNow = Date.now;
  try {
    NativeDate.now = () => Date === NativeDate ? nativeNow() : Date.now();
    return await import("#veryfront/agent/service/admitted-project-run-dispatch.ts");
  } finally {
    NativeDate.now = nativeNow;
  }
}
const { dispatchAdmittedProjectRun } = await loadDispatch();

const projectId = "11111111-1111-4111-8111-111111111111";
const path = "/api/control-plane/runs/run-captured/execute";
function body() {
  return {
    runId: "run-captured",
    canonicalRunId: "22222222-2222-4222-8222-222222222222",
    executionAttemptId: "33333333-3333-4333-8333-333333333333",
    projectId,
    kind: "task",
    target: "task:echo",
    runtimeTargetKind: "environment",
    runtimeTargetEnvironmentId: "44444444-4444-4444-8444-444444444444",
    schema_snapshot_protocol: 1,
    runtimeConfiguration: {
      version: 1,
      projectId,
      environmentId: "44444444-4444-4444-8444-444444444444",
      releaseId: "55555555-5555-4555-8555-555555555555",
      deploymentId: "66666666-6666-4666-8666-666666666666",
      configurationId: `configuration-${"a".repeat(64)}`,
    },
    config: { business: true },
  };
}
async function fixture(value = body(), altered = false) {
  const rawBody = JSON.stringify(value);
  const signed = await createControlPlaneSignature(rawBody, {
    projectId,
    requestId: value.runId,
    requestPath: path,
  });
  const context = { ...createCtx(signed.publicKeyPem), projectId };
  context.adapter.fs = new Proxy(context.adapter.fs, {
    get() {
      throw new Error("Project source must not load");
    },
  });
  return {
    request: new Request(`https://project.example.test${path}`, {
      method: "POST",
      body: altered ? `${rawBody} ` : rawBody,
      headers: {
        "x-veryfront-control-plane-jws": signed.jws,
        authorization: "Bearer private-invocation",
        "x-token": "private-invocation",
        "x-veryfront-run-event-token": "private-writer",
      },
    }),
    context,
    rawBody,
  };
}
describe("admitted project dispatch ordering", () => {
  it("aborts active dispatch when read-only ownership is refused without consuming again", async () => {
    const f = await fixture(), owner = new AbortController();
    // Start more than a grant behind wall time so a real-clock expiry check fails.
    using time = new FakeTime(Date.now() - 2_000);
    const dispatched = Promise.withResolvers<void>();
    let admissions = 0, observations = 0;
    const request = new Request(f.request, { signal: owner.signal });
    const work = dispatchAdmittedProjectRun({
      request,
      context: f.context,
      apiUrl: "https://api.example.test",
      resolveSource: () => Promise.resolve("fixed-source"),
      fetch(url, init) {
        if (String(url).endsWith("/observe")) {
          observations++;
          return Promise.resolve(new Response(null, { status: 409 }));
        }
        admissions++;
        return Promise.resolve(Response.json({
          version: 1,
          accepted: true,
          identity: {
            project_id: projectId,
            canonical_run_id: body().canonicalRunId,
            public_run_id: body().runId,
            kind: "task",
          },
          attempt_id: body().executionAttemptId,
          request_sha256: JSON.parse(String(init?.body)).request_sha256,
          runtime_configuration: body().runtimeConfiguration,
          expires_at: new Date(Date.now() + 1_000).toISOString(),
          execution_expires_at: new Date(Date.now() + 10_000).toISOString(),
        }));
      },
      dispatch(_source, _selected, _deadline, signal) {
        dispatched.resolve();
        return new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      },
    });
    try {
      await Promise.race([dispatched.promise, work]);
      assertEquals(observations, 0);
      await time.tickAsync(500);
      await work;
      assertEquals(admissions, 1);
      assertEquals(observations, 1);
    } finally {
      owner.abort();
      await work;
    }
  });

  it("resolves fixed source before admission and dispatches only after a matching receipt", async () => {
    const value = await fixture(), order: string[] = [];
    const request = sealIngressCredentials(value.request);
    assertEquals(request.headers.get("authorization"), null);
    const result = await dispatchAdmittedProjectRun({
      request,
      context: value.context,
      apiUrl: "https://api.example.test",
      resolveSource(selected) {
        order.push("source");
        assertEquals(selected.runtimeConfiguration, body().runtimeConfiguration);
        return Promise.resolve("fixed-source");
      },
      fetch(_url, init) {
        order.push("admission");
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization"), "Bearer private-invocation");
        assertEquals(headers.get("x-veryfront-run-event-token"), "private-writer");
        assertEquals(headers.get("x-veryfront-source-token"), null);
        return Promise.resolve(Response.json({
          version: 1,
          accepted: true,
          identity: {
            project_id: projectId,
            canonical_run_id: body().canonicalRunId,
            public_run_id: body().runId,
            kind: "task",
          },
          attempt_id: body().executionAttemptId,
          request_sha256: JSON.parse(String(init?.body)).request_sha256,
          runtime_configuration: body().runtimeConfiguration,
          expires_at: "2099-01-01T00:00:00.000Z",
          execution_expires_at: new Date(Date.now() + 600000).toISOString(),
        }));
      },
      dispatch(source, selected, expiresAtMs) {
        order.push("dispatch");
        assertEquals(source, "fixed-source");
        assertEquals(expiresAtMs > selected.signatureExpiresAtMs, true);
        return Promise.resolve("done");
      },
    });
    assertEquals(result, "done");
    assertEquals(order, ["source", "admission", "dispatch"]);
  });
  for (const failure of ["source", "admission", "receipt", "cancellation"] as const) {
    it(`does not dispatch after ${failure} refusal`, async () => {
      const value = await fixture(), owner = new AbortController();
      let dispatched = 0, calls = 0;
      const request = sealIngressCredentials(new Request(value.request, { signal: owner.signal }));
      await assertRejects(() =>
        dispatchAdmittedProjectRun({
          request,
          context: value.context,
          apiUrl: "https://api.example.test",
          resolveSource() {
            if (failure === "source") throw new Error("source unavailable");
            if (failure === "cancellation") owner.abort();
            return Promise.resolve("fixed-source");
          },
          fetch(_url, init) {
            calls++;
            return Promise.resolve(
              failure === "admission" ? new Response(null, { status: 409 }) : Response.json({
                version: 1,
                accepted: true,
                identity: {
                  project_id: projectId,
                  canonical_run_id: body().canonicalRunId,
                  public_run_id: "run-other",
                  kind: "task",
                },
                attempt_id: body().executionAttemptId,
                request_sha256: JSON.parse(String(init?.body)).request_sha256,
                runtime_configuration: body().runtimeConfiguration,
                expires_at: "2099-01-01T00:00:00.000Z",
                execution_expires_at: new Date(Date.now() + 600000).toISOString(),
              }),
            );
          },
          dispatch() {
            dispatched++;
            return Promise.resolve();
          },
        })
      );
      assertEquals(dispatched, 0);
      if (failure === "source" || failure === "cancellation") assertEquals(calls, 0);
    });
  }
});

describe("signed project-run broker ingress", () => {
  it("consumes an upstream verified receipt without reading the body again", async () => {
    const value = await fixture();
    await prepareControlPlaneExecuteIngress(value.request, value.context);
    assertEquals(value.request.bodyUsed, true);
    const selected = await prepareProjectRunBrokerIngress(value.request, value.context);
    assertEquals(selected.rawBody, value.rawBody);
  });
  it("cannot replace an already consumed upstream receipt", async () => {
    const value = await fixture();
    await prepareControlPlaneExecuteIngress(value.request, value.context);
    consumeControlPlaneExecuteIngress(value.request, value.context, "run-captured");
    await assertRejects(() => prepareProjectRunBrokerIngress(value.request, value.context));
  });

  it("retains the exact authenticated bytes and immutable selection before project loading", async () => {
    const value = await fixture();
    const selected = await prepareProjectRunBrokerIngress(value.request, value.context);
    assertEquals(selected.requestSha256, await computeHash(value.rawBody));
    assertEquals(selected.rawBody, value.rawBody);
    assertEquals(selected.runtimeConfiguration, body().runtimeConfiguration);
    await assertRejects(() => prepareProjectRunBrokerIngress(value.request, value.context));
  });
  it("allows only one concurrent consumer of the request", async () => {
    const value = await fixture();
    const results = await Promise.allSettled([
      prepareProjectRunBrokerIngress(value.request, value.context),
      prepareProjectRunBrokerIngress(value.request, value.context),
    ]);
    assertEquals(results.filter((result) => result.status === "fulfilled").length, 1);
  });
  it("rejects changed signed bytes", async () => {
    const value = await fixture(body(), true);
    await assertRejects(() => prepareProjectRunBrokerIngress(value.request, value.context));
  });
  for (const field of ["environment", "configuration", "attempt", "schema", "kind"] as const) {
    it(`rejects a signed but invalid ${field} selection`, async () => {
      const raw = body();
      if (field === "environment") raw.runtimeTargetEnvironmentId = projectId;
      if (field === "configuration") raw.runtimeConfiguration.projectId = raw.canonicalRunId;
      if (field === "attempt") raw.executionAttemptId = "invalid";
      if (field === "schema") raw.schema_snapshot_protocol = 2;
      if (field === "kind") raw.kind = "workflow";
      const value = await fixture(raw);
      await assertRejects(() => prepareProjectRunBrokerIngress(value.request, value.context));
    });
  }
});

describe("captured internal task schema admission", () => {
  it("admits fixed internal tasks without schema capture and refuses inappropriate protocols", async () => {
    for (
      const target of [
        "task:eval",
        "task:knowledge-ingest",
        "task:release-asset-build",
        "task:dependency-artifact-build",
        "task:style-artifact-build",
      ]
    ) {
      const value = { ...body(), target };
      Reflect.deleteProperty(value, "schema_snapshot_protocol");
      const f = await fixture(value);
      assertEquals((await prepareProjectRunBrokerIngress(f.request, f.context)).target, target);
      const invalid = await fixture({ ...value, schema_snapshot_protocol: 1 });
      await assertRejects(() => prepareProjectRunBrokerIngress(invalid.request, invalid.context));
    }
    for (const value of [body(), { ...body(), kind: "workflow", target: "workflow:echo" }]) {
      Reflect.deleteProperty(value, "schema_snapshot_protocol");
      const f = await fixture(value);
      await assertRejects(() => prepareProjectRunBrokerIngress(f.request, f.context));
    }
  });
});

describe("captured tool run admission", () => {
  it("admits a tool selection without schema capture and refuses a mismatched target", async () => {
    const accepted = { ...body(), kind: "tool", target: "tool:transfer-funds" };
    Reflect.deleteProperty(accepted, "schema_snapshot_protocol");
    const f = await fixture(accepted);
    const selected = await prepareProjectRunBrokerIngress(f.request, f.context);
    assertEquals(selected.kind, "tool");
    assertEquals(selected.target, "tool:transfer-funds");
    // A tool run carries the tool's own schemas, so the capture protocol is never sent for one.
    const captured = await fixture({ ...accepted, schema_snapshot_protocol: 1 });
    await assertRejects(() => prepareProjectRunBrokerIngress(captured.request, captured.context));
    // The target must name the same kind, as it must for a task or a workflow.
    const mismatched = await fixture({ ...accepted, target: "task:transfer-funds" });
    await assertRejects(() =>
      prepareProjectRunBrokerIngress(mismatched.request, mismatched.context)
    );
  });
});

describe("sanitized project run ingress errors", () => {
  for (const scenario of ["signature", "size", "schema", "reference"] as const) {
    it(`preserves permanent ${scenario} refusal without private diagnostics`, async () => {
      const value = body();
      if (scenario === "schema") value.executionAttemptId = "invalid";
      if (scenario === "reference") value.runtimeConfiguration.configurationId = "invalid";
      const f = await fixture(value);
      let request = f.request;
      if (scenario === "signature") {
        request.headers.set("x-veryfront-control-plane-jws", "private-invalid-signature");
      }
      if (scenario === "size") {
        request = new Request(request.url, {
          method: "POST",
          headers: request.headers,
          body: "x".repeat(128 * 1024 + 1),
        });
      }
      const error = await assertRejects(
        () => prepareProjectRunBrokerIngress(request, f.context),
        BrokerIngressError,
      );
      let status = 400;
      let code = "BROKER_INGRESS_INVALID_BODY";
      if (scenario === "signature") {
        status = 401;
        code = "BROKER_INGRESS_AUTH_INVALID";
      } else if (scenario === "size") {
        status = 413;
        code = "BROKER_INGRESS_BODY_TOO_LARGE";
      }
      if (!(error instanceof BrokerIngressError)) {
        throw new Error("Expected sanitized broker refusal");
      }
      assertEquals(error.status, status);
      assertEquals(error.message, code);
    });
  }
});
