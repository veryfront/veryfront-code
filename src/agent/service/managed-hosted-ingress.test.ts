import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import {
  hostedAcceptedChildEvidenceFromCapability,
  hostedRunCanResolveAcceptedChildInput,
} from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  parseManagedAgUiAgentIngress,
  parseManagedDurableAgentIngress,
} from "./managed-hosted-ingress.ts";

const projectId = "10000000-1000-4000-8000-100000000005";
const conversationId = "10000000-1000-4000-8000-100000000001";
const messageId = "10000000-1000-4000-8000-100000000002";

function authenticate() {
  return Promise.resolve({ userId: "user-1", authToken: "broker-auth-secret" });
}

function verifyProjectAccess() {
  return Promise.resolve({ success: true as const, projectSlug: "demo" });
}

describe("managed agent ingress", () => {
  for (const kind of ["durable", "ag-ui"] as const) {
    for (const credential of ["run-event-secret", "inference-secret", "delegated-user-secret"]) {
      it(`refuses reflected sealed ${credential} in ${kind} executor data`, async () => {
        const messages = kind === "durable"
          ? [{ id: "m1", role: "user", parts: [{ type: "text", text: credential }] }]
          : [{ id: "m1", role: "user", content: credential }];
        const payload = kind === "durable"
          ? {
            messages,
            context: { conversationId, projectId, branchId: "branch-1" },
            durableRootRun: { runId: "run_root_1", messageId },
          }
          : {
            threadId: conversationId,
            runId: "run-1",
            messages,
            tools: [],
            context: [{ description: "veryfront.projectId", value: JSON.stringify(projectId) }],
          };
        const request = sealIngressCredentials(
          new Request("https://agent.example.test/api/" + kind, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer request-auth-secret",
              "X-Veryfront-Run-Event-Token": "run-event-secret",
              "X-Veryfront-Inference-Token": "inference-secret",
              "X-Veryfront-Delegated-User-Token": "delegated-user-secret",
            },
            body: JSON.stringify(payload),
          }),
        );
        const options = {
          authenticate,
          verifyProjectAccess,
          verifyRunEventAppendToken: () => Promise.resolve(true),
        };
        const result = kind === "durable"
          ? await parseManagedDurableAgentIngress(request, options)
          : await parseManagedAgUiAgentIngress(request, options);
        assert(result instanceof Response);
        const body = await result.json();
        assertEquals({ status: result.status, body }, {
          status: 403,
          body: { errorCode: "BROKER_INGRESS_SCOPE_DENIED" },
        });
      });
    }
  }

  it("projects a writer-verified resume call into detached executor data", async () => {
    const resumeToolCall = {
      id: "call-inbox:resume-1",
      name: "outlook__list_threads",
      input: { folder: "inbox", options: { limit: 2, unread: true } },
    };
    const result = await parseManagedDurableAgentIngress(
      new Request("https://agent.example.test/api/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Veryfront-Run-Event-Token": "run-event-secret",
        },
        body: JSON.stringify({
          messages: [],
          context: { conversationId, projectId, branchId: "branch-1" },
          durableRootRun: { runId: "run_root_1", messageId },
          resumeToolCall,
        }),
      }),
      {
        authenticate,
        verifyProjectAccess,
        verifyRunEventAppendToken: () =>
          Promise.resolve({
            verified: true,
            resumeToolCallSha256:
              "c2158c29f20bd685f52a531c930512a5e49f8d3b8569b2d989fc2efa28afcf58",
          }),
      },
    );

    if (result instanceof Response) throw new Error("Expected managed durable ingress");
    assertEquals(result.executor.serverResolvedResumeToolCall, resumeToolCall);
    assertEquals(result.executor.serverEnvelopeVerified, false);
    assertEquals(Object.hasOwn(result.executor, "resumeToolCallSha256"), false);
    assertEquals(JSON.stringify(result.executor).includes("run-event-secret"), false);
    const parsedResumeToolCall = result.broker.getParsedRequest().serverResolvedResumeToolCall;
    if (
      parsedResumeToolCall &&
      parsedResumeToolCall.input.options !== null &&
      typeof parsedResumeToolCall.input.options === "object" &&
      !Array.isArray(parsedResumeToolCall.input.options) &&
      Object.hasOwn(parsedResumeToolCall.input.options, "limit")
    ) {
      Reflect.set(parsedResumeToolCall.input.options, "limit", 99);
    }
    assertEquals(result.executor.serverResolvedResumeToolCall, resumeToolCall);
    for (const key of ["authToken", "authorization", "headers", "resumeToolCallSha256"]) {
      assertEquals(key in result.executor, false);
    }
  });

  it("rejects caller history provenance even with a valid run-event writer token", async () => {
    const trustedHistoryMessageIds = [
      "assistant-load-skill",
      "assistant-load-skill:tool:load-plan",
    ];
    const result = await parseManagedDurableAgentIngress(
      new Request("https://agent.example.test/api/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Veryfront-Run-Event-Token": "run-event-secret",
        },
        body: JSON.stringify({
          messages: [],
          context: { conversationId, projectId, branchId: "branch-1" },
          durableRootRun: { runId: "run_root_1", messageId },
          serverResolvedTrustedHostedHistoryMessageIds: trustedHistoryMessageIds,
        }),
      }),
      {
        authenticate,
        verifyProjectAccess,
        verifyRunEventAppendToken: () => Promise.resolve({ verified: true }),
      },
    );

    if (result instanceof Response) throw new Error("Expected managed durable ingress");
    assertEquals(
      Object.hasOwn(result.executor, "serverResolvedTrustedHostedHistoryMessageIds"),
      false,
    );
    assertEquals(
      result.broker.getParsedRequest().serverResolvedTrustedHostedHistoryMessageIds,
      undefined,
    );
    assertEquals(result.executor.serverEnvelopeVerified, false);
    assertEquals(JSON.stringify(result.executor).includes("run-event-secret"), false);
  });

  it("keeps caller-supplied trusted hosted history ids out of the executor without writer verification", async () => {
    const result = await parseManagedDurableAgentIngress(
      new Request("https://agent.example.test/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [],
          context: { conversationId, projectId, branchId: "branch-1" },
          durableRootRun: { runId: "run_root_1", messageId },
          serverResolvedTrustedHostedHistoryMessageIds: [
            "caller-assistant",
            "caller-assistant:tool:load-plan",
          ],
        }),
      }),
      { authenticate, verifyProjectAccess },
    );

    if (result instanceof Response) throw new Error("Expected managed durable ingress");
    assertEquals(
      Object.hasOwn(result.executor, "serverResolvedTrustedHostedHistoryMessageIds"),
      false,
    );
    assertEquals(result.executor.serverEnvelopeVerified, false);
  });

  for (const kind of ["durable", "ag-ui"] as const) {
    for (
      const credential of [
        "broker-auth-secret",
        "request-auth-secret",
        "run-event-secret",
        "inference-secret",
      ]
    ) {
      for (
        const placement of [
          "message",
          "url",
          "property name",
          "encoded url",
          "encoded property name",
        ] as const
      ) {
        it(`rejects ${credential} embedded in ${kind} ${placement}`, async () => {
          const text = placement === "message" ? `Use ${credential} for this request` : "Hello";
          const visibleCredential = placement.startsWith("encoded")
            ? "%ZZ" + credential.replaceAll("-", "%252D")
            : credential;
          const extra = placement === "url" || placement === "encoded url"
            ? {
              attachments: [{
                url: `https://files.test/document?token=${visibleCredential}&download=1`,
              }],
            }
            : placement === "property name" || placement === "encoded property name"
            ? { [`result-${visibleCredential}-metadata`]: "value" }
            : {};
          const payload = kind === "durable"
            ? {
              messages: [{ id: "m1", role: "user", parts: [{ type: "text", text }] }],
              context: { conversationId, projectId, branchId: "branch-1" },
              durableRootRun: { runId: "run_root_1", messageId },
              forwardedProps: extra,
            }
            : {
              threadId: conversationId,
              runId: "run-1",
              messages: [{ id: "m1", role: "user", content: text }],
              tools: [],
              context: [{ description: "veryfront.projectId", value: JSON.stringify(projectId) }],
              state: extra,
            };
          const request = new Request(`https://agent.example.test/api/${kind}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer request-auth-secret",
              "X-Veryfront-Run-Event-Token": "run-event-secret",
              "X-Veryfront-Inference-Token": "inference-secret",
            },
            body: JSON.stringify(payload),
          });
          const options = {
            authenticate,
            verifyProjectAccess,
            verifyRunEventAppendToken: () => Promise.resolve(true),
          };
          const result = kind === "durable"
            ? await parseManagedDurableAgentIngress(request, options)
            : await parseManagedAgUiAgentIngress(request, options);
          assert(result instanceof Response);
          assertEquals(result.status, 403);
          assertEquals(await result.json(), { errorCode: "BROKER_INGRESS_SCOPE_DENIED" });
        });
      }
    }
  }

  for (const verify of [false, true]) {
    it(`admits durable ingress without a resolved project slug (verify=${verify})`, async () => {
      const request = new Request("https://agent.example.test/api/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Veryfront-Run-Event-Token": "run-event-secret",
        },
        body: JSON.stringify({
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hello" }] }],
          context: { conversationId, branchId: "branch-1", projectId },
          durableRootRun: { runId: "run_root_1", messageId },
        }),
      });
      const result = await parseManagedDurableAgentIngress(request, {
        authenticate,
        ...(verify
          ? { verifyProjectAccess: () => Promise.resolve({ success: true as const }) }
          : {}),
        verifyRunEventAppendToken: () => Promise.resolve(true),
      });
      if (result instanceof Response) throw new Error("Expected managed durable ingress");
      assertEquals(result.executor.projectSlug, null);
      assert(
        result.executor.context !== null && typeof result.executor.context === "object" &&
          !Array.isArray(result.executor.context),
      );
      assertEquals(Object.hasOwn(result.executor.context, "projectSlug"), false);
      assertEquals(result.executor.context.conversationId, conversationId);
      assertEquals(result.executor.projectId, projectId);
    });
  }

  it("separates durable broker authority from a detached executor request", async () => {
    const request = new Request("https://agent.example.test/api/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Veryfront-Run-Event-Token": "run-event-secret",
        "X-Veryfront-Inference-Token": "inference-secret",
      },
      body: JSON.stringify({
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hello" }] }],
        context: { conversationId, projectId, branchId: "branch-1" },
        durableRootRun: { runId: "run_root_1", messageId },
      }),
    });

    const result = await parseManagedDurableAgentIngress(request, {
      authenticate,
      verifyProjectAccess,
      verifyRunEventAppendToken: () => Promise.resolve(true),
    });
    if (result instanceof Response) throw new Error("Expected managed durable ingress");

    assertEquals(result.kind, "durable");
    assertEquals(result.executor.kind, "durable");
    assertEquals(result.executor.projectId, projectId);
    assertEquals(result.executor.projectSlug, "demo");
    assertEquals(result.executor.durableRootRun, { runId: "run_root_1", messageId });
    assertEquals(result.executor.serverEnvelopeVerified, false);
    assertEquals(
      JSON.stringify(result),
      JSON.stringify({
        kind: "durable",
        broker: {},
        executor: result.executor,
      }),
    );

    const serialized = JSON.stringify(result.executor);
    for (const secret of ["broker-auth-secret", "run-event-secret", "inference-secret"]) {
      assertEquals(serialized.includes(secret), false);
    }
    for (const forbiddenKey of ["authToken", "authorization", "rawRequest", "headers"]) {
      assertEquals(forbiddenKey in result.executor, false);
    }

    assertEquals(typeof result.broker.createInferenceModelResolver(), "function");
    assertEquals(
      typeof result.broker.createRunEventWriterCapability({
        apiUrl: "https://api.example.test",
      })?.mintChildRunEventWriterCapability,
      "function",
    );
    assertEquals(result.broker.getParsedRequest().authToken, "broker-auth-secret");

    const parsed = result.broker.getParsedRequest();
    const originalText = parsed.messages[0]?.parts[0];
    if (originalText && typeof originalText === "object" && "text" in originalText) {
      originalText.text = "mutated after projection";
    }
    assertEquals(JSON.stringify(result.executor).includes("mutated after projection"), false);
  });

  it("preserves AG-UI validation shape and keeps unverified replay state out of the executor", async () => {
    const invalid = await parseManagedAgUiAgentIngress(
      new Request("https://agent.example.test/api/ag-ui", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "missing-thread-and-messages" }),
      }),
      { authenticate, verifyProjectAccess },
    );
    if (!(invalid instanceof Response)) throw new Error("Expected validation response");
    assertEquals(invalid.status, 400);
    const invalidBody = await invalid.json();
    assertEquals((invalidBody as { errorCode?: unknown }).errorCode, "VALIDATION_ERROR");
    assertEquals(typeof (invalidBody as { message?: unknown }).message, "string");

    const result = await parseManagedAgUiAgentIngress(
      new Request("https://agent.example.test/api/ag-ui", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: "11111111-1111-4111-8111-111111111111",
          runId: "run-1",
          messages: [{ id: "u1", role: "user", content: "Hello" }],
          tools: [],
          context: [{ description: "veryfront.projectId", value: JSON.stringify(projectId) }],
          forwardedProps: {
            serverResolvedProviderReplayCheckpoints: { forged: "replay-secret" },
          },
          serverResolvedProviderReplayCheckpoints: { forged: "top-level-replay-secret" },
          resumeToolCall: {
            id: "counterfeit:resume-1",
            name: "outlook__list_threads",
            input: { folder: "inbox" },
          },
        }),
      }),
      { authenticate, verifyProjectAccess },
    );
    if (result instanceof Response) throw new Error("Expected managed AG-UI ingress");

    assertEquals(result.kind, "ag-ui");
    assertEquals(result.executor.kind, "ag-ui");
    assertEquals(result.executor.agUi, {
      threadId: "11111111-1111-4111-8111-111111111111",
      runId: "run-1",
      parentRunId: null,
      tools: [],
      context: [{ description: "veryfront.projectId", value: JSON.stringify(projectId) }],
    });
    const serialized = JSON.stringify(result.executor);
    assertEquals(serialized.includes("broker-auth-secret"), false);
    assertEquals(serialized.includes("replay-secret"), false);
    assertEquals(Object.hasOwn(result.executor, "serverResolvedResumeToolCall"), false);
    assertEquals(result.broker.createInferenceModelResolver(), undefined);
    assertEquals(
      result.broker.createRunEventWriterCapability({ apiUrl: "https://api.example.test" }),
      undefined,
    );
  });

  it("authenticates AG-UI before reading the request body", async () => {
    const request = new Request("https://agent.example.test/api/ag-ui", {
      method: "POST",
      headers: { "X-Veryfront-Run-Event-Token": "must-stay-broker-private" },
      body: "not json",
    });
    const response = new Response("unauthenticated", { status: 401 });
    const result = await parseManagedAgUiAgentIngress(request, {
      authenticate: (applicationRequest) => {
        assertEquals(applicationRequest.headers.get("X-Veryfront-Run-Event-Token"), null);
        return Promise.resolve(response);
      },
    });

    assertEquals(result, response);
    assertEquals(request.bodyUsed, false);
    assertEquals(
      request.headers.get("X-Veryfront-Run-Event-Token"),
      "must-stay-broker-private",
    );
  });
});

it("installs parent-scoped accepted input evidence on managed writer capabilities", async () => {
  const canonicalRunId = "11111111-1111-4111-8111-111111111111";
  const writerToken = `header.${
    btoa(JSON.stringify({
      projectId,
      runId: "run_root_1",
      workerGeneration: { projectId, runId: "run_root_1", canonicalRunId },
    }))
  }.signature`;
  const terminalToken = `header.${
    btoa(JSON.stringify({
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      runId: "run_root_1",
      canonicalRunId,
      dispatchNonce: "synthetic-dispatch",
    }))
  }.signature`;
  const result = await parseManagedDurableAgentIngress(
    new Request("https://agent.example.test/api/runs", {
      method: "POST",
      headers: {
        "X-Veryfront-Run-Event-Token": writerToken,
        "X-Veryfront-Run-Terminal-Token": terminalToken,
      },
      body: JSON.stringify({
        messages: [],
        context: { conversationId, projectId, branchId: "branch-1" },
        durableRootRun: { runId: "run_root_1", messageId },
      }),
    }),
    { authenticate, verifyProjectAccess, verifyRunEventAppendToken: () => Promise.resolve(true) },
  );
  if (result instanceof Response) {
    throw new Error(`Expected managed ingress: ${await result.text()}`);
  }
  const calls: Request[] = [];
  const capability = result.broker.createRunEventWriterCapability({
    apiUrl: "https://api.example.test/v1",
    fetch: (url, init) => {
      calls.push(new Request(url, init));
      return Promise.resolve(Response.json({ data: [], page_info: { next: null } }));
    },
  });
  assertEquals(hostedRunCanResolveAcceptedChildInput(capability, "run_root_1", projectId), true);
  const evidence = hostedAcceptedChildEvidenceFromCapability(capability, "run_root_1", projectId);
  assertThrows(() =>
    hostedAcceptedChildEvidenceFromCapability(capability, "run_root_1", "foreign-project")
  );
  assertEquals(await evidence.readParentToolResults(), []);
  assertEquals(calls.length, 1);
  assert(calls[0]);
  assertEquals(
    calls[0].url.startsWith(`https://api.example.test/v1/runs/${canonicalRunId}/events?`),
    true,
  );
  assertEquals(calls[0].headers.get("Authorization"), "Bearer broker-auth-secret");
});
