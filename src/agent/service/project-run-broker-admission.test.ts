import { runtimeAdmissionEndpoint } from "./runtime-admission-transport.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  claimProjectRunBrokerAdmission,
  observeProjectRunBrokerAdmission,
} from "./project-run-broker-admission.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
const projectId = "11111111-1111-4111-8111-111111111111",
  canonicalRunId = "22222222-2222-4222-8222-222222222222",
  attemptId = "33333333-3333-4333-8333-333333333333";
const reference = () => ({
  version: 1 as const,
  projectId,
  environmentId: "44444444-4444-4444-8444-444444444444",
  releaseId: "55555555-5555-4555-8555-555555555555",
  deploymentId: "66666666-6666-4666-8666-666666666666",
  configurationId: `configuration-${"a".repeat(64)}`,
});
const input = () => ({
  apiUrl: "https://api.example.test/v3/",
  authToken: "private-invocation",
  eventToken: "private-writer",
  projectId,
  canonicalRunId,
  runId: "run_captured",
  kind: "task" as const,
  attemptId,
  requestSha256: "b".repeat(64),
  runtimeConfiguration: reference(),
  signal: new AbortController().signal,
});
const receipt = () => ({
  version: 1,
  accepted: true,
  identity: {
    project_id: projectId,
    canonical_run_id: canonicalRunId,
    public_run_id: "run_captured",
    kind: "task",
  },
  attempt_id: attemptId,
  request_sha256: "b".repeat(64),
  runtime_configuration: reference(),
  expires_at: "2099-01-01T00:00:00.000Z",
  execution_expires_at: new Date(Date.now() + 600000).toISOString(),
});

describe("project-run broker admission", () => {
  it("normalizes only trailing slashes, including slash-heavy host paths", () => {
    for (const suffix of ["", "/", "/".repeat(20000)]) {
      assertEquals(
        runtimeAdmissionEndpoint(
          `https://api.example/v3${suffix}`,
          canonicalRunId,
          "project-admission",
        ),
        `https://api.example/v3/runs/${canonicalRunId}/runtime/project-admission`,
      );
    }
    const base = `https://api.example/${"/".repeat(20000)}tail`;
    assertEquals(
      runtimeAdmissionEndpoint(base, canonicalRunId, "admission"),
      `${base}/runs/${canonicalRunId}/runtime/admission`,
    );
  });

  it("observes through the read-only endpoint without consuming again", async () => {
    let calls = 0;
    await observeProjectRunBrokerAdmission({
      ...input(),
      fetch(url) {
        calls++;
        assertEquals(
          String(url),
          `https://api.example.test/v3/runs/${canonicalRunId}/runtime/project-admission/observe`,
        );
        return Promise.resolve(Response.json(receipt()));
      },
    });
    assertEquals(calls, 1);
  });

  it("sends only the paired execution credentials, digest and exact reference once", async () => {
    let calls = 0;
    const result = await claimProjectRunBrokerAdmission({
      ...input(),
      fetch: (url, init) => {
        calls++;
        assertEquals(
          String(url),
          `https://api.example.test/v3/runs/${canonicalRunId}/runtime/project-admission`,
        );
        assertEquals(init?.method, "POST");
        assertEquals(init?.redirect, "error");
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization"), "Bearer private-invocation");
        assertEquals(headers.get("x-veryfront-run-event-token"), "private-writer");
        assertEquals(JSON.parse(String(init?.body)), {
          request_sha256: "b".repeat(64),
          runtime_configuration: reference(),
        });
        return Promise.resolve(Response.json(receipt()));
      },
    });
    assertEquals(result.expiresAtMs, Date.parse("2099-01-01T00:00:00.000Z"));
    assert(result.executionExpiresAtMs > Date.now());
    assertEquals(calls, 1);
  });
  it("accepts a matching workflow receipt", async () => {
    await claimProjectRunBrokerAdmission({
      ...input(),
      kind: "workflow",
      fetch: () =>
        Promise.resolve(
          Response.json({ ...receipt(), identity: { ...receipt().identity, kind: "workflow" } }),
        ),
    });
  });
  for (
    const field of [
      "project",
      "canonical",
      "public",
      "kind",
      "attempt",
      "digest",
      "configuration",
    ] as const
  ) {
    it(`refuses a mismatched ${field} receipt`, async () => {
      const value = receipt();
      if (field === "project") value.identity.project_id = canonicalRunId;
      if (field === "canonical") value.identity.canonical_run_id = projectId;
      if (field === "public") value.identity.public_run_id = "run_other";
      if (field === "kind") value.identity.kind = "workflow";
      if (field === "attempt") value.attempt_id = projectId;
      if (field === "digest") value.request_sha256 = "c".repeat(64);
      if (field === "configuration") value.runtime_configuration.deploymentId = projectId;
      const error = await assertRejects(() =>
        claimProjectRunBrokerAdmission({
          ...input(),
          fetch: () => Promise.resolve(Response.json(value)),
        })
      );
      assert(error instanceof BrokerIngressError);
      assertEquals(error.status, 403);
    });
  }
  it("refuses expired admission and unsupported response shapes", async () => {
    for (
      const value of [
        { ...receipt(), expires_at: "2000-01-01T00:00:00.000Z" },
        { ...receipt(), execution_expires_at: "2000-01-01T00:00:00.000Z" },
        { ...receipt(), execution_expires_at: new Date(Date.now() + 172800000).toISOString() },
        {
          ...receipt(),
          accepted: false,
        },
        { ...receipt(), credentials: "private-unexpected" },
      ]
    ) {
      await assertRejects(() =>
        claimProjectRunBrokerAdmission({
          ...input(),
          fetch: () => Promise.resolve(Response.json(value)),
        })
      );
    }
  });
  it("keeps the original selection when a host callback mutates its input during transport", async () => {
    const value = input();
    await claimProjectRunBrokerAdmission({
      ...value,
      fetch: () => {
        value.runtimeConfiguration.deploymentId = projectId;
        value.projectId = canonicalRunId;
        return Promise.resolve(Response.json(receipt()));
      },
    });
  });
  it("refuses invalid authority and endpoint selection before network IO", async () => {
    let calls = 0;
    for (
      const override of [
        { authToken: "" },
        { eventToken: "bad\nwriter" },
        { apiUrl: "https://user:private@api.example.test" },
        { apiUrl: "http://untrusted.example.test" },
        { apiUrl: "https://api.example.test/?redirect=foreign" },
        { timeoutMs: 0 },
      ]
    ) {
      await assertRejects(() =>
        claimProjectRunBrokerAdmission({
          ...input(),
          ...override,
          fetch: () => {
            calls++;
            return Promise.resolve(Response.json(receipt()));
          },
        })
      );
    }
    assertEquals(calls, 0);
  });
  it("never retries a conflict or ambiguous transport failure", async () => {
    for (const status of [409, 503]) {
      let calls = 0;
      const error = await assertRejects(() =>
        claimProjectRunBrokerAdmission({
          ...input(),
          fetch: () => {
            calls++;
            return Promise.resolve(new Response("private failure detail", { status }));
          },
        })
      );
      assert(error instanceof BrokerIngressError);
      assertEquals(calls, 1);
      assert(!error.message.includes("private failure"));
    }
  });
  it("bounds admission while the response body stalls and cancels its reader", async () => {
    let canceled = false;
    const error = await assertRejects(() =>
      claimProjectRunBrokerAdmission({
        ...input(),
        timeoutMs: 20,
        fetch: () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                cancel() {
                  canceled = true;
                },
              }),
            ),
          ),
      })
    );
    assert(error instanceof BrokerIngressError);
    assertEquals(error.status, 503);
    assertEquals(canceled, true);
  });
  it("rejects oversized bodies and cancels unread responses after caller cancellation", async () => {
    await assertRejects(() =>
      claimProjectRunBrokerAdmission({
        ...input(),
        fetch: () => Promise.resolve(new Response("x".repeat(16385))),
      })
    );
    const owner = new AbortController();
    let canceled = false;
    await assertRejects(() =>
      claimProjectRunBrokerAdmission({
        ...input(),
        signal: owner.signal,
        fetch: () => {
          owner.abort();
          return Promise.resolve(
            new Response(
              new ReadableStream({
                cancel() {
                  canceled = true;
                },
              }),
            ),
          );
        },
      })
    );
    assertEquals(canceled, true);
  });
});
