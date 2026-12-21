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
import type { PersonActionWireRequest } from "../hosted/project-person-action.ts";
import { registerHostedPersonActionCapability } from "./person-action-broker.ts";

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

type Call = { url: string; init: RequestInit };

function fixture(input: {
  respond?: (call: Call) => Response;
  readBrokerCredential?: (signal: AbortSignal) => Promise<string>;
} = {}) {
  const writer: AdmitExecutorToolCall = () => Promise.resolve(receipt);
  bindToolCallAdmissionOwner(writer, { runId: "run-1", canonicalRunId, projectId });
  const calls: Call[] = [];
  registerHostedPersonActionCapability(writer, {
    apiUrl: "https://api.example.test/",
    writerToken: "run-event-token",
    readBrokerCredential: input.readBrokerCredential ?? (() => Promise.resolve(credential)),
    signal: new AbortController().signal,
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
    /** Run as the admitted tool call does: inside its admission receipt's scope. */
    admitted(
      value: AgentRunToolCallAdmissionReceipt = receipt,
      source: AdmitExecutorToolCall = writer,
    ) {
      return runWithToolCallAdmissionReceipt(
        value,
        () => {},
        () => act({ toolName: "create-project", toolCallId: "call-1", action }, signal),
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
});
