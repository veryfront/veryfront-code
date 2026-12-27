// Answers the approval ask from a local HTTP server, so it runs in the semantic integration
// suite rather than as a unit.
import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas";
import { assertEquals, assertNotEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agent as createAgent } from "#veryfront/agent";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { role, tool } from "#veryfront/tool";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  createRuntimeAgentStreamResponse,
  type RuntimeAgentStreamExecutionDeps,
} from "#veryfront/internal-agents/run-stream.ts";

const NO_CHANNEL = "this runtime has no approval channel";

interface ApprovalAsk {
  path: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: { tool_call_id: string; tool_call: { name: string; arguments: unknown } };
}

/** Run an agent whose one tool needs approval, against a local API that approves every ask. */
async function runGatedTool(
  deps: (apiUrl: string) => Pick<
    RuntimeAgentStreamExecutionDeps,
    "projectAgentSandbox" | "runIdBindsToolAuthorization" | "verifiedRunId"
  >,
  turns = 1,
  options: { rules?: unknown[]; gated?: boolean } = {},
) {
  const asks: ApprovalAsk[] = [];
  const starts: string[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => {
    if (new URL(req.url).pathname === "/runs/canonical-run-1/approval-requirements") {
      return Response.json({ data: options.rules ?? [] });
    }
    if (new URL(req.url).pathname === "/input-requests/ir-1/start") {
      const { attempt_id } = await req.json();
      starts.push(req.headers.get("authorization") ?? "");
      return Response.json({ input_request_id: "ir-1", attempt_id });
    }
    asks.push({
      path: new URL(req.url).pathname,
      authorization: req.headers.get("authorization"),
      idempotencyKey: req.headers.get("idempotency-key"),
      body: await req.json(),
    });
    return Response.json({
      input_request_id: "ir-1",
      status: "submitted",
      response: { values: { decision: "approve" }, actor: { type: "user", id: "checker" } },
    }, { status: 201 });
  });
  let transfers = 0;
  const transfer = tool({
    id: "transfer-payment",
    description: "Move money",
    ...(options.gated === false
      ? {}
      : { approval: { approvers: [role("admin")], expiresInSeconds: 3600 } }),
    inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
    execute: () => {
      transfers += 1;
      return { transferred: true };
    },
  });
  const modelId = `anthropic/tool-approval-${crypto.randomUUID()}`;
  const model = scriptedModel(
    // Each turn reuses the provider call id, as some providers do.
    Array.from({ length: turns }, () => ({
      toolCalls: [{ id: "call-1", name: "transfer-payment", input: { amount: 2_000_000 } }],
    })),
    { modelId, provider: "anthropic", only: "stream" },
  );
  const agent = createAgent({
    id: "payments",
    model: modelId,
    system: "Call transfer-payment once.",
    skills: false,
    tools: { "transfer-payment": true },
    maxSteps: turns,
    resolveModelTransport: () => ({ model }),
  });
  try {
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run-approval-1",
        messages: [{ id: "user-1", role: "user", content: "Pay Orion LLC" }],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      agent,
      {
        sessionManager: new AgentRunSessionManager(),
        localTools: { "transfer-payment": transfer },
        ...deps(`http://127.0.0.1:${server.addr.port}`),
      },
    );
    return { body: await response.text(), asks, starts, transfers };
  } finally {
    await server.shutdown();
  }
}

describe("internal agent tool approval", () => {
  it("asks a checker through the verified run's input requests and runs the call once approved", async () => {
    const { body, asks, starts, transfers } = await runGatedTool((apiUrl) => ({
      runIdBindsToolAuthorization: true,
      verifiedRunId: "canonical-run-1",
      projectAgentSandbox: { projectId: "project-1", apiUrl, authToken: "run-token" },
    }));
    assertEquals(body.includes(NO_CHANNEL), false, `gated tool failed with "${NO_CHANNEL}"`);
    assertEquals(asks.length, 1);
    assertEquals(asks[0]!.path, "/runs/canonical-run-1/input-requests");
    assertEquals(asks[0]!.authorization, "Bearer run-token");
    assertEquals(asks[0]!.body.tool_call_id, "call-1");
    assertEquals(asks[0]!.body.tool_call, {
      name: "transfer-payment",
      arguments: { amount: 2_000_000 },
    });
    assertEquals(starts, ["Bearer run-token"]);
    assertEquals(transfers, 1);
  });

  it("does not run an ungated tool an account approval rule covers", async () => {
    const { asks, transfers } = await runGatedTool(
      (apiUrl) => ({
        runIdBindsToolAuthorization: true,
        verifiedRunId: "canonical-run-1",
        projectAgentSandbox: { projectId: "project-1", apiUrl, authToken: "run-token" },
      }),
      1,
      { rules: [{ match: { tools: ["transfer-*"] } }], gated: false },
    );
    assertEquals(asks, []);
    assertEquals(transfers, 0);
  });

  it("asks again when a later turn reuses the provider's tool call id", async () => {
    const { asks, transfers } = await runGatedTool((apiUrl) => ({
      runIdBindsToolAuthorization: true,
      verifiedRunId: "canonical-run-1",
      projectAgentSandbox: { projectId: "project-1", apiUrl, authToken: "run-token" },
    }), 2);
    assertEquals(asks.map((ask) => ask.body.tool_call_id), ["call-1", "call-1"]);
    assertNotEquals(asks[0]!.idempotencyKey, asks[1]!.idempotencyKey);
    assertEquals(transfers, 2);
  });

  for (
    const [name, deps] of [
      ["the run is not bound to the project", (apiUrl: string) => ({
        verifiedRunId: "canonical-run-1",
        projectAgentSandbox: { projectId: "project-1", apiUrl, authToken: "run-token" },
      })],
      ["no run credential", (apiUrl: string) => ({
        runIdBindsToolAuthorization: true,
        verifiedRunId: "canonical-run-1",
        projectAgentSandbox: { projectId: "project-1", apiUrl },
      })],
      ["no API URL", (_apiUrl: string) => ({
        runIdBindsToolAuthorization: true,
        verifiedRunId: "canonical-run-1",
        projectAgentSandbox: { projectId: "project-1", authToken: "run-token" },
      })],
    ] as const
  ) {
    it(`still fails closed when ${name}`, async () => {
      const { body, asks, transfers } = await runGatedTool(deps);
      assertStringIncludes(body, NO_CHANNEL);
      assertEquals(asks.length, 0);
      assertEquals(transfers, 0);
    });
  }
});
