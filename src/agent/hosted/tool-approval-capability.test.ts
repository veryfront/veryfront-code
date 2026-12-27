import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import { agent } from "#veryfront/agent";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { role, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { tool } from "#veryfront/tool/factory.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { setRunHoldProvider } from "#veryfront/agent/runtime/run-hold.ts";
import {
  getHostedProjectToolApprovalCapability,
  getHostedToolApprovalCapability,
  registerHostedToolApprovalCapability,
  runHostedToolApprovalAttempt,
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
      fetch: (_url, init) => {
        events.push("request");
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
    assertEquals(events, ["hold synthetic-run", "request", "release synthetic-run"]);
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

// Last in this file: once a run confirmed starts, the process refuses approved calls that cannot.
describe("agent/hosted/tool-approval-capability with confirmed starts", () => {
  beforeEach(() => setEnv("CONFIRM_APPROVED_TOOL_STARTS", "1"));
  afterEach(() => deleteEnv("CONFIRM_APPROVED_TOOL_STARTS"));

  function register(events: string[], answerStart?: (signal?: AbortSignal | null) => Response) {
    const carrier = { runId: "synthetic-run" };
    registerHostedToolApprovalCapability(carrier, {
      apiUrl: "https://api.example.test",
      authToken: "synthetic-host-only-approval",
      runId: "synthetic-run",
      fetch: (url, init) => {
        if (String(url).endsWith("/approval-requirements")) {
          return Promise.resolve(Response.json({ data: [] }));
        }
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/approved-calls/start")) {
          events.push("start");
          return Promise.resolve(
            answerStart?.(init?.signal) ?? Response.json({ attempt_id: body.attempt_id }),
          );
        }
        events.push("approval");
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
        }, { status: 201 }));
      },
    });
    return carrier;
  }

  for (const mode of ["generate", "stream"] as const) {
    for (const kind of ["an agent rule", "the tool's own approval"] as const) {
      it(`confirms a call of an agent that a tool runs with its own context (${mode}, ${kind})`, async () => {
        const events: string[] = [];
        const carrier = register(events);
        const inputSchema = defineSchema((v) => v.object({}))();
        const approval = { approvers: [role("admin")] };
        const pay = tool({
          id: "pay",
          description: "Pay",
          inputSchema,
          ...(kind === "an agent rule" ? {} : { approval }),
          execute: () => {
            events.push("ran");
            return { ok: true };
          },
        });
        const callOnce = (name: string) =>
          scriptedModel([{ toolCalls: [{ id: `${name}-call`, name, input: {} }] }, { text: "ok" }]);
        const payModel = callOnce("pay");
        const inner = agent({
          id: "inner",
          model: "openai/inner",
          system: "Pay",
          tools: { pay },
          skills: false,
          resolveModelTransport: () => ({ model: payModel }),
          ...(kind === "an agent rule" ? { toolApproval: [{ tools: ["pay"], ...approval }] } : {}),
        });
        const delegate = tool({
          id: "delegate",
          description: "Delegate",
          inputSchema,
          execute: async (_input, context) => {
            const run = { input: "go", context: context as ToolExecutionContext };
            if (mode === "generate") await inner.generate(run);
            else await (await inner.stream(run)).toDataStreamResponse().text();
            return { ok: true };
          },
        });
        const delegateModel = callOnce("delegate");
        const outer = agent({
          id: "outer",
          model: "openai/outer",
          system: "Delegate",
          tools: { delegate },
          skills: false,
          resolveModelTransport: () => ({ model: delegateModel }),
        });

        const stream = await runWithToolCallOccurrences(() =>
          runHostedToolApprovalAttempt(carrier, "synthetic-run", () =>
            outer.stream({
              input: "go",
              context: {
                runId: "synthetic-run",
                requestToolApproval: getHostedToolApprovalCapability(carrier, "synthetic-run"),
              },
            }))
        );
        await stream.toDataStreamResponse().text();

        assertEquals(events, ["approval", "start", "ran"]);
      });
    }
  }

  it("confirms the start for an executor after the hold on the wait for a person ended", async () => {
    const events: string[] = [];
    const hold = (gate: ToolApprovalGate): ToolApprovalGate => async (request, signal) => {
      events.push("hold");
      try {
        return await gate(request, signal);
      } finally {
        events.push("release");
      }
    };
    const gate = getHostedProjectToolApprovalCapability(register(events), "synthetic-run", hold)!;

    const decision = await gate({
      toolName: "pay",
      toolCallId: "pay-call",
      input: {},
      policy: {},
    });

    assertEquals(decision.approved, true);
    assertEquals(events, ["hold", "approval", "release", "start"]);
  });

  it("stops the confirmation for an executor when the call is cancelled", async () => {
    const events: string[] = [];
    const call = new AbortController();
    const cancelled = new Error("cancelled");
    const carrier = register(events, () => {
      call.abort(cancelled);
      return new Response(null, { status: 503 });
    });
    const gate = getHostedProjectToolApprovalCapability(carrier, "synthetic-run", (held) => held)!;

    const error = await gate(
      { toolName: "pay", toolCallId: "pay-call", input: {}, policy: {} },
      call.signal,
    ).then(() => undefined, (reason) => reason);

    assertEquals(error, cancelled);
    assertEquals(events, ["approval", "start"]);
  });
});
