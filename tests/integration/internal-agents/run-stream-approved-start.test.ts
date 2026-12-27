import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { agent as createAgent } from "#veryfront/agent";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { runWithToolCallOccurrenceDispatch } from "#veryfront/runtime/tool-call-occurrence.ts";
import { requireToolApproval } from "#veryfront/tool/approval.ts";
import {
  type ApprovedToolStart,
  type ConfirmApprovedToolStart,
  confirmApprovedToolStart,
} from "#veryfront/tool/approval-start-gate.ts";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";

const RUN_ID = "22222222-2222-4222-8222-222222222222";

/** The platform's answer to a start, given the attempt it was asked for. */
type AnswerStart = (attemptId: string) => Response;

/** Runs an agent with one approved call and returns what became of the approval and the call. */
async function runApprovedCall(
  confirmStart: ConfirmApprovedToolStart | undefined,
  answerStart: AnswerStart = () => new Response(null, { status: 500 }),
) {
  const now = Date.now();
  const asked: unknown[] = [];
  const api = Deno.serve({
    port: 0,
    hostname: "127.0.0.1",
    onListen: () => {},
  }, async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/approved-calls/start")) {
      const { attempt_id, input_request_ids } = await request.json();
      asked.push([pathname, request.headers.get("authorization"), input_request_ids]);
      return answerStart(attempt_id);
    }
    if (request.method !== "POST") return Response.json({ data: [], page_info: { next: null } });
    return Response.json({
      input_request_id: APPROVAL_ID,
      status: "submitted",
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      response: { values: { decision: "approve" }, actor: { type: "user", id: "checker-1" } },
    });
  });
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
        verifiedRunId: RUN_ID,
        projectAgentSandbox: {
          projectId: "project-1",
          apiUrl: `http://127.0.0.1:${api.addr.port}`,
          authToken: "run-token",
        },
        confirmApprovedToolStart: confirmStart,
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
                        context: call,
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
  return { asked, outcomes };
}

describe("the start of a call that the run's checker approved", () => {
  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    deleteEnv("CONFIRM_APPROVED_TOOL_STARTS");
    await __resetPoolForTests();
  });

  const isolateAgents = async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
  };

  // First: once a run confirms starts, the process never runs an approved call without one.
  it("is not confirmed while agents run in the server", async () => {
    const { asked, outcomes } = await runApprovedCall(undefined);
    assertEquals([asked, outcomes], [[], [undefined, "ran"]]);
    setEnv("CONFIRM_APPROVED_TOOL_STARTS", "false");
    const off = await runApprovedCall(undefined);
    assertEquals([off.asked, off.outcomes], [[], [undefined, "ran"]]);
  });

  it("is confirmed by the host when it brings its own confirmation", async () => {
    const starts: ApprovedToolStart[] = [];
    const { outcomes } = await runApprovedCall((start) => {
      starts.push(start);
      return Promise.resolve("refused");
    });
    assertEquals(outcomes, [undefined, "refused"]);
    assertEquals(
      starts.map(({ approvalIds, toolName, toolCallId }) => [approvalIds, toolName, toolCallId]),
      [[[APPROVAL_ID], "pay", "call-1"]],
    );
  });

  const answers: [string, AnswerStart, string][] = [
    ["runs on the platform's yes", (id) => Response.json({ attempt_id: id }), "ran"],
    [
      "does not run when another attempt started it",
      () => Response.json({ code: "approval_already_started" }, { status: 409 }),
      "refused",
    ],
    [
      "does not run on a platform that cannot confirm starts",
      () => Response.json({ detail: "Route not found: POST" }, { status: 404 }),
      "refused",
    ],
    [
      "does not run when the platform refuses",
      () => Response.json({ detail: "Forbidden" }, { status: 403 }),
      "refused",
    ],
  ];
  for (const [name, answer, outcome] of answers) {
    it(`${name}, with agents in the project worker`, async () => {
      await isolateAgents();
      const { asked, outcomes } = await runApprovedCall(undefined, answer);
      assertEquals(outcomes, [undefined, outcome]);
      assertEquals(asked, [
        [`/runs/${RUN_ID}/approved-calls/start`, "Bearer run-token", [APPROVAL_ID]],
      ]);
    });
  }

  it("is confirmed for agents in the server with CONFIRM_APPROVED_TOOL_STARTS=1", async () => {
    setEnv("CONFIRM_APPROVED_TOOL_STARTS", "1");
    const { asked, outcomes } = await runApprovedCall(
      undefined,
      (id) => Response.json({ attempt_id: id }),
    );
    assertEquals([asked.length, outcomes], [1, [undefined, "ran"]]);
  });
});
