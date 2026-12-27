import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { runCanonicalWriterProgram } from "#veryfront/agent/service/canonical-writer.test-helpers.ts";

// Synthetic API/provider/allocator transports, real service composition and
// executor protocol. Hosted image/cluster qualification remains separate.
const program = `
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { createInstalledCanonicalAgentService } from "veryfront/internal/server/http-broker";
import { initializeExecutorRuntimeContracts } from "veryfront/internal/agent/executor-runtime";
import { createHostedServiceAuth } from "./src/agent/service/auth.ts";
import { readIngressCredential, sealIngressCredentials } from "./src/security/http/ingress-credentials.ts";
import { invocation, signedRequest, projectId, userId } from "./src/agent/service/broker-ingress.test-helpers.ts";
import { createExecutorChannel } from "./src/agent/executor/channel.ts";
import { createExecutorRuntimeInstallation } from "./src/agent/hosted/executor-runtime-install.ts";
import { createExecutorDiscovery } from "./src/agent/hosted/executor-discovery.ts";
import { createExecutorProjectToolRuntime } from "./src/agent/hosted/executor-project-runtime.ts";
import { agent } from "./src/agent/factory.ts";
import { tool } from "./src/tool/factory.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { __runWithOutboundFetchTransportForTests } from "./src/security/http/outbound-fetch.ts";
import { metrics } from "./src/metrics/index.ts";
import { withMockFetch } from "./src/testing/mock-fetch.ts";
import { setEnv } from "./src/platform/compat/process.ts";
await initializeExecutorRuntimeContracts();
const data = JSON.parse(await new Response(Deno.stdin.readable).text());
const sourceId = "00000000-0000-4000-8000-000000000099", environmentId = "00000000-0000-4000-8000-000000000098";
const canonicalId = "30000000-3000-4000-8000-300000000001";
const image = "ghcr.io/veryfront/source@sha256:" + "a".repeat(64);
const source = { type: "release", releaseId: "release-1" };
const owner = { scopeKind: "project", projectId: sourceId };
const apiUrl = data.destinations ? "https://93.184.216.35/api" : "https://93.184.216.34/api";
const inferenceApiBaseUrl = data.destinations ? "https://93.184.216.36/api" : apiUrl;
const terminal = "header." + btoa(JSON.stringify({ runId: "run-1", canonicalRunId: canonicalId, tokenUse: "run_event_writer", writerPurpose: "current_run_terminal", dispatchNonce: "33333333-3333-4333-8333-333333333333" })) + ".signature";
const base = invocation();
const branchId = "00000000-0000-4000-8000-000000000077";
const body = invocation({
 run: { ...base.run, project: { ...base.run.project, runtimeTargetBranchName: "main" }, eventCursor: { canonicalRunId: canonicalId, latestEventId: 0, latestExternalEventSequence: 0 } },
 sourceProject: { projectId: sourceId, projectSlug: "private-source", runtimeTargetKind: "environment", runtimeTargetEnvironmentId: environmentId, runtimeTargetEnvironmentName: "production" },
 agentEntrypoint: { path: "agents/selected.ts" },
 messages: [{ id: "user-input", role: "user", content: "Inspect the claim" }],
 tools: [{ name: "inspect", description: "Inspect", parameters: { type: "object", properties: { query: { type: "string" } } } }],
 forwardedProps: { runtimeOverrides: { serverResolvedProjectTools: ["inspect"] } },
 projectEventPersistence: { mode: "runtime-owned-v1", canonicalRunId: canonicalId, latestEventId: 0, latestExternalEventSequence: 0 }, platformToolDependencies: [],
 accountAgentPublication: { version: 1, accountId: "00000000-0000-4000-8000-000000000097", publicationId: "00000000-0000-4000-8000-000000000096", publicationAccessKey: "synthetic-access-key", executionProjectId: projectId, sourceProjectId: sourceId, releaseId: "release-1", agentId: "builder", requestedByUserId: userId },
});
if (data.branchScope) { body.run.project.runtimeTargetKind = "preview_branch"; body.run.project.runtimeTargetBranchId = branchId; }
if (data.outputOverride) body.forwardedProps.runtimeOverrides.maxOutputTokens = 8192;
if (data.environmentContext) body.context = [{ type: "json", title: "studio_context", data: { environmentContext: "Run-specific ledger context" } }];
if (data.apiTools) body.tools.push({ name: "api_review", description: "Review through the API", parameters: { type: "object", properties: { query: { type: "string" } } } });
if (data.onlyApiTool) body.forwardedProps.runtimeOverrides.allowedTools = ["api_review"];
if (data.omitEntrypoint) { delete body.agentEntrypoint; delete body.accountAgentPublication; }
if (data.emptyTools) body.forwardedProps.runtimeOverrides.allowedTools = [];
const contract = await import("./src/agent/runtime/agent-invocation-contract.ts");
const parsedBody = contract.safeParseRuntimeAgentRunInvocationValue(body);
if (!parsedBody.success) throw new Error("Synthetic request schema: " + JSON.stringify(parsedBody.error.issues?.map(issue => ({ path: issue.path, message: issue.message }))));
const internal = await import("./src/internal-agents/schema.ts");
const parsedInternal = internal.getInternalAgentControlPlaneStreamRequestSchema().safeParse(contract.buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsedBody.data));
if (!parsedInternal.success) throw new Error("Synthetic internal schema: " + JSON.stringify(parsedInternal.error.issues?.map(issue => ({ path: issue.path, message: issue.message }))));
const signed = await signedRequest(body, { projectId: sourceId, audience: "private-source" });
signed.request.headers.set("x-veryfront-run-event-token", data.token);
if (data.pauseControl) signed.request.headers.set("x-veryfront-run-stop-token", "private-stop-token");
signed.request.headers.set("x-veryfront-run-terminal-token", terminal);
const realAuth = createHostedServiceAuth({ getConfig: () => ({ OAUTH_PUBLIC_KEY: data.publicKeyPem, SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: data.serverId, NODE_ENV: "production", VERYFRONT_API_URL: apiUrl }) });
const auth = { ...realAuth,
 authenticateRequest: async request => readIngressCredential(request, "authorization") === "Bearer control-token" ? { userId: "controller", authToken: "control-token" } : new Response(null, { status: 401 }),
 verifyRunResumeToken: async input => input.token === "control-token" && input.runId === "run-1",
 verifyJwt: async () => ({ success: true, userId, email: "synthetic@example.test", token: "broker-token" }), verifyRunTerminalToken: async value => value.token === terminal && value.projectId === projectId && value.runId === "run-1" };
let knowledgeReads = 0, apiResumes = 0, pauseReads = 0;
let completeApiTool;
let allocations = 0, executions = 0, modelCalls = 0, cursor = 0, wire = "";
const events = [], admissions = [], personActions = [], metricRequests = [];
if (data.metrics) {
 setEnv("OTEL_METRICS_ENABLED", "true");
 setEnv("VERYFRONT_API_INTERNAL_USER", "synthetic-user");
 setEnv("VERYFRONT_API_INTERNAL_PASS", "synthetic-pass");
}
let asPersonSeen;
// A publication broker records each tool call's admission; a project broker does not.
const publications = !data.projectBroker;
const personTool = data.personAction || data.projectBroker;
let currentRequest, peer, peerCleanup = Promise.resolve();
const view = (phase = "ready", reason) => ({ binding: { allocationId: currentRequest.allocationId, invocationId: currentRequest.invocationId, owner: currentRequest.owner, source: currentRequest.source, executionProfile: currentRequest.executionProfile, generation: 1, brokerInstanceId: "broker-test" }, phase, expiresAt: Math.min(Date.now() + 60000, currentRequest.hardDeadlineAt), ...(reason ? { reason } : {}), ...(phase === "ready" ? { endpoint: { address: "192.0.2.10", port: 8081, podUid: "pod-test", nodeName: "node-test", image, channelAuthenticated: false } } : {}) });
const allocator = { allocate: async request => { allocations++; currentRequest = request; return view(); }, observe: async () => view(), renew: async () => view(), release: async (_binding, reason) => view("released", reason) };
const connectTransport = async ({ binding }) => {
 const outbound = new TransformStream({ transform(chunk, controller) { wire += new TextDecoder().decode(chunk); controller.enqueue(chunk); } });
 const inbound = new TransformStream();
 const installation = createExecutorRuntimeInstallation({ mode: "project-tools", binding, artifact: { version: 1, owner, source, root: "project" }, async install(input, signal, context) {
  const inspect = tool({ id: "inspect", description: "Inspect a claim", inputSchema: defineSchema(v => v.object({ query: v.string() }))(), ...(personTool ? { actsForPerson: ["projects.search"] } : {}), execute: async (args, call) => { executions++; if (data.metrics) await peer.request("metrics.record", { samples: [{ kind: "counter", name: "installed_orders_total", value: 1, attributes: { project_id: projectId } }] }); assertEquals(args, { query: "approved" }); assertEquals(call.projectId, projectId); assertEquals(call.userId, userId); assertEquals(call.runId, "run-1"); if (data.branchScope) assertEquals(call.branch, branchId);
   if (personTool) { asPersonSeen = call.asPerson !== undefined; if (call.asPerson) return await call.asPerson.request({ capability: "projects.search", method: "GET", path: "/projects" }); }
   return { ok: true }; } });
  const discovery = createExecutorDiscovery({ binding, source, projectDir: "/synthetic-project", defaultAgentId: input.context.agentId, agentEntrypoint: input.agentEntrypoint, signal, backend: { load: async () => ({ agents: new Map([["builder", agent({ id: "builder", model: "veryfront-cloud/openai/synthetic", system: "Use inspect then answer", tools: data.disableTools ? false : { inspect: true, ...(data.denyApiTool ? { api_review: false } : {}) }, skills: false, ...(data.knowledge ? { knowledge: true } : {}), ...(data.explicitMcp ? { mcpServers: [{ kind: "veryfront-api", id: "unneeded" }] } : data.disableTools ? {} : { mcpServers: [] }) })]]), tools: new Map([["inspect", inspect]]), skills: new Map(), prompts: new Map(), resources: new Map(), workflows: new Map(), tasks: new Map(), schedules: new Map(), webhooks: new Map(), evals: new Map(), errors: [], sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" } }), cleanup: async () => {} } });
  return await createExecutorProjectToolRuntime({ input, discovery, signal, deadline: context.deadline });
 } });
 peer = createExecutorChannel({ binding, operations: installation.operations, transport: { readable: outbound.readable, writable: inbound.writable } });
 return { readable: inbound.readable, writable: outbound.writable, close() { peer.close(); peerCleanup = installation.close(); return peerCleanup; } };
};
const rest = async (value, init) => {
 const request = new Request(value, init), url = new URL(request.url);
 assert(url.origin === new URL(apiUrl).origin, "Source/run request must use the configured API destination");
 if (data.trailingApiBaseUrl) assertEquals(url.pathname.includes("//"), false);
 if (url.pathname.includes("/projects/")) {
  assertStringIncludes(url.pathname, "/projects/" + sourceId + "/releases/release-1/files");
  assertEquals(request.headers.get("authorization"), "Bearer source-read-token");
  if (data.knowledge && !url.pathname.endsWith("/AGENTS.md")) {
   return Response.json({ release_id: "release-1", release_version: "v1", data: [{ id: "knowledge-file", version_id: "knowledge-version", release_id: "release-1", release_version: "v1", path: "knowledge/claim.md", content: "Claim approval requires signed evidence.", type: "file", size: 45, updated_at: "2026-01-01T00:00:00.000Z" }], page_info: { self: null, first: null, next: null, prev: null } });
  }
  return url.pathname.endsWith("/AGENTS.md") ? Response.json({ path: "AGENTS.md", content: "Captured source context" }) : Response.json({ data: [], page_info: { next: null } });
 }
 if (url.pathname.includes("/pause-")) {
  assertEquals(request.headers.get("authorization"), "Bearer private-stop-token");
  pauseReads++; return Response.json(url.pathname.endsWith("pause-ack") ? { stop: false } : { stop: false, checkpoint: null });
 }
 assertStringIncludes(url.pathname, "/runs/" + canonicalId);
 if (url.pathname.endsWith("/runtime/admission")) return Response.json({ version: 1, accepted: true, identity: { project_id: projectId, canonical_run_id: canonicalId, public_run_id: "run-1" }, generation: { worker_id: "worker", dispatch_nonce: "33333333-3333-4333-8333-333333333333", transport_recovery_attempt: 0 }, lease_remaining_ms: 5000, acknowledged_event_id: 0, acknowledged_external_sequence: 0 });
 if (url.pathname.endsWith("/approval-requirements")) return Response.json({ data: [] });
 if (request.method === "GET") return Response.json({ id: canonicalId, status: "running" });
 if (url.pathname.endsWith("/delegated-actions")) {
  assertEquals(request.headers.get("authorization"), "Bearer " + data.token);
  assertEquals(request.headers.get("x-veryfront-managed-executor-broker-credential"), "broker.synthetic.credential");
  personActions.push(await request.json());
  return Response.json({ status: 200, body: { data: [{ id: "p-1" }] } });
 }
 if (url.pathname.endsWith("/events")) { const body = await request.json(); events.push(...body.events);
 const starts = body.tool_call_starts ?? [];
 const receipts = starts.map(start => { const event = body.events[start.event_index]; const id = cursor + start.event_index + 1; return { occurrence_id: start.occurrence_id, project_id: projectId, run_id: canonicalId, tool_call_id: event.toolCallId, public_tool_call_id: "public-" + event.toolCallId, admission_event_id: String(id + 1000), start_event_id: String(id) }; });
 admissions.push(...receipts); cursor += body.events.length;
 const encoded = JSON.stringify(body.events);
 if (data.apiTools && !apiResumes && encoded.includes('"api-call"') && (encoded.includes('"TOOL_CALL_END"') || encoded.includes('"ToolCallEnd"'))) await completeApiTool(); return Response.json({ run_id: canonicalId, latest_event_id: cursor, latest_external_event_sequence: 0, appended_count: body.events.length, ...(starts.length ? { tool_call_admissions: receipts } : {}) }); }
 throw new Error("Unexpected canonical API operation: " + url.pathname);
};
const transport = async (value, init) => {
 const request = new Request(value, init), url = new URL(request.url);
 if (url.pathname.includes("/pause-")) return new Response(null, { status: 401 });
 if (data.metrics && url.pathname.endsWith("/metrics")) { metricRequests.push(request); return Response.json({}); }
 if (data.knowledge && url.pathname.includes("/projects/")) { knowledgeReads++; return rest(request); }
 assert(url.origin === new URL(inferenceApiBaseUrl).origin, "Inference must use its configured destination");
 assertEquals(request.headers.get("authorization"), "Bearer inference-token");
 assertEquals(request.headers.get("x-veryfront-project-slug"), "demo-project");
 if (url.pathname.endsWith("/ai/models")) return Response.json({ models: [{ id: "synthetic", modelId: "openai/synthetic", provider: "openai", aliases: [], surface: "openai", operations: ["chat-completions"], transport: "chat-completions", supportedProviderTools: [], capabilities: { limit: { output: data.outputOverride ? 2048 : 4096 } } }] });
 assert(url.pathname.endsWith("/chat/completions"));
 const inference = await request.json();
 if (data.branchScope) assertStringIncludes(JSON.stringify(inference.messages), branchId);
 if (data.outputOverride) assertEquals(inference.max_completion_tokens ?? inference.max_tokens, 2048);
 if (data.environmentContext) assertStringIncludes(JSON.stringify(inference.messages), "Run-specific ledger context");
 if (data.emptyTools || data.disableTools) assertEquals(inference.tools === undefined || inference.tools.length === 0, true);
 const useApiTool = data.apiTools && !data.denyApiTool && !data.emptyTools && !data.disableTools;
 if (data.apiTools) assertEquals(inference.tools?.some(tool => tool.function?.name === "api_review") ?? false, Boolean(useApiTool));
 if (data.onlyApiTool) assertEquals(inference.tools?.some(tool => tool.function?.name === "inspect") ?? false, false);
 modelCalls++;
 if (useApiTool && modelCalls === 2) assertStringIncludes(JSON.stringify(inference.messages), "api-approved");
 // knowledge: true searches metadata pages; exact document reads are not model-targetable.
 if (data.knowledge && modelCalls === 2) assert(inference.messages.some(message => message.role === "tool" && JSON.parse(message.content).data?.some(item => item.path === "knowledge/claim.md")), "Knowledge search must return the source document");
 const delta = data.emptyTools || data.disableTools ? { role: "assistant", content: "Tool-free reply" } : modelCalls === 1 ? { role: "assistant", tool_calls: [{ index: 0, id: useApiTool ? "api-call" : "inspect-call", type: "function", function: { name: useApiTool ? "api_review" : data.knowledge ? "veryfront__search_knowledge" : "inspect", arguments: JSON.stringify(data.knowledge ? { query: "Claim" } : { query: "approved" }) } }] } : { role: "assistant", content: "Claim inspected" };
 const chunks = [{ id: "response-" + modelCalls, object: "chat.completion.chunk", model: "synthetic", choices: [{ index: 0, delta, finish_reason: null }] }, { id: "response-" + modelCalls, object: "chat.completion.chunk", model: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: (data.emptyTools || data.disableTools) ? "stop" : modelCalls === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }];
 return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\\n\\n").join("") + "data: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } });
};
await withMockFetch(transport, () => __runWithOutboundFetchTransportForTests({ fetch: transport, pinnedFetch: (url, _addresses, init) => transport(url, init), resolveHost: async () => ["93.184.216.34"] }, async () => {
 const service = createInstalledCanonicalAgentService({ ...(publications ? { accountAgentPublications: true } : {}), ...(personTool ? { readBrokerCredential: async () => "broker.synthetic.credential" } : {}), source: { installations: [{ image, configuration: { projectId: sourceId, projectSlug: "private-source", environmentId, environmentName: "production", releaseId: "release-1", configurationId: "config-1", variables: { PRIVATE: "never-forward" } } }], expectedBrokerInstanceId: "broker-test", allocator, connectTransport }, ingress: { publicKeyPem: signed.publicKeyPem, audience: "private-source", projectId: sourceId, expectedSurface: "studio" }, auth, apiUrl: data.trailingApiBaseUrl ? apiUrl + "/" : apiUrl, inferenceApiBaseUrl, apiMcpUrl: apiUrl + "/mcp", modelLimits: { maxCalls: 10, maxConcurrentCalls: 1, maxOutputTokens: 4096, maxSteps: 10 }, toolLimits: { maxCalls: 20, maxConcurrent: 2 }, maxActive: 1, fetch: rest, resolveProvider: () => "openai", createRemoteToolSource: () => { throw new Error("Tool-free execution must not construct MCP sources"); }, onExecutionError: error => console.error("COMPOSITION_ERROR", error) });
 completeApiTool = async () => {
  apiResumes++;
  const request = sealIngressCredentials(new Request("https://broker.test/api/control-plane/runs/run-1/resume", { method: "POST", headers: { authorization: "Bearer control-token", "content-type": "application/json" }, body: JSON.stringify({ type: "tool_result", toolCallId: "api-call", result: "api-approved", isError: false }) }));
  assertEquals((await service.resume.handle(request, { runId: "run-1" })).status, 200);
 };
 try {
  const response = await service.handle(signed.request);
  const text = await response.text();
  assertEquals(response.status, 200, text);
  assertStringIncludes(text, data.emptyTools || data.disableTools ? "Tool-free reply" : "Claim inspected");
  if (data.metrics) {
   await metrics.__flushForTests();
   assertEquals(metricRequests.length, 1);
   assertEquals(metricRequests[0].headers.get("x-token"), "source-read-token");
   const payload = await metricRequests[0].json();
   const point = payload.resourceMetrics[0].scopeMetrics[0].metrics.find(metric => metric.name === "installed_orders_total").sum.dataPoints[0];
   assert(point.attributes.some(attribute => attribute.key === "project_id" && attribute.value.stringValue === sourceId));
  }
  assertEquals(allocations, 1);
  assertEquals(executions, data.emptyTools || data.disableTools || data.knowledge || (data.apiTools && !data.denyApiTool) ? 0 : 1);
  assertEquals(apiResumes, data.apiTools && !data.denyApiTool && !data.emptyTools && !data.disableTools ? 1 : 0);
  assertEquals(knowledgeReads, data.knowledge && !data.emptyTools && !data.disableTools ? 1 : 0);
  assertEquals(modelCalls, data.emptyTools || data.disableTools ? 1 : 2);
  assert(events.length > 0);
  if (data.pauseControl) assertEquals(pauseReads > 0, true);
  // Every tool call the model starts is admitted on a publication broker, and only there.
  const toolStarts = events.filter(event => event.type === "TOOL_CALL_START" || event.type === "ToolCallStart").length;
  assertEquals(admissions.length, publications ? toolStarts : 0);
  if (data.personAction) {
   assertEquals(asPersonSeen, true);
   assertEquals(personActions.length, 1);
   const { tool_call_admission: receipt, ...action } = personActions[0];
   assertEquals(action, { capability: "projects.search", method: "GET", path: "/projects" });
   assertEquals(receipt, admissions.find(admission => admission.tool_call_id === "inspect-call"));
   assertStringIncludes(text, "p-1");
  }
  if (data.projectBroker) { assertEquals(asPersonSeen, false); assertEquals(personActions.length, 0); }
  // A run that may wait on an approval (a person's card, or a checker for a project tool's own
  // approval: every run here has the canonical tool approval channel) reaches one wait
  // (16 min 15 s) past the five-minute budget; the budget still stops it unless a wait is held.
  assertEquals(currentRequest.hardDeadlineAt - currentRequest.requestedAt, 300000 + 975000);
  if (data.branchScope) { assertStringIncludes(wire, JSON.stringify({ branch: branchId }).slice(1,-1)); }
  for (const secret of ["private-stop-token", "api-auth-token", "source-read-token", "inference-token", "never-forward", "broker.synthetic.credential", data.token]) assertEquals(wire.includes(secret), false);
 } finally { await service.close(); await service.settled; await peerCleanup; }
}, { allowedResolvedAddresses: ["93.184.216.34", "93.184.216.35", "93.184.216.36"] }));
console.log("installed-canonical-execution-qualified");
`;

for (
  const scenario of [
    {
      name: "prepared installed sessions export metrics with source authority",
      input: { metrics: true },
    },
    {
      name: "native tools retain the signed consuming preview branch",
      input: { branchScope: true },
    },
    {
      name: "trailing API slashes normalize across source, run and pause control",
      input: { trailingApiBaseUrl: true, pauseControl: true },
    },
    {
      name: "pause control uses the configured API and private transport",
      input: { destinations: true, pauseControl: true },
    },
    {
      name:
        "installed canonical service executes the selected code agent and native tool with one source allocation",
      input: {},
    },
    {
      name: "a publication broker admits the tool call and lets a declared tool act for the person",
      input: { personAction: true },
    },
    {
      name: "a project broker records no tool-call admissions and gives tools no asPerson",
      input: { projectBroker: true, omitEntrypoint: true },
    },
    {
      name: "oversized output overrides execute within the served model limit",
      input: { outputOverride: true },
    },
    { name: "signed API tools execute without source predeclaration", input: { apiTools: true } },
    {
      name: "signed API tools survive an explicit per-call selection",
      input: { apiTools: true, onlyApiTool: true },
    },
    {
      name: "named source denials still remove signed API tools",
      input: { apiTools: true, denyApiTool: true },
    },
    {
      name: "deny-all invocation selection still removes signed API tools",
      input: { apiTools: true, emptyTools: true },
    },
    {
      name: "closed source selection still removes signed API tools",
      input: { apiTools: true, disableTools: true },
    },
    {
      name:
        "installed canonical inference uses its configured destination instead of the boot environment",
      input: { destinations: true },
    },
    {
      name:
        "installed canonical source knowledge uses its configured API instead of the boot environment",
      input: { destinations: true, knowledge: true },
    },
    {
      name: "installed canonical execution preserves signed Studio context across tool steps",
      input: { environmentContext: true },
    },
    {
      name:
        "installed canonical agents retrieve immutable source knowledge without exposing credentials",
      input: { knowledge: true },
    },
    {
      name: "empty invocation tools prevent source knowledge retrieval",
      input: { knowledge: true, emptyTools: true },
    },
    {
      name: "installed canonical execution omits an absent entrypoint from bounded protocol data",
      input: { omitEntrypoint: true },
    },
    {
      name: "installed canonical execution preserves an explicit empty invocation tool allowlist",
      input: { emptyTools: true },
    },
    {
      name: "installed canonical tool-free agents start without constructing remote sources",
      input: { disableTools: true },
    },
    {
      name: "closed source tools do not require an unused explicitly configured MCP facade",
      input: { disableTools: true, explicitMcp: true },
    },
    {
      name: "empty invocation tools do not connect or require an unused configured MCP facade",
      input: { emptyTools: true, explicitMcp: true },
    },
  ]
) {
  Deno.test(scenario.name, async () => {
    const output = await runCanonicalWriterProgram(program, scenario.input);
    assertEquals(output.split("\n").at(-1), "installed-canonical-execution-qualified");
  });
}
