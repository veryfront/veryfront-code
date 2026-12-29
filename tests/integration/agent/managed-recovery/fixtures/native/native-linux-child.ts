// The parent supplies an original API dispatcher request. This child never signs one.
const raw: unknown = JSON.parse(await new Response(Deno.stdin.readable).text());
if (
  typeof raw !== "object" || raw === null || !("publicKeyPem" in raw) ||
  typeof raw.publicKeyPem !== "string" || !("apiOrigin" in raw) || typeof raw.apiOrigin !== "string"
) {
  throw new Error("Native proof bootstrap input is invalid");
}
Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", raw.publicKeyPem);
Deno.env.set("VERYFRONT_API_BASE_URL", raw.apiOrigin);
Deno.env.set("VERYFRONT_API_URL", raw.apiOrigin);
await import("#veryfront/schemas/_test-setup.ts");
const { defineSchema } = await import("#veryfront/schemas/index.ts");
const input = defineSchema((v) =>
  v.object({
    mode: v.enum(["A", "B"]),
    apiOrigin: v.string().url(),
    apiLoopbackOrigin: v.string().url(),
    publicKeyPem: v.string().min(1),
    projectId: v.string().uuid(),
    projectSlug: v.string().min(1),
    requestUrl: v.string().url(),
    body: v.string().min(1),
    headers: v.record(v.string(), v.string()),
  }).strict()
)().parse(raw);
const targetOrigin = new URL(input.apiLoopbackOrigin);
if (
  targetOrigin.protocol !== "http:" ||
  !["127.0.0.1", "localhost", "host.docker.internal"].includes(targetOrigin.hostname)
) {
  throw new Error("Native proof requires the owned loopback API bridge");
}
let finalized!: () => void;
const finalizedPromise = new Promise<void>((resolve) => {
  finalized = resolve;
});
const { installMockFetch, restoreMockFetch } = await import("#veryfront/testing/mock-fetch.ts");
const actualFetch = fetch;
let nativeSourceReads = 0;
// Forward through real HTTP. This harness replaces neither API authorization nor responses.
installMockFetch(async (url, init) => {
  const source = new URL(url instanceof Request ? url.url : url);
  const target = new URL(`${source.pathname}${source.search}`, targetOrigin);
  const response = await actualFetch(
    url instanceof Request ? new Request(target, url) : target,
    init,
  );
  if (source.pathname.endsWith("/runtime/execution-source") && response.ok) nativeSourceReads++;
  if (source.pathname.endsWith("/finalize") && response.ok) finalized();
  return response;
});
// Importing the manager now captures the actual fixed mounts before source discovery.
const { agentRunSessionManager } = await import("#veryfront/internal-agents/session-manager.ts");
const { defaultChannelInvokeDeps } = await import("#veryfront/channels/invoke.ts");
const { AgentStreamHandler } = await import(
  "#veryfront/server/handlers/request/agent-stream.handler.ts"
);
const { createSourceCapableAgentStreamContext } = await import(
  "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts"
);
const { verifyOperatorRunTerminalToken } = await import("#veryfront/agent/service/auth.ts");
const { sealIngressCredentials } = await import("#veryfront/security/http/ingress-credentials.ts");
const { runWithoutRequestContext } = await import(
  "#veryfront/platform/adapters/fs/veryfront/request-context.ts"
);
const handler = new AgentStreamHandler({
  ...defaultChannelInvokeDeps,
  sessionManager: agentRunSessionManager,
  loadAgentSourceEnvironment: () => Promise.resolve({}),
  verifyRunTerminalToken: verifyOperatorRunTerminalToken,
});
const context = {
  ...createSourceCapableAgentStreamContext(input.publicKeyPem),
  projectId: input.projectId,
  projectSlug: input.projectSlug,
};
try {
  const request = new Request(input.requestUrl, {
    method: "POST",
    headers: input.headers,
    body: input.body,
  });
  const result = await runWithoutRequestContext(() =>
    handler.handle(sealIngressCredentials(request), context)
  );
  const response = result.response ?? new Response("Missing runtime response", { status: 500 });
  if (response.status === 202 && nativeSourceReads === 0) {
    throw new Error("Actual native handler did not read the sealed execution source");
  }
  console.log(
    `NATIVE_PROOF ${
      JSON.stringify({
        type: "accepted",
        mode: input.mode,
        status: response.status,
        nativeSourceReads,
        body: await response.text(),
      })
    }`,
  );
  if (response.status !== 202) throw new Error("Actual native handler refused the dispatch");
  await finalizedPromise;
  console.log(`NATIVE_PROOF ${JSON.stringify({ type: "finalized", mode: input.mode })}`);
} finally {
  restoreMockFetch();
}
