import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { role, tool } from "#veryfront/tool";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { registeredToolCall } from "#veryfront/tool/registered-mcp-server.ts";
import {
  bindToolCallStartOccurrence,
  runWithResumedToolCallDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { createEphemeralAgentWithRuntimeOptions } from "../factory.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";

/**
 * A run the platform parked on an approval resumes its gated call in a new runtime. The call's new occurrence
 * cannot match the one the approval was asked under, so the gate adopts the decided request for this exact
 * call instead of asking the person again; anything that differs asks anew.
 */

const RUN_ID = "33333333-3333-4333-a333-333333333333";
const DECIDED_ID = "11111111-1111-4111-a111-111111111111";
const NEW_ID = "22222222-2222-4222-a222-222222222222";
const CALL_ID = "call-transfer-1";
const ARGS = { amount: 10, to: "savings" };

/** A request the earlier runtime opened for the call, under its own occurrence. */
function storedRequest(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    input_request_id: DECIDED_ID,
    tool_call_id: CALL_ID,
    tool_call: { name: "transfer", arguments: ARGS },
    responder_rules: {
      exclude_run_starters: true,
      approvers: [{ type: "role", role: "admin" }],
    },
    status: "submitted",
    created_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + 29 * 60_000).toISOString(),
    resolved_at: new Date(now - 1_000).toISOString(),
    metadata: { tool_call_occurrence: "occurrence-of-the-lost-runtime" },
    response: { values: { decision: "approve" }, actor: { type: "user", id: "checker-1" } },
    ...overrides,
  };
}

/** The Runs API as the gate sees it, recording each request. */
function runsApi(listed: unknown[], answers: { created?: unknown; polled?: unknown } = {}) {
  const sent: string[] = [];
  const gate = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: RUN_ID,
    pollIntervalMs: 1,
    fetch: (input, init) => {
      const url = String(input).replace("http://api.test", "");
      const method = init?.method ?? "GET";
      // The account has no approval rules.
      if (url.endsWith("/approval-requirements")) {
        return Promise.resolve(Response.json({ data: [] }));
      }
      sent.push(`${method} ${url.split("?")[0]}`);
      if (method === "GET" && url.startsWith(`/runs/${RUN_ID}/input-requests`)) {
        return Promise.resolve(Response.json({ data: listed, page_info: { next: null } }));
      }
      if (method === "POST" && answers.created) {
        return Promise.resolve(Response.json(answers.created));
      }
      if (method === "GET" && answers.polled) return Promise.resolve(Response.json(answers.polled));
      return Promise.resolve(Response.json({ detail: "unexpected request" }, { status: 400 }));
    },
  });
  return { gate, sent };
}

async function resumeTransfer(gate: ReturnType<typeof runsApi>["gate"], proxy = false) {
  const executions: unknown[] = [];
  const model = scriptedModel([{ text: "continued" }], { only: "stream" });
  const assistant = createEphemeralAgentWithRuntimeOptions({
    id: "resume-adopts-decided-approval",
    system: "Continue after the resumed tool result.",
    ...(proxy
      ? {
        toolLoading: "proxy" as const,
        __vfToolExposureCheckpoint: { version: 2 as const, loadedToolNames: ["transfer"] },
      }
      : {}),
    tools: {
      transfer: tool({
        id: "transfer",
        description: "Move money",
        approval: { approvers: [role("admin")] },
        inputSchema: defineSchema((v) => v.object({ amount: v.number(), to: v.string() }))(),
        execute: (input) => {
          executions.push(input);
          return { ok: true };
        },
      }),
    },
    resolveModelTransport: () => Promise.resolve({ model }),
  }, {
    resumeToolCall: {
      id: CALL_ID,
      name: proxy ? "veryfront__tool_call" : "transfer",
      input: proxy ? { name: "transfer", input: ARGS } : ARGS,
    },
  });
  await runWithToolCallOccurrences(async () =>
    await (await assistant.stream({
      input: "continue",
      context: { requestToolApproval: gate },
    })).toDataStreamResponse().text()
  );
  return executions;
}

it("runs a resumed call on the approval already decided for it, without asking again", async () => {
  const { gate, sent } = runsApi([storedRequest()]);

  const executions = await resumeTransfer(gate);

  assertEquals(executions, [ARGS]);
  assertEquals(sent, [`GET /runs/${RUN_ID}/input-requests`]);
});

it("dispatches a resumed registered call under the occurrence the checker approved", async () => {
  const name = "tracker__transfer";
  const call = { id: CALL_ID };
  const mcpServerId = crypto.randomUUID();
  const original = crypto.randomUUID();
  bindToolCallStartOccurrence(call, crypto.randomUUID());
  const { gate, sent } = runsApi([
    storedRequest({
      tool_call: { name, arguments: ARGS },
      metadata: { mcp_server_id: mcpServerId, tool_call_occurrence: original },
    }),
  ]);

  await runWithResumedToolCallDispatch(call, async () => {
    await gate({
      toolName: name,
      toolCallId: CALL_ID,
      input: ARGS,
      policy: { approvers: [role("admin")] },
      mcpServerId,
    });
    assertEquals(registeredToolCall(name), { tool_call_id: CALL_ID, occurrence_id: original });
  });
  assertEquals(sent, [`GET /runs/${RUN_ID}/input-requests`]);
});

it("asks anew when the decided request is for another tool under the same call id", async () => {
  const { gate, sent } = runsApi([
    storedRequest({ tool_call: { name: "refund", arguments: ARGS } }),
  ], {
    created: storedRequest({
      input_request_id: NEW_ID,
      status: "open",
      response: null,
      metadata: null,
    }),
    polled: storedRequest({
      input_request_id: NEW_ID,
      metadata: null,
      response: { values: { decision: "deny" }, actor: { type: "user", id: "checker-1" } },
    }),
  });

  const executions = await resumeTransfer(gate);

  // It looked for the call's decided request, found none for this tool, and asked a person again.
  assertEquals(sent, [
    `GET /runs/${RUN_ID}/input-requests`,
    `POST /runs/${RUN_ID}/input-requests`,
    `GET /input-requests/${NEW_ID}`,
  ]);
  assertEquals(executions, []);
});

it("resumes a proxy target on the decided inner approval without asking again", async () => {
  const { gate, sent } = runsApi([storedRequest()]);
  assertEquals(await resumeTransfer(gate, true), [ARGS]);
  assertEquals(sent, [`GET /runs/${RUN_ID}/input-requests`]);
});
