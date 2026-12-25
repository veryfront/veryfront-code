import { getEnvOverlayStorage } from "#veryfront/platform/compat/process/env.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { encodeProjectRunOutput } from "#veryfront/agent/hosted/project-run-output-stream.ts";
import { createInstalledProjectRunBroker } from "./installed-project-run-broker.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInstalledProjectRunDispatcher } from "./installed-project-run-dispatcher.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "../handlers/request/internal-agent-run.test-helpers.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import type { HostedExecutorSessionPool } from "#veryfront/agent/hosted/executor-session-pool.ts";
const projectId = "10000000-1000-4000-8000-100000000001",
  environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";
async function fixture(
  mode: "ok" | "missing-source" | "denied" | "stopped" = "ok",
  outputResult: JsonValue = { result: "done" },
  probeEgress = false,
  config: { apiUrl?: string; stopToken?: boolean } = {},
) {
  const reference = {
    version: 1 as const,
    projectId,
    environmentId,
    releaseId,
    deploymentId: "40000000-4000-4000-8000-400000000004",
    configurationId:
      "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
  };
  const runId = "run-installed",
    canonicalRunId = "50000000-5000-4000-8000-500000000005",
    attemptId = "60000000-6000-4000-8000-600000000006";
  const raw = JSON.stringify({
    runId,
    canonicalRunId,
    executionAttemptId: attemptId,
    projectId,
    kind: "task",
    target: "task:example",
    runtimeTargetKind: "environment",
    runtimeTargetEnvironmentId: environmentId,
    runtimeConfiguration: mode === "missing-source"
      ? { ...reference, deploymentId: canonicalRunId }
      : reference,
    schema_snapshot_protocol: 1,
  });
  const path = `/api/control-plane/runs/${runId}/execute`;
  const signed = await createControlPlaneSignature(raw, {
    projectId,
    requestId: runId,
    requestPath: path,
    audience: "project",
  });
  const owner = new AbortController(), order: string[] = [];
  if (mode === "stopped") owner.abort();
  const request = sealIngressCredentials(
    new Request(`https://project.example.test${path}`, {
      method: "POST",
      body: raw,
      headers: {
        "x-veryfront-control-plane-jws": signed.jws,
        authorization: "Bearer private-invocation",
        "x-token": "private-invocation",
        "x-veryfront-run-event-token": "private-writer",
        "x-veryfront-source-token": "private-source",
        ...(config.stopToken === false ? {} : { "x-veryfront-run-stop-token": "private-stop" }),
      },
    }),
  );
  const outbound: Request[] = [];
  const sessions: Pick<HostedExecutorSessionPool, "start"> = {
    start(options) {
      order.push("allocate");
      assertEquals(options.request.executionProfile, "project-runs");
      assertEquals(options.expectedImage, `registry.test/source@sha256:${"a".repeat(64)}`);
      assertEquals(options.request.source, { type: "release", releaseId });
      const binding = { ...options.request, generation: 1, brokerInstanceId: "broker" };
      const retired = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<{ reason: string; release: "released" }>();
      const operations = options.createOperations(binding, owner.signal);
      assertEquals(
        [...operations.operations.keys()],
        config.apiUrl?.startsWith("http:")
          ? ["project.run.context"]
          : ["project.run.context", "vf.egress"],
      );
      return {
        signal: owner.signal,
        settled: retired.promise,
        closed: closed.promise,
        binding,
        ready: Promise.resolve({
          async request(name: string, body: unknown) {
            order.push(name);
            if (name === "runtime.install") {
              assertEquals(
                (body as { runtimeConfiguration: unknown }).runtimeConfiguration,
                reference,
              );
              if (probeEgress) {
                const operation = operations.operations.get("vf.egress")!;
                if (operation.mode !== "stream") throw new Error("Expected stream operation");
                const call = {
                  binding,
                  deadline: Date.now() + 10000,
                  signal: owner.signal,
                };
                for (const routeId of ["run.events", "run.cancellation-ack", "run.pause-ack"]) {
                  const invoke = async () => {
                    for await (
                      const _part of operation.handle({ routeId, body: "{}" }, call)
                    ) { /* drain */ }
                  };
                  if (config.stopToken === false && routeId !== "run.events") {
                    const count = outbound.length;
                    await assertRejects(invoke);
                    assertEquals(outbound.length, count);
                  } else {
                    await invoke();
                  }
                }
                await assertRejects(async () => {
                  for await (
                    const _part of operation.handle({ routeId: "https://foreign.test" }, call)
                  ) { /* drain */ }
                });
              }
              return { installed: true };
            }
            throw new Error("Execution must use the stream transport");
          },
          stream(name: string, body: unknown) {
            order.push(name);
            assertEquals(body, { attemptId, rawBody: raw });
            return encodeProjectRunOutput(
              Promise.resolve({
                status: 200,
                headers: [["x-veryfront-runtime-name", "captured-runtime"]],
                body: outputResult,
              }),
            );
          },
        }),
        runOwned<T>(callback: () => Promise<T>) {
          return callback();
        },
        accept() {
          order.push("accept");
        },
        close() {
          order.push("release");
          operations.revoke();
          retired.resolve();
          closed.resolve({ reason: "completed", release: "released" });
          return closed.promise;
        },
      } as never;
    },
  };
  const options: Parameters<typeof createInstalledProjectRunDispatcher>[0] = {
    installations: [{
      image: `registry.test/source@sha256:${"a".repeat(64)}`,
      configuration: {
        projectId,
        projectSlug: "project",
        environmentId,
        environmentName: "production",
        releaseId,
        configurationId: reference.configurationId,
        variables: { SETTING: "A" },
      },
    }],
    configurationReferences: { version: 1, references: [reference] },
    apiUrl: config.apiUrl ?? "https://api.example.test",
    expectedBrokerInstanceId: "broker",
    sessions,
    allocator: {} as never,
    connectTransport: (() => {}) as never,
    ownerSignal: owner.signal,
    fetch(_url, init) {
      if (_url instanceof Request) {
        outbound.push(_url);
        return Promise.resolve(Response.json({ accepted: true }));
      }
      order.push("admission");
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("x-veryfront-source-token"), null);
      return Promise.resolve(
        mode === "denied" ? new Response(null, { status: 409 }) : Response.json({
          version: 1,
          accepted: true,
          identity: {
            project_id: projectId,
            canonical_run_id: canonicalRunId,
            public_run_id: runId,
            kind: "task",
          },
          attempt_id: attemptId,
          request_sha256: JSON.parse(String(init?.body)).request_sha256,
          runtime_configuration: reference,
          expires_at: "2099-01-01T00:00:00.000Z",
          execution_expires_at: new Date(Date.now() + 600000).toISOString(),
        }),
      );
    },
  };
  const dispatch = createInstalledProjectRunDispatcher(options);
  return {
    options,
    outbound,
    request,
    context: { ...createCtx(signed.publicKeyPem), projectId, projectSlug: "project" },
    order,
    call: () =>
      dispatch(request, { ...createCtx(signed.publicKeyPem), projectId, projectSlug: "project" }),
  };
}
describe("installed project-run dispatcher", () => {
  it("admits only fixed canonical-run egress routes with their scoped credentials", async () => {
    const f = await fixture("ok", { result: "done" }, true);
    await f.call();
    assertEquals(
      f.outbound.map((
        request,
      ) => [request.url, request.method, request.headers.get("authorization")]),
      [
        [
          "https://api.example.test/runs/50000000-5000-4000-8000-500000000005/events",
          "POST",
          "Bearer private-writer",
        ],
        [
          "https://api.example.test/runs/50000000-5000-4000-8000-500000000005/cancellation-ack",
          "POST",
          "Bearer private-stop",
        ],
        [
          "https://api.example.test/runs/50000000-5000-4000-8000-500000000005/pause-ack",
          "POST",
          "Bearer private-stop",
        ],
      ],
    );
  });
  it("preserves boot-approved HTTP dispatch without credential egress", async () => {
    const apiUrl = "http://api.example.test:4000";
    // Boot routing ignores later process.env writes. Deno supplies a test
    // overlay; Node/Bun need the same test-only hook for this fixture.
    const globals = globalThis as unknown as Record<string, unknown>;
    const previousHook = globals.__vfTestEnvOverlay;
    const existing = getEnvOverlayStorage()?.getStore();
    const overlay = existing instanceof Map ? existing : new Map<string, string | null>();
    const previousUrl = overlay.get("VERYFRONT_API_URL");
    if (!(existing instanceof Map)) {
      globals.__vfTestEnvOverlay = { storage: { getStore: () => overlay } };
    }
    overlay.set("VERYFRONT_API_URL", apiUrl);
    try {
      const f = await fixture("ok", { result: "done" }, false, { apiUrl });
      const result = await f.call();
      assertEquals(result, {
        status: 200,
        headers: [["x-veryfront-runtime-name", "captured-runtime"]],
        body: { result: "done" },
      });
      assertEquals(f.order, [
        "admission",
        "allocate",
        "runtime.install",
        "accept",
        "project.run.execute",
        "release",
      ]);
      assertEquals(f.outbound, []);
    } finally {
      if (previousUrl === undefined) overlay.delete("VERYFRONT_API_URL");
      else overlay.set("VERYFRONT_API_URL", previousUrl);
      if (previousHook === undefined) delete globals.__vfTestEnvOverlay;
      else globals.__vfTestEnvOverlay = previousHook;
    }
  });
  it("keeps events working without a stop token and rejects acknowledgement egress", async () => {
    const f = await fixture("ok", { result: "done" }, true, { stopToken: false });
    const result = await f.call();
    assertEquals(result, {
      status: 200,
      headers: [["x-veryfront-runtime-name", "captured-runtime"]],
      body: { result: "done" },
    });
    assertEquals(f.outbound.map((request) => [request.url, request.headers.get("authorization")]), [
      [
        "https://api.example.test/runs/50000000-5000-4000-8000-500000000005/events",
        "Bearer private-writer",
      ],
    ]);
  });
  it("refuses ambiguous credential egress bases before admission or allocation", async () => {
    const f = await fixture();
    for (
      const apiUrl of [
        "https://user:password@api.example.test",
        "https://api.example.test?redirect=foreign",
        "https://api.example.test#fragment",
      ]
    ) {
      assertThrows(() => createInstalledProjectRunDispatcher({ ...f.options, apiUrl }), TypeError);
    }
    assertEquals(f.order, []);
  });
  it("refuses unapproved plaintext API configuration before admission or allocation", async () => {
    const f = await fixture();
    assertThrows(
      () =>
        createInstalledProjectRunDispatcher({
          ...f.options,
          apiUrl: "http://untrusted.example.test",
        }),
      TypeError,
      "HTTPS API endpoint",
    );
    assertEquals(f.order, []);
  });
  it("preserves supported array output through broker HTTP response validation", async () => {
    const output = { result: Array(100000).fill(0) };
    const f = await fixture("ok", output);
    const broker = createInstalledProjectRunBroker({
      ...f.options,
      pool: { maxActive: 1, createSession: f.options.sessions.start.bind(f.options.sessions) },
    });
    try {
      const response = await broker.handle(f.request, f.context);
      assertEquals(response.status, 200);
      assertEquals(await response.json(), output);
    } finally {
      await broker.close();
    }
  });

  it("answers signed run-only metadata using the same registry with no execution effects", async () => {
    const f = await fixture();
    const reference = f.options.configurationReferences.references[0];
    const path = "/api/control-plane/runtime/capabilities";
    const raw = JSON.stringify({
      requestId: "run-only",
      projectId,
      surface: "studio",
      projectRunConfiguration: { kind: "workflow", reference },
    });
    const signed = await createControlPlaneSignature(raw, {
      projectId,
      requestId: "run-only",
      requestPath: path,
      audience: "project",
    });
    const broker = createInstalledProjectRunBroker({
      ...f.options,
      metadata: { publicKeyPem: signed.publicKeyPem, audience: "project", projectId },
      pool: { maxActive: 1, createSession: f.options.sessions.start.bind(f.options.sessions) },
    });
    try {
      const response = await broker.capabilities!.handle(
        new Request("https://project.test" + path, {
          method: "POST",
          body: raw,
          headers: { "x-veryfront-control-plane-jws": signed.jws },
        }),
      );
      assertEquals(response.status, 200);
      const document = await response.json();
      assertEquals(Object.keys(document.capabilities), ["project_run_execution"]);
      assertEquals(document.capabilities.project_run_execution.reference, reference);
      assertEquals(f.order, []);
      assertEquals(broker.active, 0);
    } finally {
      await broker.close();
    }
  });

  it("adapts the executor JSON response and retires its owned pool", async () => {
    const f = await fixture();
    const broker = createInstalledProjectRunBroker({
      ...f.options,
      pool: { maxActive: 1, createSession: f.options.sessions.start.bind(f.options.sessions) },
    });
    try {
      const ref = f.options.configurationReferences.references[0];
      if (!ref) throw new Error("Missing fixture configuration reference");
      assertEquals(broker.confirmProjectRunExecution("task", ref), ref);
      assertEquals(broker.active, 0);
      assertEquals(f.order, []);
      await assertRejects(() =>
        Promise.resolve().then(() =>
          broker.confirmProjectRunExecution("workflow", { ...ref, deploymentId: ref.projectId })
        )
      );
      const response = await broker.handle(f.request, f.context);
      assertEquals(response.status, 200);
      assertEquals(response.headers.get("cache-control"), "no-store");
      assertEquals(response.headers.get("x-veryfront-runtime-name"), "captured-runtime");
      assertEquals(await response.json(), { result: "done" });
      await broker.close();
      assertEquals(broker.active, 0);
      await assertRejects(() =>
        Promise.resolve().then(() => broker.confirmProjectRunExecution("task", ref))
      );
      await assertRejects(() => broker.handle(f.request, f.context));
    } finally {
      await broker.close();
    }
  });

  it("retains in-flight admission work through shutdown without allocating", async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>(), admission = Promise.withResolvers<Response>();
    const broker = createInstalledProjectRunBroker({
      ...f.options,
      fetch() {
        entered.resolve();
        return admission.promise;
      },
      pool: { maxActive: 1, createSession: f.options.sessions.start.bind(f.options.sessions) },
    });
    const call = broker.handle(f.request, f.context);
    const rejected = assertRejects(() => call);
    await entered.promise;
    const second = await fixture();
    await assertRejects(
      () => broker.handle(second.request, second.context),
      Error,
      "capacity exceeded",
    );
    let closed = false;
    const closing = broker.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(closed, false);
    admission.resolve(new Response(null, { status: 409 }));
    await rejected;
    await closing;
    assertEquals(f.order.includes("allocate"), false);
    assertEquals(broker.preparing, 0);
  });
  it("selects the installed source then admits, installs, executes and releases", async () => {
    const f = await fixture();
    assertEquals(await f.call(), {
      status: 200,
      headers: [["x-veryfront-runtime-name", "captured-runtime"]],
      body: { result: "done" },
    });
    assertEquals(f.order, [
      "admission",
      "allocate",
      "runtime.install",
      "accept",
      "project.run.execute",
      "release",
    ]);
  });
  for (const refusal of ["missing-source", "denied", "stopped"] as const) {
    it(`does not allocate for ${refusal}`, async () => {
      const f = await fixture(refusal);
      await assertRejects(f.call);
      assertEquals(f.order, refusal === "denied" ? ["admission"] : []);
    });
  }
});
