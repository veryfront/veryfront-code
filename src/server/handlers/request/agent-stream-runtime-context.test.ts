/**
 * Control-plane agent runs (`/api/control-plane/runs/:id/stream`) execute in
 * this host process. Their `runtime_context` must carry the canonical run id
 * the host verified with the run's terminal capability, never a run id the
 * request merely asserts.
 */
import "#veryfront/schemas/_test-setup.ts";
import { type Agent, agent as defineAgent } from "#veryfront/agent";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import {
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AgentStreamHandler } from "./agent-stream.handler.ts";
import { createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "./agent-stream.handler.test-helpers.ts";

const runId = "run_1";
const canonicalRunId = "22222222-2222-4222-8222-222222222222";
const projectId = "10000000-1000-4000-8000-100000000005";
const encoded = btoa(JSON.stringify({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId,
  canonicalRunId,
  dispatchNonce: "dispatch-1",
})).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const terminalToken = `header.${encoded}.signature`;

function textModel(): ModelRuntime<ModelRuntimeCallOptions> {
  return {
    provider: "test",
    modelId: "test/runtime-context",
    executionMode: "remote",
    doGenerate: () => Promise.reject(new Error("generate must not be called")),
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            controller.enqueue({ type: "text-delta", delta: "ok" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        }),
      }),
  };
}

function textAgent(): Agent {
  return defineAgent({
    id: "assistant-1",
    system: "Reply with ok.",
    skills: false,
    resolveModelTransport: () => Promise.resolve({ model: textModel() }),
  });
}

function parseSseFrames(body: string): Array<Record<string, unknown>> {
  return body.split("\n\n").flatMap((frame) => {
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return data ? [JSON.parse(data) as Record<string, unknown>] : [];
  });
}

async function streamedRuntimeContexts(verified: boolean) {
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => textAgent(),
    getAllAgentIds: () => ["assistant-1"],
    sessionManager: new AgentRunSessionManager(),
    verifyRunTerminalToken: () => Promise.resolve(verified),
  });
  const body = createAgentStreamRequestBody();
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    requestId: runId,
    projectId,
  });
  const result = await handler.handle(
    sealIngressCredentials(
      new Request(`https://example.com/api/control-plane/runs/${runId}/stream`, {
        method: "POST",
        headers: {
          "x-veryfront-control-plane-jws": jws,
          [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: terminalToken,
        },
        body,
      }),
    ),
    { ...createCtx(publicKeyPem), projectId },
  );
  assertExists(result.response);
  const text = await result.response.text();
  assertEquals(result.response.status, 200, text);
  return parseSseFrames(text).flatMap((data) =>
    data.kind === "runtime_context" ? [data.value as Record<string, unknown>] : []
  );
}

describe("agent stream runtime context run id (#5665)", () => {
  it("records the verified canonical run id in the run's runtime_context", async () => {
    const contexts = await streamedRuntimeContexts(true);
    assertEquals(contexts.length, 1);
    assertEquals(contexts[0]!.runId, canonicalRunId);
  });

  it("records no run id when the terminal capability does not verify", async () => {
    const contexts = await streamedRuntimeContexts(false);
    assertEquals(contexts.length, 1);
    assertEquals(Object.hasOwn(contexts[0]!, "runId"), false);
  });
});
