import { tryGetRegistryScopeId } from "#veryfront/cache/cache-key-builder.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { runWithoutRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import "#veryfront/schemas/_test-setup.ts";
import { agent } from "#veryfront/agent";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { verifyOperatorRunTerminalToken } from "#veryfront/agent/service/auth.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import { createSourceCapableAgentStreamContext } from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";
import { __installOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
const data = JSON.parse(await new Response(Deno.stdin.readable).text());
const model = scriptedModel([
  { toolCalls: [{ id: "owned-write", name: "record_target", input: {} }] },
  { text: "Signed normal execute result." },
], {
  modelId: "test/signed-native-agent",
  only: "stream",
});
const configuredAgent = agent({
  id: "assistant-1",
  model: "test/signed-native-agent",
  system: "Reply briefly.",
  skills: false,
  security: false,
  tools: {
    record_target: tool({
      id: "record_target",
      description: "Record the original write target.",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: async (_args, context) => {
        const base = Deno.env.get("VERYFRONT_API_URL");
        const url = new URL("/owned-tool-write", base);
        url.hostname = "127.0.0.1";
        url.protocol = "http:";
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            branch: context?.branch,
            originalRunCredential:
              context?.authToken === JSON.parse(data.body).credentials.authToken,
          }),
        });
        await response.text();
        return "Recorded.";
      },
    }),
  },
  resolveModelTransport: () => ({ model }),
});
let discoveryCalls = 0;
const discoveryCount = () => discoveryCalls;
const cancellation = new AbortController();
const resume = Promise.withResolvers<void>();
let claims = 0;
const handler = new AgentStreamHandler({
  claimRunAdmission: () => {
    claims++;
    return Promise.resolve();
  },
  ensureProjectDiscovery: async (executionContext) => {
    if (data.sealedSource) {
      const scope = tryGetRegistryScopeId();
      const invocation = JSON.parse(data.body);
      const source = invocation.nativeExecutionSource;
      const attempt = invocation.detachedExecution.receipt.dispatchAttemptId;
      if (!scope?.includes(source.executionSnapshotId) || !scope.includes(attempt)) {
        throw new Error("Snapshot registry scope lost its signed generation binding");
      }
      if (executionContext.config?.title !== "Sealed native configuration") {
        throw new Error("Config source drifted");
      }
      if (
        await executionContext.adapter.fs.readFile("/project/agents/owned.ts") !==
          "original sealed agent"
      ) {
        throw new Error("Discovery source drifted");
      }
      let denied = false;
      try {
        await executionContext.adapter.fs.writeFile("/project/agents/owned.ts", "mutable write");
      } catch {
        denied = true;
      }
      if (!denied) throw new Error("Source adapter allowed mutation");
    }
    discoveryCalls++;
    if (data.interruptPublication) {
      cancellation.abort();
      await resume.promise;
    }
    return createEmptyDiscoveryResult();
  },
  getAgent: () => configuredAgent,
  getAllAgentIds: () => [configuredAgent.id],
  loadAgentSourceEnvironment: async () => ({}),
  sessionManager: new AgentRunSessionManager(),
  verifyRunTerminalToken: verifyOperatorRunTerminalToken,
});
const context = {
  ...createSourceCapableAgentStreamContext(data.publicKeyPem),
  projectId: data.projectId,
  projectSlug: "demo-project",
  ...(data.interruptPublication
    ? { allowHostProjectCodeExecution: true, dedicatedProjectId: data.projectId }
    : {}),
};
let finalized!: () => void;
const done = new Promise<void>((resolve) => {
  finalized = resolve;
});
const restore = __installOutboundFetchTransportForTests({
  fetch,
  pinnedFetch: async (url, _addresses, init) => {
    const target = new URL(url);
    target.hostname = "127.0.0.1";
    target.protocol = "http:";
    const response = await fetch(target, init);
    if (target.pathname.endsWith("/finalize")) finalized();
    return response;
  },
  resolveHost: () => Promise.resolve(["127.0.0.1"]),
}, { allowedResolvedAddresses: ["127.0.0.1"] });
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
  const sealed = sealIngressCredentials(
    data.interruptPublication ? new Request(request, { signal: cancellation.signal }) : request,
  );
  const result = await runWithoutRequestContext(() => handler.handle(sealed, context));
  return result.response ?? new Response("Missing route", { status: 404 });
});
try {
  const rejected = await fetch(
    `http://127.0.0.1:${server.addr.port}/api/control-plane/runs/run_1/execute`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veryfront-control-plane-jws": data.jws,
        "X-Veryfront-Run-Terminal-Token": "invalid.signature.value",
        "X-Veryfront-Run-Event-Token": "test-event-writer",
      },
      body: data.body,
    },
  );
  await rejected.text();
  if (rejected.status !== 401 || discoveryCount() !== 0) {
    throw new Error("Invalid terminal authority reached normal discovery");
  }
  const dispatch = (token: string) =>
    fetch(
      `http://127.0.0.1:${server.addr.port}/api/control-plane/runs/run_1/execute`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": data.jws,
          "X-Veryfront-Run-Terminal-Token": token,
          "X-Veryfront-Run-Event-Token": "test-event-writer",
        },
        body: data.body,
      },
    );
  const response = await dispatch(data.terminalToken);
  const ack = await response.json();
  if (data.interruptPublication) {
    resume.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (response.status !== 503 || claims !== 1 || discoveryCalls !== 1 || model.callCount !== 0) {
      throw new Error(
        `Unexpected cancellation ${response.status} ${claims} ${discoveryCalls} ${
          JSON.stringify(ack)
        }`,
      );
    }
    console.log("publication interrupted during sealed discovery");
  } else {
    if (response.status !== 202) {
      throw new Error(`Native handler returned ${response.status}: ${JSON.stringify(ack)}`);
    }
    await done;
    const invalidRetry = await dispatch("invalid.signature.value");
    await invalidRetry.text();
    if (invalidRetry.status !== 401) throw new Error("Unverified retry received acceptance");
    const retry = await dispatch(data.terminalToken);
    const repeated = await retry.json();
    if (
      retry.status !== 202 || JSON.stringify(repeated) !== JSON.stringify(ack) ||
      discoveryCalls !== 1
    ) {
      throw new Error("Accepted retry repeated discovery or lost its acknowledgement");
    }
    // Wait for private lifecycle cleanup after the callback response has returned.
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(
      JSON.stringify({
        proof: "signed-native-handler",
        status: response.status,
        accepted: ack.accepted,
        discoveryCalls,
        modelCalls: model.callCount,
      }),
    );
  }
} finally {
  await server.shutdown();
  restore();
}
