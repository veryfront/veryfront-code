import { createInstalledProjectRunBroker } from "./installed-project-run-broker.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInstalledProjectRunDispatcher } from "./installed-project-run-dispatcher.ts";
import { fixture, projectId } from "./installed-project-run-dispatcher.test-helpers.ts";
import { createControlPlaneSignature } from "../handlers/request/internal-agent-run.test-helpers.ts";

describe("installed project-run dispatcher", () => {
  it("keeps the stop credential off the executor wire while retaining host stop authority", async () => {
    const f = await fixture("ok", { result: "done" }, true, { probeStatus: true });
    await f.call();
    assertEquals(f.contextText.includes("private-stop"), false);
    const context = JSON.parse(f.contextText);
    assertEquals(Object.hasOwn(context.credentials, "stopToken"), false);
    assertEquals(Object.hasOwn(context, "hostStopExpiresAt"), false);
    assertEquals(context.installation.hostStopExpiresAt, null);
    assertEquals(context.installation.hostTaskAdmission, true);
    assertEquals(f.outbound.slice(1).map((r) => r.headers.get("authorization")), [
      "Bearer private-stop",
      "Bearer private-stop",
      "Bearer private-stop",
    ]);
  });
  it("sends only the stop observer expiry in milliseconds for a timed capability", async () => {
    const stopToken = `test.${btoa(JSON.stringify({ exp: 1900000000 }))}.signature`;
    const f = await fixture("ok", { result: "done" }, false, { stopToken });
    await f.call();
    assertEquals(f.contextText.includes(stopToken), false);
    assertEquals(JSON.parse(f.contextText).installation.hostStopExpiresAt, 1900000000000);
  });
  it("uses the canonical ID for events and the signed public ID for stop operations", async () => {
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
          "https://api.example.test/runs/run-installed/cancellation-ack",
          "POST",
          "Bearer private-stop",
        ],
        [
          "https://api.example.test/runs/run-installed/pause-ack",
          "POST",
          "Bearer private-stop",
        ],
      ],
    );
  });
  it("binds both observation appends to the canonical run and its event writer", async () => {
    const observationDigest = "ab".repeat(32);
    const f = await fixture("ok", { result: "done" }, true, {
      observationDigest,
      stopToken: false,
    });
    await f.call();
    assertEquals(
      f.outbound.map((request) => [
        request.url,
        request.method,
        request.headers.get("authorization"),
        request.headers.get("Idempotency-Key"),
      ]),
      ["events", "embedding-contexts"].map((endpoint) => [
        `https://api.example.test/runs/50000000-5000-4000-8000-500000000005/${endpoint}`,
        "POST",
        "Bearer private-writer",
        `project-runtime-observation:${observationDigest}`,
      ]),
    );
  });
  it("reads cancellation status with a bodyless GET bound to the public run", async () => {
    const f = await fixture("ok", { result: "done" }, true, { probeStatus: true });
    await f.call();
    const status = f.outbound.at(-1)!;
    assertEquals(status.url, "https://api.example.test/runs/run-installed/cancellation-status");
    assertEquals(status.method, "GET");
    assertEquals(status.headers.get("authorization"), "Bearer private-stop");
    assertEquals(status.headers.has("content-type"), false);
    assertEquals(status.body, null);
    assertEquals(status.redirect, "error");
    // Bun reports "include" even on a Request constructed with "omit". Check fetch itself.
    assertEquals(f.outboundCredentials, ["omit", "omit", "omit", "omit"]);
    assertEquals(status.headers.has("cookie"), false);
  });
  it("keeps events working without a stop token and rejects all stop operations", async () => {
    const f = await fixture("ok", { result: "done" }, true, {
      stopToken: false,
      probeStatus: true,
    });
    const result = await f.call();
    assertEquals(Object.hasOwn(JSON.parse(f.contextText).installation, "hostStopExpiresAt"), false);
    assertEquals(JSON.parse(f.contextText).installation.hostEvents, true);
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
  it("rejects invalid public stop IDs before admission", async () => {
    for (const runId of ["run%2Fother", "x".repeat(129)]) {
      const f = await fixture("ok", { result: "done" }, true, { runId });
      const error = await assertRejects(f.call, BrokerIngressError);
      assert(error instanceof BrokerIngressError);
      assertEquals(error.status, 400);
      assertEquals(error.errorCode, "BROKER_INGRESS_INVALID_BODY");
      assertEquals(f.order, []);
      assertEquals(f.outbound, []);
    }
  });
  it("rejects normalized dot segments at ingress before admission", async () => {
    for (const runId of [".", ".."]) {
      const f = await fixture("ok", { result: "done" }, true, { runId });
      const error = await assertRejects(f.call, BrokerIngressError);
      assert(error instanceof BrokerIngressError);
      assertEquals(error.status, 403);
      assertEquals(error.errorCode, "BROKER_INGRESS_SCOPE_DENIED");
      assertEquals(f.order, []);
      assertEquals(f.outbound, []);
    }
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
