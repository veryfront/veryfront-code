// This test replaces the outbound fetch transport and the host API origin to
// observe what a signed stream request lets the host send, so it belongs in the
// semantic integration suite rather than a unit module.
import "#veryfront/schemas/_test-setup.ts";
import {
  executeLocalChild,
  observeAdmittedAgentToolCalls,
} from "#veryfront/agent/composition/local-child-execution.ts";
import type { Message } from "#veryfront/agent/types.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  installMockFetch,
  observeFetchRequestInit,
  restoreMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgent,
  createControlPlaneSignature,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";

// A literal public address keeps guarded egress independent of DNS answers.
const API_ORIGIN = "https://93.184.216.34";
const INFERENCE_ORIGIN = "https://93.184.216.36";
const API_ENV_KEYS = [
  "VERYFRONT_PUBLIC_API_BASE_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_URL",
] as const;
const runId = "run_1";
const projectId = "10000000-1000-4000-8000-100000000005";
const canonicalRunId = "22222222-2222-4222-8222-222222222222";
const encoded = btoa(JSON.stringify({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId,
  canonicalRunId,
  dispatchNonce: "dispatch-1",
})).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const terminalToken = `header.${encoded}.signature`;
const authToken = "run-invocation-token";
const DELEGATE_CALL_ID = "delegate-1";
const REFUSAL = "This run cannot start a delegated agent run";

type Admission = { headers: Headers; body: unknown };

interface DelegateOutcome {
  /** Child run admissions the host sent to the API. */
  admissions: Admission[];
  /** Every origin that received a child run admission. */
  admissionOrigins: string[];
  /** Whether the delegate executed inside the delegating run. */
  ranInProcess: boolean;
  /** Why the delegate call failed, when it did. */
  failure: string | undefined;
}

/**
 * Dispatch one signed stream request whose runtime makes a single delegate
 * tool call, and report what the host did with that call.
 */
async function delegateThroughHandler(
  options: {
    terminal?: string | null;
    verification?: "valid" | "rejected";
    credentials?: Record<string, string> | null;
    proxyToken?: string;
  } = {},
): Promise<DelegateOutcome> {
  const outcome: DelegateOutcome = {
    admissions: [],
    admissionOrigins: [],
    ranInProcess: false,
    failure: undefined,
  };
  installMockFetch(
    ((input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
      const observed = observeFetchRequestInit(init);
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? String(input));
      if (url.pathname === "/runs") outcome.admissionOrigins.push(url.origin);
      if (url.href !== `${API_ORIGIN}/runs`) {
        return Promise.resolve(Response.json({ data: [] }));
      }
      outcome.admissions.push({
        headers: new Headers(observed.headers ?? request?.headers),
        body: typeof observed.body === "string" ? JSON.parse(observed.body) : undefined,
      });
      // The request itself is what these tests assert on, so the API declines it.
      return Promise.resolve(Response.json({ detail: "declined" }, { status: 403 }));
    }) as typeof fetch,
  );
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => createAgent("assistant-1"),
    getAllAgentIds: () => ["assistant-1"],
    sessionManager: new AgentRunSessionManager(),
    verifyRunTerminalToken: () => Promise.resolve(options.verification !== "rejected"),
    createRuntime: () => ({
      stream: async () => {
        const toolInput = { input: "What is the balance?" };
        await observeAdmittedAgentToolCalls(
          {
            id: "assistant-turn-1",
            role: "assistant",
            parts: [{
              type: "tool-call",
              toolCallId: DELEGATE_CALL_ID,
              toolName: "agent_billing",
              args: toolInput,
            }],
          } as unknown as Message,
        );
        try {
          await executeLocalChild({
            agentId: "billing",
            input: toolInput.input,
            toolName: "agent_billing",
            toolInput,
            context: { toolCallId: DELEGATE_CALL_ID },
            execute: () => {
              outcome.ranInProcess = true;
              return Promise.resolve({ text: "in-process answer", status: "completed" });
            },
          });
        } catch (error) {
          const detail = (error as { detail?: unknown } | null)?.detail;
          outcome.failure = `${error instanceof Error ? error.message : String(error)} ${
            typeof detail === "string" ? detail : ""
          }`;
        }
        return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      },
    }),
  });
  const body = createAgentStreamRequestBody(
    options.credentials === null ? {} : {
      credentials: options.credentials ?? { authToken },
    },
  );
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    requestId: runId,
    projectId,
  });
  const headers: Record<string, string> = { "x-veryfront-control-plane-jws": jws };
  if (options.credentials === undefined) {
    headers["x-veryfront-inference-token"] = "run-inference-token";
  }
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
    {
      ...createCtx(publicKeyPem),
      projectId,
      ...(options.proxyToken ? { proxyToken: options.proxyToken } : {}),
    },
  );
  assertExists(result.response);
  assertEquals(result.response.status, 200, await result.response.clone().text());
  await result.response.text();
  return outcome;
}

describe("agent stream delegated child run binding", () => {
  const originalEnv = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const key of API_ENV_KEYS) {
      originalEnv.set(key, Deno.env.get(key));
      Deno.env.delete(key);
    }
    Deno.env.set("VERYFRONT_API_URL", API_ORIGIN);
  });
  afterEach(() => {
    restoreMockFetch();
    for (const [key, value] of originalEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  });

  it("admits a delegate call as a child of the verified run with that run's credentials", async () => {
    const outcome = await delegateThroughHandler();

    assertEquals(outcome.admissions.length, 1, outcome.failure);
    const admission = outcome.admissions[0]!;
    assertEquals(admission.headers.get("Authorization"), `Bearer ${authToken}`);
    assertEquals(admission.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), terminalToken);
    assertEquals(admission.headers.get("X-Veryfront-Run-Execution-Mode"), "inherited");
    assertEquals(admission.body, {
      project_id: projectId,
      target: { type: "agent", id: "billing" },
      parent_run_id: canonicalRunId,
      tool_call_id: DELEGATE_CALL_ID,
      input: { text: "What is the balance?" },
    });
    assertEquals(outcome.ranInProcess, false);
  });

  it("admits the child run on the run API when model calls use a separate origin", async () => {
    Deno.env.set("VERYFRONT_PUBLIC_API_BASE_URL", INFERENCE_ORIGIN);

    const outcome = await delegateThroughHandler();

    assertEquals(outcome.admissionOrigins, [API_ORIGIN], outcome.failure);
    assertEquals(outcome.admissions.length, 1);
    assertEquals(outcome.ranInProcess, false);
  });

  for (
    const [name, options] of [
      ["the request carries no terminal token", { terminal: null }],
      ["the terminal token is not verified for the run", { verification: "rejected" }],
    ] as const
  ) {
    it(`refuses a delegate call when ${name}`, async () => {
      const outcome = await delegateThroughHandler(options);

      assertEquals(outcome.admissions, []);
      assertEquals(outcome.ranInProcess, false);
      assertExists(outcome.failure);
      assertStringIncludes(outcome.failure, REFUSAL);
    });
  }

  it("never admits a child run with the host identity", async () => {
    // No run-bound credential: the run keeps the behaviour of an unbound run.
    const outcome = await delegateThroughHandler({
      credentials: null,
      proxyToken: "host-proxy-token",
    });

    assertEquals(outcome.admissions, []);
    assertEquals(outcome.failure, undefined);
    assertEquals(outcome.ranInProcess, true);
  });
});
