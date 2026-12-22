import "#veryfront/schemas/_test-setup.ts";
import { executeLocalChild } from "#veryfront/agent/composition/local-child-execution.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AgentStreamHandler } from "./agent-stream.handler.ts";
import { createAgent, createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "./agent-stream.handler.test-helpers.ts";

const runId = "run_1";
const projectId = "10000000-1000-4000-8000-100000000005";
const encoded = btoa(JSON.stringify({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId,
  canonicalRunId: "22222222-2222-4222-8222-222222222222",
  dispatchNonce: "dispatch-1",
})).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const terminalToken = `header.${encoded}.signature`;

/**
 * Dispatch one signed stream request whose runtime executes a delegate that no
 * model turn called, and report why the host refused it. Such a call never
 * reaches the run API, so the refusal alone tells whether the run was bound.
 */
async function unmatchedDelegateRefusal(
  options: { terminal?: string | null; verification?: "valid" | "rejected" } = {},
): Promise<{ refusal: string | undefined; ranInProcess: boolean }> {
  const outcome: { refusal: string | undefined; ranInProcess: boolean } = {
    refusal: undefined,
    ranInProcess: false,
  };
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => createAgent("assistant-1"),
    getAllAgentIds: () => ["assistant-1"],
    sessionManager: new AgentRunSessionManager(),
    verifyRunTerminalToken: () => Promise.resolve(options.verification !== "rejected"),
    createRuntime: () => ({
      stream: async () => {
        try {
          await executeLocalChild({
            agentId: "billing",
            input: "What is the balance?",
            toolName: "agent_billing",
            toolInput: { input: "What is the balance?" },
            context: { toolCallId: "delegate-1" },
            execute: () => {
              outcome.ranInProcess = true;
              return Promise.resolve({ text: "in-process answer", status: "completed" });
            },
          });
        } catch (error) {
          const detail = (error as { detail?: unknown } | null)?.detail;
          outcome.refusal = `${error instanceof Error ? error.message : String(error)} ${
            typeof detail === "string" ? detail : ""
          }`;
        }
        return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      },
    }),
  });
  const body = createAgentStreamRequestBody({
    credentials: { authToken: "run-invocation-token" },
  });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    requestId: runId,
    projectId,
  });
  const headers: Record<string, string> = {
    "x-veryfront-control-plane-jws": jws,
    "x-veryfront-inference-token": "run-inference-token",
  };
  const terminal = options.terminal === undefined ? terminalToken : options.terminal;
  if (terminal !== null) headers[INGRESS_RUN_TERMINAL_TOKEN_HEADER] = terminal;
  const result = await handler.handle(
    sealIngressCredentials(
      new Request(`https://example.com/api/control-plane/runs/${runId}/stream`, {
        method: "POST",
        headers,
        body,
      }),
    ),
    { ...createCtx(publicKeyPem), projectId },
  );
  assertExists(result.response);
  assertEquals(result.response.status, 200, await result.response.clone().text());
  await result.response.text();
  return outcome;
}

describe("agent stream delegated child run binding", () => {
  it("binds a verified run so that its delegate calls must match a tool call", async () => {
    const outcome = await unmatchedDelegateRefusal();

    assertExists(outcome.refusal);
    assertStringIncludes(outcome.refusal, "Delegated agent has no matching tool call");
    assertEquals(outcome.ranInProcess, false);
  });

  for (
    const [name, options] of [
      ["the request carries no terminal token", { terminal: null }],
      ["the terminal token is not verified for the run", { verification: "rejected" }],
    ] as const
  ) {
    it(`leaves the run without a child run binding when ${name}`, async () => {
      const outcome = await unmatchedDelegateRefusal(options);

      assertExists(outcome.refusal);
      assertStringIncludes(outcome.refusal, "This run cannot start a delegated agent run");
      assertEquals(outcome.ranInProcess, false);
    });
  }
});
