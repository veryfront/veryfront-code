import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import type { Agent } from "#veryfront/agent";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { registerModelProvider } from "#veryfront/provider";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";

const RUN_ID = "22222222-2222-4222-8222-222222222222";

interface StartRequest {
  attempt_id: string;
  input_request_ids: string[];
}

/** Runs an agent whose model calls `tools`, and returns what the platform and the worker saw. */
async function runAgent(
  tools: string[],
  answerStart: (request: StartRequest, count: number) => Response,
): Promise<string[]> {
  const events: string[] = [];
  let approvals = 0;
  let starts = 0;
  const api = Deno.serve({
    port: 0,
    hostname: "127.0.0.1",
    onListen: () => {},
  }, async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/approved-calls/start")) {
      const body: StartRequest = await request.json();
      events.push(`start ${body.input_request_ids.length}`);
      return answerStart(body, ++starts);
    }
    if (request.method === "POST" && pathname.endsWith("/input-requests")) {
      events.push("approved");
      return Response.json({
        input_request_id: `11111111-1111-4111-8111-11111111111${++approvals}`,
        status: "submitted",
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        response: { values: { decision: "approve" }, actor: { type: "user", id: "checker-1" } },
      });
    }
    return Response.json({ data: [], page_info: { next: null } });
  });
  const describeTool = (id: string, approval?: unknown) => ({
    id,
    description: id,
    parameters: { type: "object", properties: {} },
    parsesInput: false,
    ...(approval ? { approval } : {}),
    unsupported: [],
  });
  // Stands in for the project worker: it describes the agent and records each tool it runs.
  const module = await loadWorkerAgentModule((work) => {
    if (work.op !== "describe-module") {
      events.push(`ran ${(work as { inlineName?: string }).inlineName}`);
      return Promise.resolve({ result: "done" });
    }
    return Promise.resolve({
      items: [{
        kind: "agent",
        exportNames: ["default"],
        config: {
          id: "payments",
          system: "Answer.",
          skills: false,
          model: "start-test/scripted",
          maxSteps: 2,
        },
        systemFunction: false,
        inlineTools: {
          pay: describeTool("pay", { approvers: [{ kind: "role", role: "admin" }] }),
          look: describeTool("look"),
        },
        unsupported: [],
      }],
    });
  });
  const model = scriptedModel([
    { toolCalls: tools.map((name, index) => ({ id: `call-${index}`, name, input: {} })) },
    { text: "Finished." },
  ], { modelId: "start-test/scripted" });
  registerModelProvider("start-test", () => model);
  try {
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        messages: [{ id: "user-1", role: "user", content: "Pay Orion LLC" }],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      module.default as Agent,
      {
        sessionManager: new AgentRunSessionManager(),
        runIdBindsToolAuthorization: true,
        verifiedRunId: RUN_ID,
        projectAgentSandbox: {
          projectId: "project-1",
          apiUrl: `http://127.0.0.1:${api.addr.port}`,
          authToken: "run-token",
        },
      },
    );
    await response.text();
  } finally {
    await api.shutdown();
  }
  return events;
}

const confirm = ({ attempt_id }: StartRequest) => Response.json({ attempt_id });

describe("an approved tool of the project worker", () => {
  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
  });
  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
  });

  it("runs once the platform confirmed its start", async () => {
    assertEquals(await runAgent(["pay"], confirm), ["approved", "start 1", "ran pay"]);
  });

  it("asks again after a failed answer, and runs once", async () => {
    const answer = (request: StartRequest, count: number) =>
      count === 1 ? new Response(null, { status: 503 }) : confirm(request);
    assertEquals(await runAgent(["pay"], answer), ["approved", "start 1", "start 1", "ran pay"]);
  });

  it("does not run when another attempt started it", async () => {
    const answer = () => Response.json({ code: "approval_already_started" }, { status: 409 });
    assertEquals(await runAgent(["pay"], answer), ["approved", "start 1"]);
  });

  it("asks nothing for a tool without an approval", async () => {
    assertEquals(await runAgent(["look"], confirm), ["ran look"]);
  });
});
