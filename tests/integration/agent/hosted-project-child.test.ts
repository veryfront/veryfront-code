import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { createHostedServiceAuth } from "#veryfront/agent/service/auth.ts";
import { signCanonicalWriter } from "#veryfront/agent/service/canonical-writer.test-helpers.ts";
import { parseHostedChatRequestFromRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";
import { hostedInheritedRunAdmitter } from "#veryfront/agent/hosted/terminal-credential.ts";
import { createHostedRunEventWriterCapabilityForRequest } from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import { createDefaultHostedInvokeAgentTool } from "#veryfront/agent/hosted/default-invoke-agent-tool.ts";

const apiUrl = "https://api.example.com";
const conversationId = "11111111-1111-4111-8111-111111111111";
const projectRoutingFlag = "VERYFRONT_HOSTED_PROJECT_CHILD_ROUTING";
const parentRunId = "parent-run";
const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "55555555-5555-4555-8555-555555555555";

const claims = {
  runId: parentRunId,
  canonicalRunId: parentId,
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  dispatchNonce: "generation",
};
const terminal = "header." + btoa(JSON.stringify(claims)) + ".signature";

async function parseStarterParent(
  agentId?: string,
  options: { omitTerminal?: boolean; copyResult?: boolean } = {},
) {
  const { token, publicKeyPem, serverId } = await signCanonicalWriter({
    projectId,
    runId: parentRunId,
    agentId,
  });
  setEnv("OAUTH_PUBLIC_KEY", publicKeyPem);
  setEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID", serverId);
  const auth = createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.com",
      OAUTH_PUBLIC_KEY: publicKeyPem,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
    }),
  });
  const parent = await parseHostedChatRequestFromRequest(
    new Request("https://agent.example.com/api/runs/execute", {
      method: "POST",
      headers: {
        "X-Veryfront-Run-Event-Token": token,
        ...(options.omitTerminal ? {} : { "X-Veryfront-Run-Terminal-Token": terminal }),
      },
      body: JSON.stringify({
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Multiply" }] }],
        context: { projectId, branchId: null, conversationId },
        forwardedProps: { agentId: "veryfront" },
        durableRootRun: { runId: parentRunId, messageId: "33333333-3333-4333-8333-333333333333" },
      }),
    }),
    {
      authenticate: () => Promise.resolve({ userId: "user", authToken: "test-invocation" }),
      verifyProjectAccess: () => Promise.resolve({ success: true }),
      verifyRunEventAppendToken: options.copyResult
        ? async (input) => ({ ...await auth.verifyRunEventAppendToken(input) })
        : auth.verifyRunEventAppendToken,
    },
  );
  assert(!(parent instanceof Response), "Expected a verified durable chat");
  assertEquals(parent.agentId, undefined);
  return parent;
}

it("routes a verified durable chat to the starter calculator without exposing its parent identity", async () => {
  setEnv(projectRoutingFlag, "true");
  const parent = await parseStarterParent("veryfront");
  const calls: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    calls.push(path);
    if (path === "/runs/" + parentId + "/child-runs") {
      return Response.json({ data: [], page_info: { next: null } });
    }
    if (path === "/projects/" + projectId + "/tools") {
      return Response.json({ data: [{ id: "calculator" }] });
    }
    assertEquals(path, "/runs");
    assertEquals(req.headers.has("X-Veryfront-Run-Execution-Mode"), false);
    assertEquals(req.headers.has("X-Veryfront-Run-Terminal-Token"), false);
    const body = await req.json();
    assertEquals(body.project_id, projectId);
    assertEquals(body.parent_run_id, parentId);
    assertEquals(body.target, { type: "agent", id: "assistant" });
    assertEquals(body.execution.runtime, { type: "main_branch" });
    const { default: calculator } = await import(
      "../../../templates/files/ai-agent/tools/calculator.ts"
    );
    return Response.json({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      run_id: "child-run",
      project_id: projectId,
      parent_run_id: parentId,
      target: body.target,
      conversation_id: "22222222-2222-4222-8222-222222222222",
      output_message_id: "44444444-4444-4444-8444-444444444444",
      status: "completed",
      output: await calculator.execute({ operation: "multiply", a: 6, b: 7 }),
    });
  };
  const tool = createDefaultHostedInvokeAgentTool({
    context: {
      projectId,
      conversationId,
      branchId: null,
      authToken: parent.authToken,
      model: "test",
      parentRunId,
      parentMessageId: parent.durableRootRun?.messageId,
      agentId: "veryfront",
    },
    runEventWriterCapability: createHostedRunEventWriterCapabilityForRequest(parent, {
      apiUrl,
      runId: parentRunId,
      canonicalRunId: parentId,
      inheritedAdmitter: hostedInheritedRunAdmitter(parent, { apiUrl, fetch: send }),
    }),
    getConfig: () => ({ apiUrl, apiMcpUrl: apiUrl + "/mcp" }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    trace: (_, operation) => operation(),
    setTraceAttributes: () => {},
    createBashTool: () => Promise.resolve({ tools: {} }),
    resolveModelId: (model) => model,
    resolveProvider: () => "test",
    resolveChildAgentExecutionConfig: () =>
      Promise.resolve({ system: "Use calculator", toolNames: ["calculator"] }),
    startRuntime: () => {
      throw new Error("Caller must not execute project code");
    },
  });
  const result = await tool.execute({
    agent_id: "assistant",
    prompt: "Multiply 6 by 7",
    context: {},
  }, { toolCallId: "calculate" });
  assertEquals("text" in result && result.text, '{"result":42}');
  assertEquals(calls, [
    "/runs/" + parentId + "/child-runs",
    "/projects/" + projectId + "/tools",
    "/runs",
  ]);
});

it("requires a terminal capability for project routing", async () => {
  setEnv(projectRoutingFlag, "true");
  const parent = await parseStarterParent("veryfront", { omitTerminal: true });
  assertEquals(
    hostedInheritedRunAdmitter(parent, { apiUrl: "https://api.example.com" }),
    undefined,
  );
});

for (
  const scenario of [
    { name: "disabled by default", agentId: "veryfront", enabled: false },
    { name: "missing signed identity", agentId: undefined, enabled: true },
    {
      name: "copied verification without operator provenance",
      agentId: "veryfront",
      enabled: true,
      copyResult: true,
    },
    { name: "different signed agent", agentId: "builder", enabled: true },
    {
      name: "different project",
      agentId: "veryfront",
      enabled: true,
      project: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
    },
  ]
) {
  it("keeps inherited admission for durable chat: " + scenario.name, async () => {
    if (scenario.enabled) setEnv(projectRoutingFlag, "true");
    else deleteEnv(projectRoutingFlag);
    const parent = await parseStarterParent(scenario.agentId, { copyResult: scenario.copyResult });

    const calls: string[] = [];
    const admit = hostedInheritedRunAdmitter(parent, {
      apiUrl,
      fetch: (input, init) => {
        const req = new Request(input, init);
        calls.push(
          new URL(req.url).pathname + ":" + req.headers.get("X-Veryfront-Run-Execution-Mode"),
        );
        return Promise.resolve(new Response(null, { status: 403 }));
      },
    });
    assert(admit);
    await assertRejects(() =>
      admit("calculate", "Multiply")({
        agentId: "assistant",
        parentRunId,
        projectId: scenario.project ?? projectId,
        apiUrl,
        authToken: "ignored",
        projectChild: {
          overrides: {},
          resolveTools: () => Promise.resolve({ names: ["calculator"], excluded: [] }),
        },
      })
    );
    assertEquals(calls, ["/runs:inherited"]);
  });
}
