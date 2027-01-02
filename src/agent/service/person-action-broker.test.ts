import "#veryfront/schemas/_test-setup.ts";
import { getHostedPersonActionCapability } from "#veryfront/agent/hosted/person-action-capability.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
  runWithToolCallAdmissionReceipt,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import type {
  DelegatedRequestWireRequest,
  HostedPersonActionOptions,
  PersonActionWireRequest,
} from "../hosted/project-person-action.ts";
import {
  DELEGATED_REQUESTS_NOT_ENABLED_REASON,
  registerHostedPersonActionCapability,
} from "./person-action-broker.ts";

const canonicalRunId = "30000000-3000-4000-8000-300000000001";
const projectId = "00000000-0000-4000-8000-000000000001";
const credential = "broker.synthetic.credential";
const receipt: AgentRunToolCallAdmissionReceipt = {
  occurrenceId: "40000000-4000-4000-8000-400000000001",
  admissionEventId: "41",
  startEventId: "40",
  toolCallId: "call-1",
  publicToolCallId: "public-call-1",
  projectId,
  runId: canonicalRunId,
};
const action: PersonActionWireRequest = {
  capability: "projects.create",
  method: "POST",
  path: "/projects",
  body: { name: "Docs" },
};

const downstream: DelegatedRequestWireRequest = {
  audience: "https://orders.example.com",
  scope: "orders:write",
  method: "POST",
  url: "https://orders.example.com/v1/orders",
  headers: { accept: "application/json" },
  body: { sku: "A-1" },
};
const delegatedEndpoint = `https://api.example.test/runs/${canonicalRunId}/delegated-requests`;

type Call = { url: string; init: RequestInit };

/** Reads of one approval's status route: `status(value, result)` answers `value`. */
function approvalStatusOf(approvalId: string) {
  return (value: string, result: unknown = null) => () =>
    Response.json({
      approval_id: approvalId,
      status: value,
      expires_at: "2026-12-21T10:10:00.000Z",
      result,
    });
}

function fixture(input: {
  respond?: (call: Call) => Response;
  readBrokerCredential?: (signal: AbortSignal) => Promise<string>;
  /** What the session lends each call, as the managed executor broker passes it. */
  options?: HostedPersonActionOptions;
} = {}) {
  let nowMs = Date.parse("2026-12-21T10:00:00.000Z");
  const sleeps: number[] = [];
  const writer: AdmitExecutorToolCall = () => Promise.resolve(receipt);
  bindToolCallAdmissionOwner(writer, { runId: "run-1", canonicalRunId, projectId });
  const calls: Call[] = [];
  registerHostedPersonActionCapability(writer, {
    apiUrl: "https://api.example.test/",
    writerToken: "run-event-token",
    readBrokerCredential: input.readBrokerCredential ?? (() => Promise.resolve(credential)),
    signal: new AbortController().signal,
    // The approval wait sleeps on a clock the test moves, never on real time.
    clock: {
      now: () => nowMs,
      sleep: (ms) => {
        sleeps.push(ms);
        nowMs += ms;
        return Promise.resolve();
      },
    },
    fetch: (url, init) => {
      const call = { url: String(url), init: init ?? {} };
      calls.push(call);
      return Promise.resolve(
        input.respond?.(call) ??
          Response.json({ status: 201, body: { id: "p-1", name: "Docs" } }),
      );
    },
  });
  const act = getHostedPersonActionCapability(writer)!;
  const signal = new AbortController().signal;
  return {
    writer,
    calls,
    act,
    sleeps,
    /** Run as the admitted tool call does: inside its admission receipt's scope. */
    admitted(
      value: AgentRunToolCallAdmissionReceipt = receipt,
      source: AdmitExecutorToolCall = writer,
    ) {
      return runWithToolCallAdmissionReceipt(
        value,
        () => {},
        () =>
          act({ toolName: "create-project", toolCallId: "call-1", action }, signal, input.options),
        source,
      );
    },
    /** A delegated request, run as the admitted tool call does. */
    delegated(
      request: DelegatedRequestWireRequest = downstream,
      value: AgentRunToolCallAdmissionReceipt = receipt,
      source: AdmitExecutorToolCall = writer,
    ) {
      return runWithToolCallAdmissionReceipt(
        value,
        () => {},
        () =>
          act(
            { toolName: "list-orders", toolCallId: "call-1", delegatedRequest: request },
            signal,
            input.options,
          ),
        source,
      );
    },
  };
}

describe("managed broker person actions", () => {
  it("sends the API exactly the request it takes, with credentials only the broker holds", async () => {
    const f = fixture();
    assertEquals(await f.admitted(), { ok: true, status: 201, body: { id: "p-1", name: "Docs" } });
    assertEquals(f.calls.length, 1);
    const [call] = f.calls;
    assertEquals(
      call!.url,
      `https://api.example.test/runs/${canonicalRunId}/delegated-actions`,
    );
    assertEquals(call!.init.method, "POST");
    assertEquals(call!.init.redirect, "error");
    const headers = new Headers(call!.init.headers);
    assertEquals(headers.get("authorization"), "Bearer run-event-token");
    assertEquals(headers.get("x-veryfront-managed-executor-broker-credential"), credential);
    assertEquals(headers.get("content-type"), "application/json");
    // The API derives the idempotency key from the admitted tool call.
    assertEquals(headers.has("idempotency-key"), false);
    assertEquals(JSON.parse(String(call!.init.body)), {
      capability: "projects.create",
      method: "POST",
      path: "/projects",
      body: { name: "Docs" },
      tool_call_admission: {
        occurrence_id: receipt.occurrenceId,
        admission_event_id: "41",
        start_event_id: "40",
        tool_call_id: "call-1",
        public_tool_call_id: "public-call-1",
        run_id: canonicalRunId,
        project_id: projectId,
      },
    });
  });

  it("refuses a call outside this run's admitted tool call before reaching the API", async () => {
    const f = fixture();
    const other: AdmitExecutorToolCall = () => Promise.resolve(receipt);
    const refused: { ok: boolean; code?: string } = { ok: false, code: "unavailable" };
    const outcomes = [
      await f.act(
        { toolName: "create-project", toolCallId: "call-1", action },
        new AbortController().signal,
      ),
      await f.admitted(receipt, other),
      await f.admitted({ ...receipt, toolCallId: "call-2" }),
      await f.admitted({ ...receipt, runId: "30000000-3000-4000-8000-300000000002" }),
    ];
    for (const outcome of outcomes) {
      assertEquals({ ok: outcome.ok, code: outcome.ok ? undefined : outcome.code }, refused);
    }
    assertEquals(f.calls, []);
  });

  it("reports a broker refusal with its status and the API's own detail", async () => {
    const f = fixture({
      respond: () =>
        Response.json({ status: 403, detail: "The person has not let this agent act for them" }, {
          status: 403,
          headers: { "content-type": "application/problem+json" },
        }),
    });
    assertEquals(await f.admitted(), {
      ok: false,
      code: "refused",
      status: 403,
      reason:
        "Veryfront refused to act for the person (403): The person has not let this agent act for them",
    });
  });

  for (const status of [429, 502, 503]) {
    it(`reports ${status} as unavailable, not as a refusal`, async () => {
      const f = fixture({ respond: () => new Response(null, { status }) });
      const outcome = await f.admitted();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], [
        "unavailable",
        status,
      ]);
    });
  }

  it("answers unavailable without the credential, and on a malformed answer", async () => {
    const noCredential = fixture({
      readBrokerCredential: () => Promise.reject(new Error("/var/run/secrets/admission-token")),
    });
    const outcome = await noCredential.admitted();
    assertEquals(outcome.ok, false);
    assertEquals(JSON.stringify(outcome).includes("admission-token"), false);
    assertEquals(noCredential.calls, []);
    const malformed = fixture({ respond: () => Response.json({ status: 200 }) });
    const malformedOutcome = await malformed.admitted();
    assertEquals(malformedOutcome.ok, false);
  });

  it("is opened once per admission writer, and only for a bound one", () => {
    const unbound: AdmitExecutorToolCall = () => Promise.resolve(receipt);
    const options = {
      apiUrl: "https://api.example.test",
      writerToken: "run-event-token",
      readBrokerCredential: () => Promise.resolve(credential),
      signal: new AbortController().signal,
    };
    assertThrows(() => registerHostedPersonActionCapability(unbound, options), TypeError);
    assertEquals(getHostedPersonActionCapability(unbound), undefined);
    assertEquals(getHostedPersonActionCapability(undefined), undefined);
    const f = fixture();
    assertThrows(() => registerHostedPersonActionCapability(f.writer, options), TypeError);
  });

  describe("a sensitive request the person approves on a card", () => {
    const approvalId = "50000000-5000-4000-8000-500000000001";
    const statusUrl =
      `https://api.example.test/runs/${canonicalRunId}/delegated-actions/approvals/${approvalId}`;
    const approvalRequired = () =>
      Response.json({
        status: 403,
        body: {
          slug: "approval-required",
          detail: "account.invitations.create needs the person's approval.",
          approval_id: approvalId,
          expires_at: "2026-12-21T10:10:00.000Z",
        },
      });
    /** The action answers approval-required; each status read answers the next of `reads`. */
    function waiting(reads: Array<() => Response>, options?: HostedPersonActionOptions) {
      const remaining = [...reads];
      return fixture({
        ...(options ? { options } : {}),
        respond: (call) => {
          if (call.url !== statusUrl) return approvalRequired();
          // The last answer repeats once the others are used.
          const next = remaining.length > 1 ? remaining.shift() : remaining[0];
          return next!();
        },
      });
    }
    const status = approvalStatusOf(approvalId);

    it("waits for the decision, then answers with what the approved request's route answered", async () => {
      const f = waiting([
        status("pending"),
        status("executing"),
        status("executed", { http_status: 201, body: { id: "invitation-1" } }),
      ]);

      assertEquals(await f.admitted(), { ok: true, status: 201, body: { id: "invitation-1" } });
      assertEquals(f.calls.map((call) => call.url), [
        `https://api.example.test/runs/${canonicalRunId}/delegated-actions`,
        statusUrl,
        statusUrl,
        statusUrl,
      ]);
      const read = f.calls[1]!;
      assertEquals(read.init.method, "GET");
      assertEquals(read.init.redirect, "error");
      const headers = new Headers(read.init.headers);
      assertEquals(headers.get("authorization"), "Bearer run-event-token");
      assertEquals(headers.get("x-veryfront-managed-executor-broker-credential"), credential);
      // Backs off as the built-in agent's wait does.
      assertEquals(f.sleeps, [1_000, 2_000, 4_000]);
    });

    it("pauses the session's run budget for the wait only, until the decision settles", async () => {
      for (
        const [final, expected] of [
          [status("executed", { http_status: 201, body: { id: "invitation-1" } }), true],
          [status("expired"), false],
        ] as const
      ) {
        const events: string[] = [];
        let f: ReturnType<typeof waiting> | undefined = undefined;
        f = waiting([status("pending"), final], {
          holdApprovalWait(expiresAtMs, scope) {
            events.push(
              `hold ${new Date(expiresAtMs!).toISOString()}${
                scope?.includesExecution ? " and its execution" : ""
              } after ${f!.calls.length}`,
            );
            return () => events.push(`release after ${f!.calls.length}`);
          },
        });
        const outcome = await f.admitted();
        assertEquals(outcome.ok, expected);
        // Held once the card opened, with the card's expiry and the action's execution;
        // released after the last read.
        assertEquals(events, [
          "hold 2026-12-21T10:10:00.000Z and its execution after 1",
          "release after 3",
        ]);
      }
    });

    it("stops waiting before the session stops, and says the card may still be approved", async () => {
      const events: string[] = [];
      const stopsAt = Date.parse("2026-12-21T10:03:00.000Z");
      const f = waiting([status("pending")], {
        holdApprovalWait() {
          events.push("hold");
          return () => events.push("release");
        },
        sessionStopsAt() {
          // Read before the wait is held (the budget left to report) and once it is (the pause).
          events.push("stops at");
          return stopsAt;
        },
      });
      const outcome = await f.admitted();
      assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
      assertEquals(
        !outcome.ok && outcome.reason?.startsWith(
          "This run reached its time limit before the person decided, so it stopped waiting. " +
            "The approval card may still be open",
        ),
        true,
      );
      assertEquals(events, ["stops at", "hold", "stops at", "release"]);
      // A minute before the session stops, from when the card opened at 10:00.
      assertEquals(f.sleeps.reduce((sum, ms) => sum + ms, 0), 2 * 60_000);
    });

    it("pauses nothing for a request that needs no approval", async () => {
      const events: string[] = [];
      const f = fixture({
        options: {
          holdApprovalWait() {
            events.push("hold");
            return () => events.push("release");
          },
        },
      });
      assertEquals((await f.admitted()).ok, true);
      assertEquals(events, []);
    });

    it("answers the route's refusal when the approved request was refused as it ran", async () => {
      const f = waiting([
        status("failed", { http_status: 409, body: { slug: "state-conflict" } }),
      ]);
      assertEquals(await f.admitted(), { ok: true, status: 409, body: { slug: "state-conflict" } });
    });

    it("refuses clearly when the person denies, and when the card expires", async () => {
      const denied = await waiting([status("denied", { comment: "Wrong destination." })])
        .admitted();
      assertEquals(
        !denied.ok && denied.reason?.endsWith('Person’s comment: "Wrong destination."'),
        true,
      );
      assertEquals(denied.ok ? undefined : [denied.code, denied.status], ["refused", 403]);
      assertEquals(
        !denied.ok &&
          denied.reason?.startsWith("The person denied this request. Nothing was changed."),
        true,
      );
      const expired = await waiting([status("expired")]).admitted();
      assertEquals(expired.ok ? undefined : [expired.code, expired.status], ["refused", 403]);
      assertEquals(
        !expired.ok &&
          expired.reason?.startsWith("The approval card expired before the person decided."),
        true,
      );
    });

    it("refuses an approved request Veryfront did not run, as when the agent's consent ended", async () => {
      const outcome = await waiting([
        status("failed", { reason: "customer_agent_not_consented" }),
      ]).admitted();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["refused", 403]);
      assertEquals(JSON.stringify(outcome).includes("customer_agent_not_consented"), false);
    });

    it("answers unavailable when the outcome is not known, or the approval can no longer be read", async () => {
      for (
        const reads of [
          [status("unknown")],
          [() => new Response(null, { status: 404 })],
        ]
      ) {
        const outcome = await waiting(reads).admitted();
        assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
        assertEquals(!outcome.ok && outcome.reason?.includes("Check whether it happened"), true);
      }
    });

    it("stops waiting once the card's lifetime has passed", async () => {
      const f = waiting([status("pending")]);
      const outcome = await f.admitted();
      assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
      // Ten minutes and the read grace, and no more.
      const waited = f.sleeps.reduce((sum, ms) => sum + ms, 0);
      assertEquals(waited >= 10 * 60_000 && waited <= 10 * 60_000 + 15_000, true);
    });

    it("passes any other 403 from the route through as the route's answer", async () => {
      const f = fixture({
        respond: () => Response.json({ status: 403, body: { slug: "forbidden", detail: "No" } }),
      });
      assertEquals(await f.admitted(), {
        ok: true,
        status: 403,
        body: { slug: "forbidden", detail: "No" },
      });
      assertEquals(f.calls.length, 1);
    });
  });
});

describe("managed broker delegated requests", () => {
  const answered = () =>
    Response.json({
      status: 201,
      headers: { "content-type": "application/json", etag: '"v1"' },
      body: { id: "order-1" },
    });

  it("sends the API exactly the request it takes, with credentials only the broker holds", async () => {
    const f = fixture({ respond: answered });
    assertEquals(await f.delegated(), {
      ok: true,
      status: 201,
      headers: { "content-type": "application/json", etag: '"v1"' },
      body: { id: "order-1" },
    });
    assertEquals(f.calls.length, 1);
    const [call] = f.calls;
    assertEquals(call!.url, delegatedEndpoint);
    assertEquals(call!.init.method, "POST");
    assertEquals(call!.init.redirect, "error");
    const headers = new Headers(call!.init.headers);
    assertEquals(headers.get("authorization"), "Bearer run-event-token");
    assertEquals(headers.get("x-veryfront-managed-executor-broker-credential"), credential);
    assertEquals(headers.get("content-type"), "application/json");
    // The API derives the idempotency key from the admitted tool call and the request.
    assertEquals(headers.has("idempotency-key"), false);
    // The run is in the path; the API's route refuses it in the body.
    assertEquals(JSON.parse(String(call!.init.body)), {
      audience: "https://orders.example.com",
      scope: "orders:write",
      method: "POST",
      url: "https://orders.example.com/v1/orders",
      headers: { accept: "application/json" },
      body: { sku: "A-1" },
      await_approval: true,
      tool_call_admission: {
        occurrence_id: receipt.occurrenceId,
        admission_event_id: "41",
        start_event_id: "40",
        tool_call_id: "call-1",
        public_tool_call_id: "public-call-1",
        run_id: canonicalRunId,
        project_id: projectId,
      },
    });
  });

  it("leaves out headers and a body the tool did not send", async () => {
    const f = fixture({ respond: answered });
    await f.delegated({
      audience: "https://orders.example.com",
      scope: "orders:read",
      method: "GET",
      url: "https://orders.example.com/v1/orders",
    });
    const sent = JSON.parse(String(f.calls[0]!.init.body));
    assertEquals([Object.hasOwn(sent, "headers"), Object.hasOwn(sent, "body")], [false, false]);
    // Harmless on a read scope: the API waits on an approval only for a sensitive one.
    assertEquals(sent.await_approval, true);
  });

  it("refuses a call outside this run's admitted tool call before reaching the API", async () => {
    const f = fixture({ respond: answered });
    const other: AdmitExecutorToolCall = () => Promise.resolve(receipt);
    const outcomes = [
      await f.act(
        { toolName: "list-orders", toolCallId: "call-1", delegatedRequest: downstream },
        new AbortController().signal,
      ),
      await f.delegated(downstream, receipt, other),
      await f.delegated(downstream, { ...receipt, toolCallId: "call-2" }),
    ];
    for (const outcome of outcomes) {
      assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
    }
    assertEquals(f.calls, []);
  });

  it("says downstream requests are not enabled when the API does not serve the route", async () => {
    const f = fixture({
      respond: () =>
        Response.json({ status: 404, detail: "Not found" }, {
          status: 404,
          headers: { "content-type": "application/problem+json" },
        }),
    });
    assertEquals(await f.delegated(), {
      ok: false,
      code: "not_enabled",
      status: 404,
      reason: DELEGATED_REQUESTS_NOT_ENABLED_REASON,
    });
  });

  it("says so for any 404 without a detail, as an absent route answers", async () => {
    const f = fixture({ respond: () => new Response(null, { status: 404 }) });
    const outcome = await f.delegated();
    assertEquals(outcome.ok ? undefined : outcome.code, "not_enabled");
  });

  for (
    const [status, detail] of [
      [403, "The person has not consented to orders:write of this audience"],
      [400, "The header cookie may not be sent"],
      [404, "Run not found"],
    ] as const
  ) {
    it(`reports a ${status} broker refusal with its status and the API's own detail`, async () => {
      const f = fixture({
        respond: () =>
          Response.json({ status, detail }, {
            status,
            headers: { "content-type": "application/problem+json" },
          }),
      });
      assertEquals(await f.delegated(), {
        ok: false,
        code: "refused",
        status,
        reason: `Veryfront refused the delegated request (${status}): ${detail}`,
      });
    });
  }

  for (const status of [429, 500, 502, 504]) {
    it(`reports ${status} as unavailable, not as a refusal`, async () => {
      const f = fixture({ respond: () => new Response(null, { status }) });
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], [
        "unavailable",
        status,
      ]);
    });
  }

  it("passes the audience's own 403 through, and waits on no approval for it", async () => {
    const bodies: Array<Record<string, string>> = [
      { error: "forbidden", detail: "This order belongs to someone else" },
      // Shaped like the API's approval, but the audience's own answer: never a card.
      {
        slug: "approval-required",
        approval_id: "50000000-5000-4000-8000-500000000001",
        expires_at: "2026-12-21T10:10:00.000Z",
      },
    ];
    for (const body of bodies) {
      const f = fixture({ respond: () => Response.json({ status: 403, headers: {}, body }) });
      assertEquals(await f.delegated(), { ok: true, status: 403, headers: {}, body });
      assertEquals(f.calls.length, 1);
      assertEquals(f.sleeps, []);
    }
  });

  for (
    const [status, reason, slug] of [
      [403, "approval_denied", "authorization-denied"],
      [403, "approval_expired", "authorization-denied"],
      [403, "approval_consumed", "authorization-denied"],
      [409, "approval_mismatch", "state-conflict"],
      [409, "approval_pending", "state-conflict"],
      [429, "approval_limit", "rate-limit-exceeded"],
    ] as const
  ) {
    it(`reports the API's ${status} ${reason} as refused, by its reason`, async () => {
      const detail = "The approval of this request refuses it.";
      const f = fixture({
        respond: () =>
          Response.json({ status, slug, reason, detail }, {
            status,
            headers: { "content-type": "application/problem+json", "retry-after": "60" },
          }),
      });
      assertEquals(await f.delegated(), {
        ok: false,
        code: "refused",
        status,
        reason: `Veryfront refused the delegated request (${status}): ${detail}`,
      });
      // Refused, so never tried again and never waited on.
      assertEquals(f.calls.length, 1);
      assertEquals(f.sleeps, []);
    });
  }

  it("reports a 429 without an approval reason as a rate limit, whatever its wording", async () => {
    for (
      const problem of [
        { slug: "rate-limit-exceeded", detail: "Too many delegated requests; retry later" },
        {
          slug: "rate-limit-exceeded",
          detail: "This run already asked for 5 approvals and cannot ask for more",
        },
        // A reason that answers another status is not this refusal.
        { slug: "rate-limit-exceeded", reason: "approval_denied", detail: "Retry later" },
      ]
    ) {
      const f = fixture({
        respond: () =>
          Response.json({ status: 429, ...problem }, {
            status: 429,
            headers: { "content-type": "application/problem+json", "retry-after": "60" },
          }),
      });
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["unavailable", 429]);
    }
  });

  describe("a sensitive request the person approves on a card", () => {
    const approvalId = "50000000-5000-4000-8000-500000000002";
    const statusUrl =
      `https://api.example.test/runs/${canonicalRunId}/delegated-actions/approvals/${approvalId}`;
    const approvalRequired = () =>
      Response.json({
        type: "https://veryfront.com/errors/approval-required",
        status: 403,
        slug: "approval-required",
        detail:
          "This request needs the person's approval. Nothing was sent; send it again once they approve it.",
        approval_id: approvalId,
        expires_at: "2026-12-21T10:10:00.000Z",
      }, { status: 403, headers: { "content-type": "application/problem+json" } });
    const status = approvalStatusOf(approvalId);
    /**
     * The first request answers approval-required, each status read the next of `reads`, and a
     * request sent again `resent`.
     */
    function waiting(
      reads: Array<() => Response>,
      resent: () => Response = answered,
      options?: HostedPersonActionOptions,
    ) {
      const remaining = [...reads];
      let requests = 0;
      return fixture({
        ...(options ? { options } : {}),
        respond: (call) => {
          if (call.url === statusUrl) {
            // The last answer repeats once the others are used.
            const next = remaining.length > 1 ? remaining.shift() : remaining[0];
            return next!();
          }
          requests += 1;
          return requests === 1 ? approvalRequired() : resent();
        },
      });
    }
    const requestsOf = (f: ReturnType<typeof fixture>) =>
      f.calls.filter((call) => call.url === delegatedEndpoint);

    it("waits for the decision, then sends the identical request once", async () => {
      const f = waiting([status("pending"), status("approved")]);
      assertEquals(await f.delegated(), {
        ok: true,
        status: 201,
        headers: { "content-type": "application/json", etag: '"v1"' },
        body: { id: "order-1" },
      });
      assertEquals(f.calls.map((call) => call.url), [
        delegatedEndpoint,
        statusUrl,
        statusUrl,
        delegatedEndpoint,
      ]);
      const read = f.calls[1]!;
      assertEquals(read.init.method, "GET");
      assertEquals(read.init.redirect, "error");
      const readHeaders = new Headers(read.init.headers);
      assertEquals(readHeaders.get("authorization"), "Bearer run-event-token");
      assertEquals(readHeaders.get("x-veryfront-managed-executor-broker-credential"), credential);
      // The same tool call and receipt, audience, scope, method, URL, headers and body.
      const [first, again] = requestsOf(f);
      assertEquals(String(again!.init.body), String(first!.init.body));
      assertEquals(JSON.parse(String(again!.init.body)).await_approval, true);
      assertEquals(again!.init.method, "POST");
      const headers = new Headers(again!.init.headers);
      assertEquals(headers.get("authorization"), "Bearer run-event-token");
      assertEquals(headers.get("x-veryfront-managed-executor-broker-credential"), credential);
      // Backs off as the approval of an action does.
      assertEquals(f.sleeps, [1_000, 2_000]);
    });

    it("pauses the session's run budget for the wait, not for sending it again", async () => {
      for (const [final, sentAgain] of [[status("approved"), true], [status("expired"), false]]) {
        const events: string[] = [];
        let f: ReturnType<typeof waiting> | undefined = undefined;
        f = waiting([status("pending"), final as () => Response], answered, {
          holdApprovalWait(expiresAtMs, scope) {
            events.push(
              `hold ${new Date(expiresAtMs!).toISOString()}${
                scope?.includesExecution ? " and its execution" : ""
              } after ${f!.calls.length}`,
            );
            return () => events.push(`release after ${f!.calls.length}`);
          },
        });
        const outcome = await f.delegated();
        assertEquals(outcome.ok, sentAgain);
        // Released before the approved request is sent again.
        assertEquals(events, [
          "hold 2026-12-21T10:10:00.000Z after 1",
          "release after 3",
        ]);
        assertEquals(requestsOf(f).length, sentAgain ? 2 : 1);
      }
    });

    it("stops waiting before the session stops, sends nothing, and says an approval now lapses", async () => {
      const f = waiting([status("pending")], answered, {
        sessionStopsAt: () => Date.parse("2026-12-21T10:03:00.000Z"),
      });
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["refused", 403]);
      assertEquals(
        !outcome.ok && outcome.reason?.startsWith(
          "This run reached its time limit before the person decided, so it stopped waiting. " +
            "Nothing was sent, and an approval given now will not send it.",
        ),
        true,
      );
      assertEquals(requestsOf(f).length, 1);
      assertEquals(f.sleeps.reduce((sum, ms) => sum + ms, 0), 2 * 60_000);
    });

    it("answers the API's refusal of the request sent again, and sends it no third time", async () => {
      const detail = "This approved request was already sent once. It is never sent again.";
      const f = waiting(
        [status("approved")],
        () =>
          Response.json({
            status: 403,
            slug: "authorization-denied",
            reason: "approval_consumed",
            detail,
          }, {
            status: 403,
            headers: { "content-type": "application/problem+json" },
          }),
      );
      assertEquals(await f.delegated(), {
        ok: false,
        code: "refused",
        status: 403,
        reason: `Veryfront refused the delegated request (403): ${detail}`,
      });
      assertEquals(requestsOf(f).length, 2);
    });

    it("never waits twice when the request sent again still waits on the approval", async () => {
      const f = waiting([status("approved")], approvalRequired);
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["refused", 403]);
      assertEquals(requestsOf(f).length, 2);
      assertEquals(f.calls.length, 3);
    });

    it("refuses, and sends nothing again, when the person denies or the card expires", async () => {
      for (
        const [value, start] of [
          ["denied", "The person denied this request. Nothing was sent."],
          ["expired", "The approval of this request lapsed before it was sent. Nothing was sent."],
        ] as const
      ) {
        const f = waiting([status("pending"), status(value)]);
        const outcome = await f.delegated();
        assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["refused", 403]);
        assertEquals(!outcome.ok && outcome.reason?.startsWith(start), true);
        assertEquals(requestsOf(f).length, 1);
      }
    });

    it("includes the denial comment and does not send the request again", async () => {
      const f = waiting([status("denied", { comment: "Wrong destination." })]);
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : [outcome.code, outcome.status], ["refused", 403]);
      assertEquals(
        !outcome.ok && outcome.reason?.endsWith('Person’s comment: "Wrong destination."'),
        true,
      );
      assertEquals(requestsOf(f).length, 1);
    });

    it("never sends again a request another call already claimed and sent", async () => {
      for (
        const reads of [
          [status("executing")],
          [status("executed", { http_status: 201, response_bytes: 15, duration_ms: 12 })],
          [status("failed", { http_status: 404, response_bytes: 0, duration_ms: 9 })],
          [status("unknown", { reason: "send_failed" })],
        ]
      ) {
        const f = waiting(reads);
        const outcome = await f.delegated();
        assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
        assertEquals(
          !outcome.ok && outcome.reason?.includes("Veryfront already sent it"),
          true,
        );
        assertEquals(!outcome.ok && outcome.reason?.includes("Check whether it happened"), true);
        assertEquals(requestsOf(f).length, 1);
      }
    });

    it("answers unavailable, and sends nothing again, when the approval can no longer be read or never settles", async () => {
      for (
        const reads of [
          [() => new Response(null, { status: 404 })],
          [status("pending")],
        ]
      ) {
        const f = waiting(reads);
        const outcome = await f.delegated();
        assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
        assertEquals(!outcome.ok && outcome.reason?.includes("Check whether it happened"), true);
        assertEquals(requestsOf(f).length, 1);
      }
    });

    it("says it is not known whether an approved request was sent when the API cannot be reached", async () => {
      let requests = 0;
      const f = fixture({
        respond: (call) => {
          if (call.url === statusUrl) return status("approved")();
          requests += 1;
          if (requests === 1) return approvalRequired();
          throw new TypeError("connection reset by https://api.example.test");
        },
      });
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
      assertEquals(!outcome.ok && outcome.reason?.includes("Check whether it happened"), true);
      assertEquals(JSON.stringify(outcome).includes("connection reset"), false);
    });
  });

  it("answers unavailable on a malformed answer, and never with the credential", async () => {
    for (
      const answer of [
        { status: 200, body: null },
        { status: 200, headers: { "set-cookie": "a=b" }, body: null },
      ]
    ) {
      const f = fixture({ respond: () => Response.json(answer) });
      const outcome = await f.delegated();
      assertEquals(outcome.ok ? undefined : outcome.code, "unavailable");
    }
    const noCredential = fixture({
      readBrokerCredential: () => Promise.reject(new Error("/var/run/secrets/admission-token")),
    });
    const outcome = await noCredential.delegated();
    assertEquals(outcome.ok, false);
    assertEquals(JSON.stringify(outcome).includes("admission-token"), false);
    assertEquals(noCredential.calls, []);
  });
});
