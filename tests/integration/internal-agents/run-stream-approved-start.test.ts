import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { agent as createAgent } from "#veryfront/agent";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { runWithToolCallOccurrenceDispatch } from "#veryfront/runtime/tool-call-occurrence.ts";
import { requireToolApproval } from "#veryfront/tool/approval.ts";
import {
  type ApprovedToolStart,
  confirmApprovedToolStart,
} from "#veryfront/tool/approval-start-gate.ts";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";

it("asks the host to confirm the start of a call that the run's checker approved", async () => {
  const now = Date.now();
  const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
    if (request.method !== "POST") return Response.json({ data: [], page_info: { next: null } });
    return Response.json({
      input_request_id: APPROVAL_ID,
      status: "submitted",
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      response: { values: { decision: "approve" }, actor: { type: "user", id: "checker-1" } },
    });
  });
  const starts: ApprovedToolStart[] = [];
  const outcomes: unknown[] = [];
  try {
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run-start-1",
        messages: [{ id: "user-1", role: "user", content: "Pay Orion LLC" }],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      createAgent({
        id: "payments",
        model: "anthropic/claude-sonnet-4-5",
        system: "Answer.",
        skills: false,
      }),
      {
        sessionManager: new AgentRunSessionManager(),
        runIdBindsToolAuthorization: true,
        verifiedRunId: "22222222-2222-4222-8222-222222222222",
        projectAgentSandbox: {
          projectId: "project-1",
          apiUrl: `http://127.0.0.1:${api.addr.port}`,
          authToken: "run-token",
        },
        confirmApprovedToolStart: (start) => {
          starts.push(start);
          return Promise.resolve("refused");
        },
        createRuntime: () => ({
          stream: (_messages, context) =>
            Promise.resolve(
              new ReadableStream<Uint8Array>({
                start: (controller) =>
                  runWithToolCallOccurrenceDispatch({ id: "call-1" }, async () => {
                    const call = { ...context, toolCallId: "call-1" };
                    outcomes.push(await requireToolApproval("pay", {}, { amount: 10 }, call));
                    outcomes.push(
                      await confirmApprovedToolStart({
                        toolName: "pay",
                        approved: true,
                        gated: true,
                        toolCallId: "call-1",
                      }).then(() => "ran", () => "refused"),
                    );
                    controller.close();
                  }),
              }),
            ),
        }),
      },
    );
    await response.text();
  } finally {
    await api.shutdown();
  }
  assertEquals(outcomes, [undefined, "refused"]);
  assertEquals(
    starts.map(({ approvalIds, toolName, toolCallId }) => [approvalIds, toolName, toolCallId]),
    [
      [[APPROVAL_ID], "pay", "call-1"],
    ],
  );
});
