import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
import {
  claimManagedBrokerAdmission,
  redeemManagedSelectorReceipt,
  requestManagedSelectorChallenge,
  requestManagedSelectorSourceChallenge,
} from "./managed-broker-admission.ts";

const projectId = "11111111-1111-4111-8111-111111111111",
  canonicalRunId = "22222222-2222-4222-8222-222222222222",
  nonce = "33333333-3333-4333-8333-333333333333";
// Routing hints only: canonical ingress and the API separately verify both credentials.
const terminal = `header.${
  btoa(
    JSON.stringify({
      runId: "run-owned",
      canonicalRunId,
      dispatchNonce: nonce,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
    }),
  )
}.signature`;
const input = () => ({
  apiUrl: "https://api.example.test",
  authToken: "private-execution-token",
  terminalAuthToken: terminal,
  projectId,
  runId: "run-owned",
  canonicalRunId,
  latestEventId: 3,
  latestExternalEventSequence: 2,
  signal: new AbortController().signal,
});
const receipt = () => ({
  version: 1,
  accepted: true,
  identity: { project_id: projectId, canonical_run_id: canonicalRunId, public_run_id: "run-owned" },
  generation: { worker_id: "worker", dispatch_nonce: nonce, transport_recovery_attempt: 0 },
  lease_remaining_ms: 1000,
  acknowledged_event_id: 3,
  acknowledged_external_sequence: 2,
});

describe("managed broker API admission", () => {
  it("sends only consuming-run authority and the exact cursor, without redirects or retries", async () => {
    let calls = 0;
    await claimManagedBrokerAdmission({
      ...input(),
      fetch: (url, init) => {
        calls++;
        assertEquals(
          String(url),
          `https://api.example.test/runs/${canonicalRunId}/runtime/admission`,
        );
        assertEquals(init?.method, "POST");
        assertEquals(init?.redirect, "error");
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization"), "Bearer private-execution-token");
        assertEquals(headers.get("x-veryfront-run-terminal-token"), terminal);
        assertEquals(JSON.parse(String(init?.body)), {
          latest_event_id: 3,
          latest_external_event_sequence: 2,
        });
        return Promise.resolve(Response.json(receipt()));
      },
    });
    assertEquals(calls, 1);
  });
  it("refuses exhausted and invalid admission budgets before making a request", async () => {
    let calls = 0;
    for (const timeoutMs of [0, -1, Number.NaN]) {
      await assertRejects(() =>
        claimManagedBrokerAdmission({
          ...input(),
          timeoutMs,
          fetch: () => {
            calls++;
            return Promise.resolve(Response.json(receipt()));
          },
        })
      );
    }
    assertEquals(calls, 0);
  });
  for (const field of ["project", "run", "generation", "cursor"] as const) {
    it(`refuses an unbound ${field} receipt`, async () => {
      const value = receipt();
      if (field === "project") value.identity.project_id = canonicalRunId;
      if (field === "run") value.identity.public_run_id = "foreign-run";
      if (field === "generation") value.generation.dispatch_nonce = projectId;
      if (field === "cursor") value.acknowledged_external_sequence = 3;
      const error = await assertRejects(() =>
        claimManagedBrokerAdmission({
          ...input(),
          fetch: () => Promise.resolve(Response.json(value)),
        })
      );
      assert(error instanceof BrokerIngressError);
      assertEquals(error.status, 403);
    });
  }
  it("refuses oversized and malformed success bodies", async () => {
    for (
      const body of [
        "x".repeat(16 * 1024 + 1),
        "not-json",
        JSON.stringify({ ...receipt(), accepted: false }),
      ]
    ) {
      const error = await assertRejects(() =>
        claimManagedBrokerAdmission({
          ...input(),
          fetch: () => Promise.resolve(new Response(body)),
        })
      );
      assert(error instanceof BrokerIngressError);
      assertEquals(error.status, 503);
    }
  });
  it("retains a private transport diagnostic and never retries an ambiguous claim", async () => {
    const diagnostic = new Error("private transport diagnostic");
    let calls = 0;
    const error = await assertRejects(() =>
      claimManagedBrokerAdmission({
        ...input(),
        fetch: () => {
          calls++;
          return Promise.reject(diagnostic);
        },
      })
    );
    assert(error instanceof BrokerIngressError);
    assertEquals(error.message, "BROKER_UNAVAILABLE");
    assertStrictEquals(error.cause, diagnostic);
    assertEquals(calls, 1);
  });
  it("cancels an unread response when the caller aborts immediately after headers", async () => {
    const controller = new AbortController();
    let canceled = false;
    const error = await assertRejects(() =>
      claimManagedBrokerAdmission({
        ...input(),
        signal: controller.signal,
        fetch: () => {
          controller.abort(new Error("private caller stop"));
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
    assert(error instanceof BrokerIngressError);
    assertEquals(canceled, true);
  });
  for (const failure of ["synchronous", "asynchronous"] as const) {
    it(`preserves a conflict when response cancellation fails ${failure}ly`, async () => {
      const response = new Response("unread", { status: 409 });
      let cancellations = 0;
      Object.defineProperty(response.body, "cancel", {
        value() {
          cancellations++;
          const diagnostic = new Error("private response disposal failure");
          if (failure === "synchronous") throw diagnostic;
          return Promise.reject(diagnostic);
        },
      });
      const error = await assertRejects(() =>
        claimManagedBrokerAdmission({
          ...input(),
          fetch: () => Promise.resolve(response),
        })
      );
      assert(error instanceof BrokerIngressError);
      assertEquals(
        error.status,
        409,
        "Response cleanup must preserve duplicate-dispatch rejection",
      );
      assertEquals(error.errorCode, "BROKER_RUN_NOT_ACTIVE");
      assertEquals(cancellations, 1, "Dispose the refused response once without retrying cleanup");
    });
  }
});

const credentialHeader = "X-Veryfront-Managed-Executor-Broker-Credential";
Deno.test("managed admission reads a fresh broker credential only for the fixed API header", async () => {
  let reads = 0;
  const seen: (string | null)[] = [];
  for (const enabled of [false, true, true]) {
    await claimManagedBrokerAdmission({
      ...input(),
      ...(enabled
        ? { readBrokerCredential: () => Promise.resolve("head.body.sig" + (++reads)) }
        : {}),
      fetch: (_url, init) => {
        seen.push(new Headers(init?.headers).get(credentialHeader));
        assertEquals(init?.redirect, "error");
        assert(!String(init?.body).includes("head.body"));
        return Promise.resolve(Response.json(receipt()));
      },
    });
  }
  assertEquals(seen, [null, "head.body.sig1", "head.body.sig2"]);
});

Deno.test("a configured broker never falls back to unverified admission", async () => {
  let sent = 0;
  for (
    const readBrokerCredential of [
      () => Promise.reject(new Error("private-path")),
      ...["", "bad", "one.two.three\n", "a.b." + "c".repeat(8192)].map((value) => () =>
        Promise.resolve(value)
      ),
      () => new Promise<string>(() => {}),
    ]
  ) {
    const error = await assertRejects(() =>
      claimManagedBrokerAdmission({
        ...input(),
        timeoutMs: 40,
        readBrokerCredential,
        fetch: () => {
          sent++;
          return Promise.resolve(Response.json(receipt()));
        },
      }), BrokerIngressError);
    assert(error instanceof BrokerIngressError);
    assertEquals(error.cause, undefined);
  }
  assertEquals(sent, 0);
});

Deno.test("admission transport failures cannot expose broker headers in error causes", async () => {
  const error = await assertRejects(() =>
    claimManagedBrokerAdmission({
      ...input(),
      readBrokerCredential: () => Promise.resolve("host.synthetic.credential"),
      fetch: (_url, init) =>
        Promise.reject(new Error(new Headers(init?.headers).get(credentialHeader)!)),
    }), BrokerIngressError);
  assert(error instanceof BrokerIngressError);
  assertEquals(error.cause, undefined);
  assertEquals(error.message, "BROKER_UNAVAILABLE");
});

describe("managed selector challenge", () => {
  const challenge = { version: 1, nonce: crypto.randomUUID(), binding_sha256: "a".repeat(64) };
  const request = () => ({
    ...input(),
    readBrokerCredential: () => Promise.resolve("broker.synthetic.token"),
  });
  const source = {
    project_id: crypto.randomUUID(),
    release_id: crypto.randomUUID(),
    entrypoint: "agents/synthetic.ts",
    manifest_hash: "b".repeat(64),
    entrypoint_hash: "c".repeat(64),
  };
  const fingerprinted = { ...challenge, version: 2, source_fingerprint: source };

  it("requests only the retained source fingerprint through the paired broker", async () => {
    const value = await requestManagedSelectorSourceChallenge({
      ...request(),
      fetch: (url, init) => {
        assertEquals(
          String(url),
          `https://api.example.test/runs/${canonicalRunId}/runtime/selector-challenges`,
        );
        assertEquals(JSON.parse(String(init?.body)), { include_source_fingerprint: true });
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization")?.split(" ")[1], input().authToken);
        assertEquals(headers.get("x-veryfront-run-terminal-token"), terminal);
        assertEquals(headers.get(credentialHeader), "broker.synthetic.token");
        return Promise.resolve(Response.json(fingerprinted));
      },
    });
    assertEquals(value, {
      nonce: challenge.nonce,
      bindingSha256: challenge.binding_sha256,
      sourceFingerprint: {
        projectId: source.project_id,
        releaseId: source.release_id,
        entrypoint: source.entrypoint,
        manifestHash: source.manifest_hash,
        entrypointHash: source.entrypoint_hash,
      },
    });
  });
  it("rejects version substitution and malformed or expanded fingerprints without fallback", async () => {
    await assertRejects(() =>
      requestManagedSelectorChallenge({
        ...request(),
        fetch: () => Promise.resolve(Response.json(fingerprinted)),
      }), BrokerIngressError);
    for (
      const body of [
        challenge,
        { ...fingerprinted, nonce },
        { ...fingerprinted, binding_sha256: "A".repeat(64) },
        { ...fingerprinted, selector: true },
        { ...fingerprinted, source_fingerprint: undefined },
        ...[
          { project_id: "bad" },
          { release_id: "bad" },
          { entrypoint: "" },
          { entrypoint: "x".repeat(1025) },
          { manifest_hash: "D".repeat(64) },
          { entrypoint_hash: "a".repeat(63) },
          { content: "private" },
        ].map((patch) => ({ ...fingerprinted, source_fingerprint: { ...source, ...patch } })),
      ]
    ) {
      let calls = 0;
      const error = await assertRejects(() =>
        requestManagedSelectorSourceChallenge({
          ...request(),
          fetch: () => {
            calls++;
            return Promise.resolve(Response.json(body));
          },
        }), BrokerIngressError);
      assert(error instanceof BrokerIngressError);
      assertEquals(error.cause, undefined);
      assertEquals(calls, 1);
    }
  });
  it("requires the workload credential before requesting a fingerprint", async () => {
    let calls = 0;
    await assertRejects(() =>
      requestManagedSelectorSourceChallenge({
        ...request(),
        readBrokerCredential: undefined as never,
        fetch: () => {
          calls++;
          return Promise.resolve(Response.json(fingerprinted));
        },
      }), BrokerIngressError);
    assertEquals(calls, 0);
  });
  it("uses the paired run and workload credentials without forwarding caller claims", async () => {
    let calls = 0;
    const value = await requestManagedSelectorChallenge({
      ...request(),
      fetch: (url, init) => {
        calls++;
        assertEquals(
          String(url),
          `https://api.example.test/runs/${canonicalRunId}/runtime/selector-challenges`,
        );
        assertEquals(init?.method, "POST");
        assertEquals(init?.redirect, "error");
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization"), "Bearer private-execution-token");
        assertEquals(headers.get("x-veryfront-run-terminal-token"), terminal);
        assertEquals(headers.get(credentialHeader), "broker.synthetic.token");
        assertEquals(headers.get("content-type"), "application/json");
        assertEquals(init?.body, "{}");
        return Promise.resolve(Response.json(challenge));
      },
    });
    assertEquals(value, { nonce: challenge.nonce, bindingSha256: challenge.binding_sha256 });
    assertEquals(calls, 1);
  });
  it("fails closed before sending missing, malformed or substituted credentials", async () => {
    let calls = 0;
    for (
      const patch of [
        { runId: "foreign" },
        { canonicalRunId: projectId },
        { terminalAuthToken: "synthetic-confidential-value" },
        { authToken: "" },
        { readBrokerCredential: undefined as never },
        { readBrokerCredential: () => Promise.resolve("synthetic-confidential-value") },
        { apiUrl: "http://localhost" },
        { signal: AbortSignal.abort(new Error("synthetic-confidential-value")) },
        { timeoutMs: 0 },
      ]
    ) {
      const error = await assertRejects(() =>
        requestManagedSelectorChallenge({
          ...request(),
          ...patch,
          fetch: () => {
            calls++;
            return Promise.resolve(Response.json(challenge));
          },
        })
      );
      assert(error instanceof Error);
      assert(!error.message.includes("synthetic-confidential-value"));
      assertEquals(error.cause, undefined);
    }
    assertEquals(calls, 0);
  });
  it("discards malformed challenges and response details without retry", async () => {
    for (
      const response of [
        Response.json({ ...challenge, nonce: "synthetic-confidential-value" }),
        Response.json({ ...challenge, version: 2 }),
        Response.json({ ...challenge, binding_sha256: "A".repeat(64) }),
        Response.json({ ...challenge, selector: "synthetic-confidential-value" }),
        Response.json({ ...challenge, nonce }),
        new Response("synthetic-confidential-value"),
        new Response("synthetic-confidential-value", { status: 409 }),
      ]
    ) {
      let calls = 0;
      const error = await assertRejects(() =>
        requestManagedSelectorChallenge({
          ...request(),
          fetch: () => {
            calls++;
            return Promise.resolve(response);
          },
        })
      );
      assert(error instanceof BrokerIngressError);
      assert(!error.message.includes("synthetic-confidential-value"));
      assertEquals(error.cause, undefined);
      assertEquals(calls, 1);
    }
  });
  it("bounds the credential read by the remaining run budget", async () => {
    let calls = 0;
    const error = await assertRejects(() =>
      requestManagedSelectorChallenge({
        ...request(),
        timeoutMs: 5,
        readBrokerCredential: () => new Promise<string>(() => {}),
        fetch: () => {
          calls++;
          return Promise.resolve(Response.json(challenge));
        },
      })
    );
    assert(error instanceof BrokerIngressError);
    assertEquals(calls, 0);
  });
});

describe("managed selector receipt transport", () => {
  const digest = "d".repeat(64);
  const signed = { payload: "signed-observation", signature: "a".repeat(86) };
  it("rejects malformed, unpaired and expired submissions before transport", async () => {
    let calls = 0;
    const request = {
      ...input(),
      readBrokerCredential: () => Promise.resolve("broker.workload.credential"),
      fetch: () => {
        calls++;
        return Promise.resolve(Response.json({ version: 1, selector_sha256: digest }));
      },
    };
    for (
      const invalid of [
        true,
        { ...signed, extra: true },
        { ...signed, payload: "x".repeat(16385) },
        { ...signed, signature: "" },
      ]
    ) {
      await assertRejects(() => redeemManagedSelectorReceipt(request, invalid, digest));
    }
    for (
      const change of [{ canonicalRunId: crypto.randomUUID() }, { runId: "other" }, {
        timeoutMs: 0,
      }, { apiUrl: "http://api.example.test" }]
    ) {
      await assertRejects(() =>
        redeemManagedSelectorReceipt({ ...request, ...change }, signed, digest)
      );
    }
    assertEquals(calls, 0);
  });

  it("never retries an ambiguous redemption or accepts a redirect or wrong response", async () => {
    for (
      const response of [
        Response.redirect("https://example.test/"),
        new Response(null, { status: 409 }),
        Response.json({ version: 2, selector_sha256: digest }),
        Response.json({ version: 1, selector_sha256: "d".repeat(65) }),
        Response.json({ version: 1, selector_sha256: digest, confidential: "private-data" }),
      ]
    ) {
      let calls = 0;
      const error = await assertRejects(() =>
        redeemManagedSelectorReceipt(
          {
            ...input(),
            readBrokerCredential: () => Promise.resolve("broker.workload.credential"),
            fetch: () => {
              calls++;
              return Promise.resolve(response);
            },
          },
          signed,
          digest,
        ), BrokerIngressError);
      assertEquals(calls, 1);
      assertEquals(String(error).includes("private-data"), false);
    }
  });
});
