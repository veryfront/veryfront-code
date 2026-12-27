import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { setRunHoldProvider } from "#veryfront/agent/runtime/run-hold.ts";
import {
  getHostedToolApprovalCapability,
  registerHostedToolApprovalCapability,
} from "./tool-approval-capability.ts";
import {
  introduceToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { getApprovedToolCallArguments } from "#veryfront/runtime/tool-call-approval-hash.ts";
import { toolCallRequestSha256 } from "#veryfront/tool/approval-input-request-gate.ts";
import { runWithToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-dispatch.ts";

describe("agent/hosted/tool-approval-capability", () => {
  afterEach(() => setRunHoldProvider(undefined));

  it("holds the run's session while the approval waits, and releases it once decided", async () => {
    const events: string[] = [];
    setRunHoldProvider((runId) => {
      events.push(`hold ${runId}`);
      return () => events.push(`release ${runId}`);
    });
    const carrier = { runId: "synthetic-run" };
    registerHostedToolApprovalCapability(carrier, {
      apiUrl: "https://api.example.test",
      authToken: "synthetic-host-only-approval",
      runId: "synthetic-run",
      fetch: (url, init) => {
        events.push(String(url).endsWith("/start") ? "start" : "request");
        const body = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: {
            values: { decision: "approve" },
            actor: { type: "human", id: "checker" },
          },
        }, { status: 201 }));
      },
    });

    const gate = getHostedToolApprovalCapability(carrier, "synthetic-run");
    const decision = await gate?.({
      toolName: "transfer_funds",
      input: { amount: 120 },
      policy: {},
    });

    assertEquals(decision?.approved, true);
    assertEquals(events, [
      "hold synthetic-run",
      "request",
      "start",
      "release synthetic-run",
    ]);
  });
  for (const decision of ["approve", "deny"] as const) {
    it(`${decision === "approve" ? "records" : "does not record"} the request hash of an occurrence whose call was ${decision === "approve" ? "approved" : "denied"}`, async () => {
      const carrier = { runId: "synthetic-run" };
      registerHostedToolApprovalCapability(carrier, {
        apiUrl: "https://api.example.test",
        authToken: "synthetic-host-only-approval",
        runId: "synthetic-run",
        fetch: (_url, init) => {
          const body = JSON.parse(String(init?.body));
          return Promise.resolve(Response.json({
            ...body,
            input_request_id: crypto.randomUUID(),
            status: "submitted",
            response: { values: { decision }, actor: { type: "human", id: "checker" } },
          }, { status: 201 }));
        },
      });
      const gate = getHostedToolApprovalCapability(carrier, "synthetic-run")!;
      const call = { id: `call-${decision}` };
      const request = {
        toolName: "transfer_funds",
        input: { to: "alice", amount: 120 },
        toolCallId: call.id,
        policy: {},
      };

      const occurrenceId = await runWithToolCallOccurrences(async () => {
        const occurrence = introduceToolCallOccurrence(call)!;
        await runWithToolCallOccurrenceDispatch(call, () => gate(request));
        return occurrence;
      });

      assertEquals(
        getApprovedToolCallArguments(occurrenceId),
        decision === "approve"
          ? await toolCallRequestSha256("transfer_funds", request.input)
          : undefined,
      );
    });
  }
  it("asks and records an admitted call under its admitted occurrence when no engine scope is current", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const carrier = { runId: "synthetic-run" };
    registerHostedToolApprovalCapability(carrier, {
      apiUrl: "https://api.example.test",
      authToken: "synthetic-host-only-approval",
      runId: "synthetic-run",
      fetch: (_url, init) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
        }, { status: 201 }));
      },
    });
    const gate = getHostedToolApprovalCapability(carrier, "synthetic-run")!;
    const receipt = {
      occurrenceId: "44444444-4444-4444-8444-444444444444",
      projectId: "22222222-2222-4222-8222-222222222222",
      runId: "33333333-3333-4333-8333-333333333333",
      toolCallId: "provider-call-admitted",
      publicToolCallId: "canonical-call-9",
      startEventId: "9007199254740993125",
      admissionEventId: "9007199254740993126",
    };
    const request = {
      toolName: "transfer_funds",
      input: { to: "alice", amount: 120 },
      toolCallId: receipt.toolCallId,
      policy: {},
    };

    await runWithToolCallAdmissionReceipt(receipt, () => {}, () => gate(request));

    assertEquals(bodies[0]?.metadata, { tool_call_occurrence: receipt.occurrenceId });
    assertEquals(
      getApprovedToolCallArguments(receipt.occurrenceId),
      await toolCallRequestSha256("transfer_funds", request.input),
    );
  });
});
