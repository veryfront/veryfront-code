import { RecoveryOwnerAcquisitionConflictError } from "#veryfront/internal-agents/recovery-session-owner.ts";
import { registerCachedSourceObserver } from "#veryfront/platform/adapters/fs/cached-source-observation.ts";
import { getServiceRuntimeIdentity } from "#veryfront/agent/service/runtime-identity.ts";
import { createTerminalRunControl } from "#veryfront/agent/runtime/terminal-run-control.ts";
import { bindRuntimeRemoteToolSourcesToCredentialOwner } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { executeConfiguredTool, getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import { SpanStatusCode } from "#veryfront/observability/tracing/api-shim.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { claimCacheSpaces, separateCacheStorage } from "#veryfront/security/cache-storage.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  getVeryfrontCloudAuthToken,
  getVeryfrontCloudProjectSlug,
} from "#veryfront/platform/cloud/resolver.ts";
import { INVALID_ARGUMENT, NETWORK_ERROR, SERVICE_OVERLOADED } from "#veryfront/errors";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
  type LogEntry,
  refreshLoggerConfig,
} from "#veryfront/utils/logger/logger.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import type { Agent, AgentMessage } from "#veryfront/agent";
import type { AgentSystem } from "#veryfront/agent/types.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  getRuntimeRemoteToolSources,
  type RuntimeRemoteToolConfig,
  VERYFRONT_API_MCP_SOURCE_ID,
} from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import {
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { getRuntimeSourceIntegrationPolicy } from "#veryfront/agent/runtime/runtime-tool-config.ts";
import type { ProviderReplayCheckpoint } from "#veryfront/agent/runtime/provider-replay.ts";
import { dynamicTool, type RemoteToolSource } from "#veryfront/tool";
import { markRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  installMockFetch,
  observeFetchRequestInit,
  restoreMockFetch,
  withMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { DEFAULT_MAX_BODY_SIZE_BYTES } from "#veryfront/utils/constants/index.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { getVerifiedCacheApiCredential } from "#veryfront/cache/verified-api-credential-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { AgentRunResumeHandler } from "./agent-run-resume.handler.ts";
import { AgentStreamHandler, type AgentStreamHandlerDeps } from "./agent-stream.handler.ts";
import type { HandlerContext, HandlerResult } from "../types.ts";
import {
  type CapturedApplicationError,
  createAgent,
  createAgentWithConfig,
  createControlPlaneSignature,
  createCtx as createSingleProjectCtx,
  createInjectedToolRuntime,
  encodeDataStreamEvent,
  readRemainingText,
  readUntil,
  stubApplicationErrorReporter,
  withRecordedActiveSpan,
} from "./internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createNoopEnvAdapter,
  createNoopFsAdapter,
  createSourceCapableAgentStreamContext as createCtx,
  TrackingSessionManager,
} from "./agent-stream.handler.test-helpers.ts";
import { __resetServerShuttingDownForTests, markServerShuttingDown } from "../../shutdown-state.ts";
import {
  asyncLocalStorage,
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { EnvironmentVariableCache } from "../../project-env/cache.ts";
import { flattenSystemInstructions } from "#veryfront/agent/runtime/tool-inventory.ts";
import { resolveAgentSystem } from "#veryfront/agent/runtime/effective-agent-system.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import type { FSAdapter } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import type { SourceSnapshotFingerprintOptions } from "#veryfront/platform/adapters/base.ts";
import { __setHostedConfigEvaluatorForTests } from "#veryfront/config/loader.ts";
import { RouteRegistry } from "#veryfront/routing/registry/index.ts";
import { resolveVerifiedControlPlaneBranchBinding } from "#veryfront/proxy/control-plane-signature.ts";
import {
  prepareProjectRequest,
  resolveProjectIdentity,
  resolveProjectRuntimeContext,
} from "#veryfront/server/runtime-handler/project-runtime-context.ts";

const cacheSpaces = claimCacheSpaces();

// Literal public addresses exercise guarded egress deterministically without
// depending on external DNS answers for production or reserved test hosts.
const TEST_PUBLIC_API_ORIGIN = "https://93.184.216.34";
const TEST_PUBLIC_STUDIO_MCP_URL = "https://93.184.216.35/studio-mcp";

function createTestAgentStreamHandler(deps: AgentStreamHandlerDeps): AgentStreamHandler {
  return new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ...deps,
  });
}

async function traceAgentStream(handler: AgentStreamHandler) {
  const body = createAgentStreamRequestBody();
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
  const request = new Request("https://example.com/api/control-plane/runs/run_1/stream", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-veryfront-control-plane-jws": jws,
    },
    body,
  });
  return withRecordedActiveSpan(async () => {
    const { response } = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(response);
    if (response.ok) await response.text();
    return response;
  });
}

function createRuntimeAgentRunInvocationBody() {
  return JSON.stringify({
    run: {
      agentServiceId: "veryfront-platform-agent",
      agentId: "assistant-1",
      conversationId: "10000000-1000-4000-8000-100000000001",
      runId: "run_1",
      messageId: "10000000-1000-4000-8000-100000000002",
      inputAnchorMessageId: "10000000-1000-4000-8000-100000000003",
      requestedByUserId: "10000000-1000-4000-8000-100000000004",
      project: {
        projectId: "10000000-1000-4000-8000-100000000005",
        projectSlug: "incident-responder-cwy27d",
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "10000000-1000-4000-8000-100000000006",
      },
      validatedClaims: {
        subject: "10000000-1000-4000-8000-100000000004",
        projectId: "10000000-1000-4000-8000-100000000005",
        projectSlug: "incident-responder-cwy27d",
        scopes: ["agent:run"],
      },
    },
    agentSource: { type: "branch", branch: "main" },
    messages: [
      { id: "user-message-1", role: "user", parts: [{ type: "text", text: "Hello" }] },
    ],
    tools: [{
      name: "studio_focus_component",
      description: "Focus a component in Studio",
      inputSchema: {
        type: "object",
        properties: {
          componentId: { type: "string" },
        },
      },
    }],
    context: [{ type: "text", text: "Current file: app.tsx" }],
    forwardedProps: { clientId: "veryfront-studio" },
  });
}

describe("server/handlers/request/agent-stream.handler", () => {
  it("rejects shared source identity mismatches before discovery", async () => {
    const sourceId = "20000000-1000-4000-8000-100000000005";
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    for (const mismatch of ["source", "audience", "project"] as const) {
      const body = createAgentStreamRequestBody({
        project: { runtimeTargetBranchName: "trunk" },
        sourceProject: {
          projectId: mismatch === "source" ? "30000000-1000-4000-8000-100000000005" : sourceId,
          projectSlug: "source-project",
          runtimeTargetKind: "main_branch",
        },
        agentSource: { type: "release", releaseId: "release-1" },
        credentials: { authToken: "execution-token" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
        projectId: mismatch === "project" ? "30000000-1000-4000-8000-100000000005" : sourceId,
        audience: mismatch === "audience" ? "other-project" : "source-project",
      });
      const { result, attributes } = await withRecordedActiveSpan(() =>
        handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              "x-veryfront-control-plane-jws": jws,
              "x-veryfront-source-token": "source-read-token",
            },
            body,
          }),
          { ...createCtx(publicKeyPem), projectId: sourceId, projectSlug: "source-project" },
        )
      );
      assertExists(result.response);
      assertEquals(result.response.status, mismatch === "source" ? 403 : 401);
      if (mismatch !== "source") {
        assertEquals(attributes["agent.id"], undefined);
        assertEquals(attributes["run.id"], undefined);
        assertEquals(attributes["project.id"], undefined);
      }
    }
    assertEquals(discoveryCalls, 0);
  });

  it("rejects a source credential in the body before discovery, even beside its header", async () => {
    const sourceId = "20000000-1000-4000-8000-100000000005";
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      project: { runtimeTargetBranchName: "trunk" },
      sourceProject: {
        projectId: sourceId,
        projectSlug: "source-project",
        runtimeTargetKind: "main_branch",
      },
      agentSource: { type: "release", releaseId: "release-1" },
      credentials: { authToken: "execution-token", sourceAuthToken: "body-source-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
      projectId: sourceId,
      audience: "source-project",
    });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "x-veryfront-control-plane-jws": jws,
          "x-veryfront-source-token": "header-source-token",
        },
        body,
      }),
      { ...createCtx(publicKeyPem), projectId: sourceId, projectSlug: "source-project" },
    );
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    const text = await result.response.text();
    assertEquals(text.includes("source-token"), false);
    assertEquals(discoveryCalls, 0);
  });

  for (
    const executionTarget of [
      {
        runtimeTargetKind: "main_branch",
        runtimeTargetBranchName: "consumer-trunk",
      },
      {
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "10000000-1000-4000-8000-100000000006",
        runtimeTargetBranchName: "consumer-feature",
      },
      {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000007",
        runtimeTargetEnvironmentName: "consumer-staging",
      },
    ]
  ) {
    for (
      const [exactEntrypoint, sourceCredentialVia] of [
        [false, "header"],
        [true, "header"],
      ] as const
    ) {
      it(`executes ${exactEntrypoint ? "exact" : "discovered"} shared source with consuming ${executionTarget.runtimeTargetKind} identity and no source secrets (source credential in ${sourceCredentialVia})`, async () => {
        const sourceId = "20000000-1000-4000-8000-100000000005";
        const executionId = "10000000-1000-4000-8000-100000000005";
        let discoverySelection: unknown;
        let discoveredProject: string | undefined;
        let discoveryCloudIdentity: unknown;
        let executionIdentity: unknown;
        let executionToken: unknown;
        let executionEnvironmentToken: unknown;
        let executionSourceToken: unknown;
        let executionSourceSecret: unknown;
        let cloudIdentity: unknown;
        let executionBranch: unknown;
        let executionEnvironment: unknown;
        let loadedSourceSecrets = false;
        const cacheName = `shared-${crypto.randomUUID()}`;
        const handler = createTestAgentStreamHandler({
          loadAgentSourceEnvironment: async () => {
            loadedSourceSecrets = true;
            return { SOURCE_SECRET: "must-not-be-exposed" };
          },
          ensureProjectDiscovery: async (ctx, _assertCurrent, options) => {
            discoverySelection = options;
            discoveredProject = ctx.projectId;
            discoveryCloudIdentity = {
              token: getVeryfrontCloudAuthToken(),
              projectSlug: getVeryfrontCloudProjectSlug(),
            };
            const result = createEmptyDiscoveryResult();
            if (exactEntrypoint) {
              result.agents.set("assistant-1", createAgent("assistant-1"));
              result.errors.push({
                file: "/project/tools/unused.ts",
                error: new Error("Unrelated tool failed"),
              });
              result.agentEntrypointErrors = [];
            }
            return result;
          },
          getAgent: () => {
            if (exactEntrypoint) {
              throw new Error("Exact selection must not read the fallback registry");
            }
            return createAgent("assistant-1");
          },
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async (_messages, context) => {
              if (isDeno) await caches.open(cacheName);
              executionIdentity = getTrustedProjectEnvIdentity();
              executionToken = context?.authToken;
              executionEnvironmentToken = getEnv("VERYFRONT_API_TOKEN");
              executionSourceToken = getCurrentRequestContext()?.token;
              executionSourceSecret = getEnv("SOURCE_SECRET");
              cloudIdentity = {
                token: getVeryfrontCloudAuthToken(),
                projectSlug: getVeryfrontCloudProjectSlug(),
              };
              executionBranch = getRuntimeRequestContext()?.branch;
              executionEnvironment = getRuntimeRequestContext()?.environmentName;
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          }),
        });
        const body = createAgentStreamRequestBody({
          project: executionTarget,
          ...(exactEntrypoint ? { agentEntrypoint: { path: "agents/assistant-1.ts" } } : {}),
          sourceProject: {
            projectId: sourceId,
            projectSlug: "source-project",
            runtimeTargetKind: "environment",
            runtimeTargetEnvironmentId: "20000000-1000-4000-8000-100000000007",
          },
          agentSource: { type: "environment", environmentName: "staging", releaseId: "release-1" },
          credentials: { authToken: "execution-token" },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          requestId: "run_1",
          projectId: sourceId,
          audience: "source-project",
        });
        const req = new Request(
          "https://source-project.staging.example.com/api/control-plane/runs/run_1/stream",
          {
            method: "POST",
            headers: {
              "x-veryfront-control-plane-jws": jws,
              "x-project-id": sourceId,
              "x-project-slug": "source-project",
              "x-release-id": "release-1",
              "x-environment": "production",
              "x-environment-name": "staging",
              "x-environment-id": "20000000-1000-4000-8000-100000000007",
              "x-token": "execution-token",
              ...(sourceCredentialVia === "header"
                ? { "x-veryfront-source-token": "source-read-token" }
                : {}),
            },
            body,
          },
        );
        const url = new URL(req.url);
        const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        try {
          assertEquals(
            await resolveVerifiedControlPlaneBranchBinding(req, url, {
              audience: "source-project",
              expectedProjectId: sourceId,
            }),
            {},
          );
        } finally {
          if (previousKey === undefined) Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
          else Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        const prepared = await prepareProjectRequest({
          req,
          url,
          isProxyMode: true,
          trustProxy: async () => true,
        });
        const base = createCtx(publicKeyPem);
        const projectIdentity = await resolveProjectIdentity({
          req,
          url,
          headers: prepared.headers,
          requestContext: prepared.requestContext,
          config: undefined,
          defaultProjectSlug: undefined,
          defaultProjectId: undefined,
          defaultReleaseId: undefined,
          wsSlugOverride: undefined,
          proxyTrust: { proxyTrusted: true },
        });
        let outerEnvLoads = 0;
        const resolved = await resolveProjectRuntimeContext({
          req,
          url,
          projectDir: base.projectDir,
          adapter: base.adapter,
          config: undefined,
          projectIdentity,
          headers: prepared.headers,
          requestContext: prepared.requestContext,
          isProxyMode: true,
          proxyTrust: { proxyTrusted: true },
          securityConfig: null,
          debug: false,
          routeRegistry: new RouteRegistry(),
          moduleServerUrl: undefined,
          envVarCache: {
            get: async () => {
              outerEnvLoads++;
              throw new Error("B environment access denied for A credential");
            },
          },
        });
        assertExists(resolved.handlerContext);
        assertEquals(resolved.adapter.configOutcome, "deferred");
        assertEquals(resolved.rawEnvVars, {});
        if (isDeno) cacheSpaces.requireProject();
        try {
          const result = await handler.handle(req, resolved.handlerContext);
          assertEquals(outerEnvLoads, 0);
          assertExists(result.response);
          assertEquals(result.response.status, 200);
          await result.response.text();
          const owner = {
            projectId: executionId,
            projectSlug: "test-project",
            environmentId: executionTarget.runtimeTargetEnvironmentId,
            mode: executionTarget.runtimeTargetKind,
            branch: executionTarget.runtimeTargetBranchId,
          };
          const removed = (agentProjectId?: string) =>
            cacheSpaces.run({ ...owner, agentProjectId }, () => caches.delete(cacheName));
          if (isDeno) {
            assertEquals(await removed(), false);
            assertEquals(await removed(sourceId), true);
          }
        } finally {
          cacheSpaces.restoreForTests();
        }
        assertEquals(
          discoverySelection,
          exactEntrypoint ? { agentEntrypoint: { path: "agents/assistant-1.ts" } } : undefined,
        );
        assertEquals(discoveredProject, sourceId);
        assertEquals(discoveryCloudIdentity, {
          token: "execution-token",
          projectSlug: "test-project",
        });
        assertEquals((executionIdentity as { projectId: string }).projectId, executionId);
        assertEquals((executionIdentity as { projectSlug: string }).projectSlug, "test-project");
        assertEquals(executionToken, undefined);
        assertEquals(executionEnvironmentToken, undefined);
        assertEquals(executionSourceToken, "source-read-token");
        assertEquals(cloudIdentity, { token: "execution-token", projectSlug: "test-project" });
        assertEquals(executionBranch, executionTarget.runtimeTargetBranchName ?? null);
        assertEquals(executionEnvironment, executionTarget.runtimeTargetEnvironmentName ?? null);
        assertEquals(executionSourceSecret, undefined);
        assertEquals(loadedSourceSecrets, false);
      });
    }
  }

  it("parses run credentials with framework-captured JSON intrinsics", async () => {
    const inferenceAuthToken = "run-scoped-inference-token";
    const body = createAgentStreamRequestBody({
      credentials: {
        authToken: "request-scoped-user-token",
        inferenceAuthToken,
      },
    });
    const { publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const nativeJsonParse = JSON.parse;
    const nativeReflectApply = Reflect.apply;
    let exposedToSharedRealmJson = false;

    const observedJsonParse: typeof JSON.parse = (text, reviver) => {
      if (text.includes(inferenceAuthToken)) exposedToSharedRealmJson = true;
      return nativeReflectApply(nativeJsonParse, JSON, [text, reviver]);
    };
    JSON.parse = observedJsonParse;

    let result: HandlerResult | undefined;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/different-run/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        createCtx(publicKeyPem),
      );
    } finally {
      JSON.parse = nativeJsonParse;
    }

    assertExists(result);
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(exposedToSharedRealmJson, false);
  });

  it("rejects a preview source whose signed branch ID differs from the trusted target", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "10000000-1000-4000-8000-100000000006",
      },
      agentSource: { type: "branch", branch: "main" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      {
        ...createCtx(publicKeyPem),
        branchId: "20000000-2000-4000-8000-200000000006",
      },
    );

    assertExists(result.response);
    assertEquals(result.response.status, 403);
    assertEquals(result.response.headers.get("content-type"), "application/problem+json");
    assertEquals(discoveryCalls, 0);
  });

  it("rejects an environment execution with an omitted branch source selector before discovery", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      sessionManager: new AgentRunSessionManager(),
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
    });
    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
      },
      agentSource: { type: "branch", branch: "feature/source" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
        body,
      }),
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(discoveryCalls, 0);
  });

  for (
    const selection of [
      "environment-on-main",
      "preview-on-main",
      "root-on-preview",
      "root-on-environment",
    ] as const
  ) {
    it(`executes independent signed source ${selection} through the handler`, async () => {
      const sourceEnvironmentId = "10000000-1000-4000-8000-100000000098";
      const sourceBranchId = "10000000-1000-4000-8000-100000000006";
      let loadedEnvironment: string | undefined;
      let scopedEnvironment: string | undefined;
      const handler = createTestAgentStreamHandler({
        loadAgentSourceEnvironment: (ctx, _source, target) => {
          loadedEnvironment = target.sourceTargetEnvironmentId ?? undefined;
          scopedEnvironment = ctx.environmentId;
          return Promise.resolve({});
        },
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "accepted",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
              metadata: { finishReason: "stop" },
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encodeDataStreamEvent({ type: "message-start", messageId: "accepted-message" }),
                );
                controller.enqueue(
                  encodeDataStreamEvent({ type: "text-start", id: "accepted-text" }),
                );
                controller.enqueue(
                  encodeDataStreamEvent({
                    type: "text-delta",
                    id: "accepted-text",
                    delta: "accepted",
                  }),
                );
                controller.enqueue(
                  encodeDataStreamEvent({ type: "text-end", id: "accepted-text" }),
                );
                controller.close();
              },
            });
          },
        }),
      });
      const project = selection === "root-on-preview"
        ? {
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: sourceBranchId,
          sourceTargetBranchId: null,
        }
        : selection === "root-on-environment"
        ? {
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: sourceEnvironmentId,
          sourceTargetBranchId: null,
        }
        : selection === "preview-on-main"
        ? { runtimeTargetKind: "main_branch", sourceTargetBranchId: sourceBranchId }
        : { runtimeTargetKind: "main_branch", sourceTargetEnvironmentId: sourceEnvironmentId };
      const body = createAgentStreamRequestBody({
        project,
        credentials: { authToken: "source-reader-token" },
        agentSource: selection === "environment-on-main"
          ? { type: "environment", environmentName: "staging", releaseId: "release-selected" }
          : { type: "branch", branch: "main" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
          body,
        }),
        createCtx(publicKeyPem),
      );
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertStringIncludes(await result.response.text(), "event: RunFinished");
      if (selection === "environment-on-main") {
        assertEquals(loadedEnvironment, sourceEnvironmentId);
        assertEquals(scopedEnvironment, sourceEnvironmentId);
      }
    });
  }

  it("accepts a non-main default branch only when it matches trusted proxy metadata", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "main_branch",
        runtimeTargetBranchId: null,
      },
      agentSource: { type: "branch", branch: "trunk" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const ctx = createCtx(publicKeyPem);
    ctx.defaultBranchName = "trunk";

    const accepted = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );
    assertExists(accepted.response);
    assertEquals(accepted.response.status, 404);
    assertEquals(discoveryCalls, 1);

    discoveryCalls = 0;
    ctx.defaultBranchName = "main";
    const rejected = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );
    assertExists(rejected.response);
    assertEquals(rejected.response.status, 403);
    assertEquals(discoveryCalls, 0);
  });

  for (
    const replacement of ["headers", "response", "strings", "constructors", "encoder"] as const
  ) {
    it(`preserves managed SSE identity after project-mutated ${replacement}`, async () => {
      const responseFields = ["status", "statusText", "headers", "body"] as const;
      const responseDescriptors = responseFields.map((field) =>
        [field, Object.getOwnPropertyDescriptor(Response.prototype, field)!] as const
      );
      const headerFields = [
        Symbol.iterator,
        "get",
        "set",
        "has",
        "entries",
        "forEach",
        "append",
      ] as const;
      const headerDescriptors = headerFields.map((field) =>
        [field, Object.getOwnPropertyDescriptor(Headers.prototype, field)!] as const
      );
      const nativeResponse = Response;
      const nativeHeaders = Headers;
      const split = String.prototype.split;
      const encode = globalThis.encodeURIComponent;
      let poisonedCalls = 0;
      const poison = () => {
        poisonedCalls++;
        throw new Error("project intrinsic invoked");
      };
      const identity = getServiceRuntimeIdentity();
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: () => {
          if (replacement === "strings") {
            Object.defineProperty(String.prototype, "split", {
              configurable: true,
              writable: true,
              value: function (this: string, ...args: unknown[]) {
                if (String(this) === "text/event-stream") return poison();
                return Reflect.apply(split, this, args);
              },
            });
            globalThis.encodeURIComponent = (value) =>
              value === identity.name ? poison() : encode(value);
          }
          return createAgent("assistant-1");
        },
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encodeDataStreamEvent({ type: "message-start", messageId: "assistant-1" }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
                controller.enqueue(
                  encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: "hello" }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
                controller.close();
              },
            }),
        }),
        resolveRuntimeOwnerInvokeUrl: async () => {
          if (replacement === "headers") {
            for (const [field, descriptor] of headerDescriptors) {
              Object.defineProperty(Headers.prototype, field, { ...descriptor, value: poison });
            }
          }
          if (replacement === "response") {
            for (const [field, descriptor] of responseDescriptors) {
              Object.defineProperty(Response.prototype, field, { ...descriptor, get: poison });
            }
          }
          if (replacement === "constructors") {
            globalThis.Response = new Proxy(nativeResponse, { construct: poison });
            globalThis.Headers = new Proxy(nativeHeaders, { construct: poison });
          }
          return "http://10.0.0.7:20000/channels/invoke";
        },
      });
      const body = createAgentStreamRequestBody();
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
      let result: Awaited<ReturnType<AgentStreamHandler["handle"]>>;
      try {
        if (replacement === "encoder") globalThis.encodeURIComponent = poison;
        result = await handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
            body,
          }),
          createCtx(publicKeyPem),
        );
      } finally {
        globalThis.Response = nativeResponse;
        globalThis.Headers = nativeHeaders;
        String.prototype.split = split;
        globalThis.encodeURIComponent = encode;
        for (const [field, descriptor] of headerDescriptors) {
          Object.defineProperty(Headers.prototype, field, descriptor);
        }
        for (const [field, descriptor] of responseDescriptors) {
          Object.defineProperty(Response.prototype, field, descriptor);
        }
      }
      assertExists(result.response);
      assertEquals(poisonedCalls, 0);
      assertEquals(result.response.status, 200);
      assertEquals(result.response.headers.get("content-type"), "text/event-stream");
      assertEquals(result.response.headers.get("x-veryfront-runtime-id"), identity.id);
      assertEquals(result.response.headers.get("x-veryfront-runtime-name"), encode(identity.name));
      assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), "service");
      assertEquals(
        result.response.headers.get("x-veryfront-runtime-owner-invoke-url"),
        "http://10.0.0.7:20000/channels/invoke",
      );
      const text = await result.response.text();
      assertStringIncludes(text, "event: RunStarted");
      assertStringIncludes(text, "event: RunFinished");
    });
  }

  it("preserves the managed error response without attribution after project response getter replacement", async () => {
    const fields = ["status", "statusText", "headers", "body"] as const;
    const descriptors = fields.map((field) =>
      [field, Object.getOwnPropertyDescriptor(Response.prototype, field)!] as const
    );
    let poisonedCalls = 0;
    const poison = () => {
      poisonedCalls++;
      throw new Error("project response getter invoked");
    };
    const failure = SERVICE_OVERLOADED.create({ detail: "Project setup failed" });
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => {
        for (const [field, descriptor] of descriptors) {
          Object.defineProperty(Response.prototype, field, { ...descriptor, get: poison });
        }
        throw failure;
      },
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    let result: Awaited<ReturnType<AgentStreamHandler["handle"]>>;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
          body,
        }),
        createCtx(publicKeyPem),
      );
    } finally {
      for (const [field, descriptor] of descriptors) {
        Object.defineProperty(Response.prototype, field, descriptor);
      }
    }
    assertExists(result.response);
    assertEquals(poisonedCalls, 0);
    assertEquals(result.response.status, 503);
    assertEquals(result.response.headers.get("x-veryfront-runtime-id"), null);
    assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), null);
    assertEquals((await result.response.json()).status, 503);
  });

  it("stops a started run when setup fails before its response is returned", async () => {
    const sessionManager = new TrackingSessionManager();
    let ownerCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      resolveRuntimeOwnerInvokeUrl: () => {
        ownerCalls += 1;
        assertEquals(sessionManager.getRunStatus("run_1") === null, false);
        return Promise.reject(new Error("Owner lookup failed"));
      },
      createRuntime: () => ({
        stream: () => Promise.resolve(new ReadableStream<Uint8Array>()),
      }),
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
        body,
      }),
      createCtx(publicKeyPem),
    );
    assertEquals(result.response?.status, 500);
    assertEquals(ownerCalls, 1);
    assertEquals(sessionManager.stats.cancelCalls >= 1, true);
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("streams AG-UI events for a valid signed request", async () => {
    let discoveryCalls = 0;
    let streamContext: Record<string, unknown> | undefined;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      resolveRuntimeOwnerInvokeUrl: async () => "http://10.0.0.7:20000/channels/invoke",
      createRuntime: () => ({
        stream: async (_messages, context, callbacks) => {
          streamContext = context;
          callbacks?.onFinish?.({
            text: "hello from runtime",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 21,
              completionTokens: 13,
              totalTokens: 34,
            },
            metadata: {
              finishReason: "stop",
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "step-start" }));
              controller.enqueue(
                encodeDataStreamEvent({ type: "reasoning-start", id: "reasoning-1" }),
              );
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "reasoning-delta",
                  id: "reasoning-1",
                  delta: "thinking through the answer",
                }),
              );
              controller.enqueue(
                encodeDataStreamEvent({ type: "reasoning-end", id: "reasoning-1" }),
              );
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "data-message-metadata",
                  data: { status: "running" },
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "text-delta",
                  id: "text-1",
                  delta: "hello from runtime",
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
              controller.enqueue(encodeDataStreamEvent({ type: "step-end" }));
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(discoveryCalls, 1);
    assertEquals(streamContext?.authToken, undefined);
    assertEquals(result.response.headers.get("content-type"), "text/event-stream");
    const runtimeIdentity = getServiceRuntimeIdentity();
    assertEquals(result.response.headers.get("x-veryfront-runtime-id"), runtimeIdentity.id);
    assertEquals(
      result.response.headers.get("x-veryfront-runtime-name"),
      encodeURIComponent(runtimeIdentity.name),
    );
    assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), "service");
    assertEquals(
      result.response.headers.get("x-veryfront-runtime-owner-invoke-url"),
      "http://10.0.0.7:20000/channels/invoke",
    );

    const text = await result.response.text();
    assertStringIncludes(text, "event: RunStarted");
    assertStringIncludes(text, "event: TextMessageContent");
    assertStringIncludes(text, "event: RunFinished");
    assertStringIncludes(text, '"inputTokens":21');
    assertStringIncludes(text, "event: StepStarted");
    assertStringIncludes(text, "event: StepFinished");
    assertStringIncludes(text, "event: Custom");
    assertStringIncludes(text, '"name":"message-metadata"');
    assertEquals(text.includes("event: ActivitySnapshot"), false);
    assertEquals(text.includes("event: ActivityDelta"), false);
    assertStringIncludes(text, "event: ReasoningMessageStart");
    assertStringIncludes(text, "event: ReasoningMessageContent");
    assertStringIncludes(text, "event: ReasoningMessageEnd");
  });

  it("streams AG-UI events for the signed runtime agent invocation envelope", async () => {
    let discoveryCalls = 0;
    let streamContext: Record<string, unknown> | undefined;
    let runtimeSystem: unknown;
    let runtimeMessages: AgentMessage[] | undefined;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent) => ({
        stream: async (messages, context, callbacks) => {
          runtimeSystem = runtimeAgent.config.system;
          runtimeMessages = messages;
          streamContext = context;
          callbacks?.onFinish?.({
            text: "hello from runtime",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 3,
              completionTokens: 4,
              totalTokens: 7,
            },
            metadata: {
              finishReason: "stop",
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "text-delta",
                  id: "text-1",
                  delta: "hello from runtime",
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
              controller.close();
            },
          });
        },
      }),
    });

    const invocation = JSON.parse(createRuntimeAgentRunInvocationBody());
    invocation.context = [{
      type: "json",
      title: "studio_context",
      data: { branchId: null },
    }];
    invocation.messages[0].parts.push({
      type: "file",
      uploadId: "20000000-2000-4000-8000-200000000001",
      uploadPath: "_chat/user/screenshot.png",
      mediaType: "image/png",
      url: "https://uploads.example.com/screenshot.png",
      filename: "screenshot.png",
    });
    const body = JSON.stringify(invocation);
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(discoveryCalls, 1);
    assertEquals(streamContext?.runId, "run_1");
    assertEquals(streamContext?.threadId, "10000000-1000-4000-8000-100000000001");
    const resolvedRuntimeSystem = await resolveAgentSystem(
      runtimeSystem as Agent["config"]["system"],
      undefined,
    );
    assertEquals(Array.isArray(resolvedRuntimeSystem), true);
    assertStringIncludes(
      flattenSystemInstructions(resolvedRuntimeSystem as ChatSystemMessage[]),
      "You are helpful.",
    );
    assertEquals(
      runtimeMessages?.[0]?.parts as unknown,
      [
        { type: "text", text: "Hello" },
        {
          type: "file",
          mediaType: "image/png",
          url: "https://uploads.example.com/screenshot.png",
          filename: "screenshot.png",
          uploadId: "20000000-2000-4000-8000-200000000001",
          uploadPath: "_chat/user/screenshot.png",
        },
        {
          type: "text",
          text: "Attached files from earlier conversation context:\n\n" +
            "<uploaded_files>\n" +
            '<file name="screenshot.png" upload_id="20000000-2000-4000-8000-200000000001" ' +
            'path="_chat/user/screenshot.png" url="https://uploads.example.com/screenshot.png" ' +
            'type="image/png" />\n' +
            "</uploaded_files>",
        },
      ],
    );
    const prompt = flattenSystemInstructions(resolvedRuntimeSystem as ChatSystemMessage[]);
    assertStringIncludes(
      prompt,
      'branch: "10000000-1000-4000-8000-100000000006"',
    );
    assertEquals(prompt.includes("branch: main"), false);

    const text = await result.response.text();
    assertStringIncludes(text, "event: RunStarted");
    assertStringIncludes(text, "event: TextMessageContent");
    assertStringIncludes(text, "event: RunFinished");
  });

  it("binds the exact-run credential to acknowledged checkpoint persistence", async () => {
    const messageId = "10000000-1000-4000-8000-100000000002";
    const checkpoint: ProviderReplayCheckpoint = {
      version: 1,
      messageId,
      provider: "anthropic",
      providerBlocks: [{
        type: "provider-block",
        provider: "anthropic",
        block: { type: "thinking", thinking: "", signature: "<REDACTED>" },
      }],
      providerBlockPositions: [0],
      providerMessageBlockCounts: [1],
      totalPartCount: 1,
    };
    let factoryInput:
      | {
        runId: string;
        runEventAppendToken: string | null | undefined;
      }
      | undefined;
    const operations: string[] = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      providerReplayCheckpointEmissionEnabled: true,
      createRunScopedProviderReplayCheckpointPersister: (input) => {
        factoryInput = input;
        return async (value) => {
          operations.push("append:start");
          await Promise.resolve();
          assertEquals(value, checkpoint);
          operations.push("append:acknowledged");
        };
      },
      createRuntime: (runtimeAgent) => ({
        stream: async (_messages, _context, callbacks) => {
          const config = runtimeAgent.config as Agent["config"] & {
            __vfPersistProviderReplayCheckpoint?: (
              value: ProviderReplayCheckpoint,
            ) => void | Promise<void>;
            __vfProviderReplayCheckpointTurnComplete?: () => void | Promise<void>;
          };
          operations.push("runtime:before-persist");
          await config.__vfPersistProviderReplayCheckpoint?.(checkpoint);
          operations.push("runtime:after-persist");
          await config.__vfProviderReplayCheckpointTurnComplete?.();
          callbacks?.onFinish?.({
            text: "",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: undefined,
            metadata: { finishReason: "stop" },
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encodeDataStreamEvent({ type: "step-start" }));
              controller.enqueue(encodeDataStreamEvent({ type: "step-end" }));
              controller.close();
            },
          });
        },
      }),
    });
    const body = createAgentStreamRequestBody({
      serverResolvedProviderReplayCheckpoints: [checkpoint],
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
          "x-veryfront-run-event-token": "<TOKEN>",
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    await result.response.text();
    assertEquals(factoryInput?.runId, "run_1");
    assertEquals(factoryInput?.runEventAppendToken, "<TOKEN>");
    assertEquals(operations, [
      "runtime:before-persist",
      "append:start",
      "append:acknowledged",
      "runtime:after-persist",
    ]);
  });

  // The API's append route only accepts the canonical run UUID; the public
  // `run_<hex>` id fails route validation with a 400 and kills the run.
  it("persists checkpoints under the canonical run UUID, not the public run id", async () => {
    const runId = "run_ca33a0ba1ff3c98ebea2006d5c8ef896";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const projectId = "10000000-1000-4000-8000-100000000005";
    const terminalToken = `header.${
      btoa(JSON.stringify({
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        runId,
        canonicalRunId,
        dispatchNonce: "dispatch-1",
      })).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
    }.signature`;
    let factoryRunId: string | undefined;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      providerReplayCheckpointEmissionEnabled: true,
      verifyRunTerminalToken: () => Promise.resolve(true),
      createRunScopedProviderReplayCheckpointPersister: (input) => {
        factoryRunId = input.runId;
        return () => Promise.resolve();
      },
      createRuntime: () => ({
        stream: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
          ),
      }),
    });
    const body = createAgentStreamRequestBody({ runId });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: runId,
      projectId,
    });

    const result = await handler.handle(
      sealIngressCredentials(
        new Request(`https://example.com/api/control-plane/runs/${runId}/stream`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
            [INGRESS_RUN_EVENT_TOKEN_HEADER]: "<TOKEN>",
            [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: terminalToken,
          },
          body,
        }),
      ),
      { ...createCtx(publicKeyPem), projectId },
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200, await result.response.clone().text());
    await result.response.text();
    assertEquals(factoryRunId, canonicalRunId);
  });

  it("accepts the public control-plane stream route", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          callbacks?.onFinish?.({
            text: "hello from runtime",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: undefined,
            metadata: { finishReason: "stop" },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "text-delta",
                  id: "text-1",
                  delta: "hello from runtime",
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
              controller.close();
            },
          });
        },
      }),
    });

    const { result: response, spans } = await traceAgentStream(handler);
    assertEquals(response.status, 200);
    const runs = spans.filter((span) => span.name === "agent.run");
    assertEquals(runs.length, 1);
    assertEquals(runs[0]?.attributes["agent.run.final_status"], "completed");
    assertEquals(spans.some((span) => span.status === SpanStatusCode.ERROR), false);
  });

  it("records the stream's serving identity on the run session", async () => {
    const started: Parameters<AgentRunSessionManager["startRun"]>[0][] = [];
    class RecordingSessionManager extends AgentRunSessionManager {
      override startRun(input: Parameters<AgentRunSessionManager["startRun"]>[0]) {
        started.push(input);
        return super.startRun(input);
      }
    }
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new RecordingSessionManager(),
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
      }),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = { ...createCtx(publicKeyPem), environmentName: "preview" };

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );

    assertEquals(result.response?.status, 200);
    await result.response?.body?.cancel();
    assertEquals(started[0]?.servingIdentity, {
      projectId: ctx.projectId!,
      spanAttributes: {
        "veryfront.environment_name": "preview",
        "branch.id": ctx.branchId!,
        "branch.name": "main",
      },
    });
  });

  it("selects a requested agent and its local tools from a multi-agent runtime", async () => {
    const agents = new Map([
      ["assistant-1", createAgent("assistant-1")],
      [
        "assistant-2",
        createAgentWithConfig("assistant-2", {
          tools: { local_lookup: true },
        }),
      ],
    ]);
    let localToolsAgentId: string | undefined;
    let runtimeAgentId: string | undefined;
    let runtimeToolNames: string[] | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => agents.get(id),
      getAllAgentIds: () => [...agents.keys()],
      getLocalTools: (agentId) => {
        localToolsAgentId = agentId;
        return { local_lookup: true };
      },
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent, mergedTools) => {
        runtimeAgentId = runtimeAgent.id;
        runtimeToolNames = mergedTools && mergedTools !== true
          ? Object.keys(mergedTools).sort()
          : [];

        return {
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "selected assistant-2",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: undefined,
              metadata: { finishReason: "stop" },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
                controller.enqueue(
                  encodeDataStreamEvent({
                    type: "text-delta",
                    id: "text-1",
                    delta: "selected assistant-2",
                  }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({ agentId: "assistant-2" });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    await result.response.text();
    assertEquals(localToolsAgentId, "assistant-2");
    assertEquals(runtimeAgentId, "assistant-2");
    assertEquals(runtimeToolNames, ["local_lookup", "studio_focus_component"]);
  });

  it("rejects the removed internal AG-UI request shape on the public stream route", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls++;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = JSON.stringify({
      agentId: "assistant-1",
      threadId: "10000000-1000-4000-8000-100000000001",
      runId: "run_1",
      agentSource: { type: "branch", branch: "main" },
      parentRunId: "run_parent",
      state: { phase: "draft" },
      messages: [
        {
          id: "sys_1",
          role: "system",
          content: "You are helpful",
        },
        {
          id: "user_1",
          role: "user",
          content: "hello",
        },
      ],
      context: [{
        description: "Current file",
        value: "src/main.ts",
      }],
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(discoveryCalls, 0);
  });

  it("refuses a requester-free invocation on the legacy stream before discovery", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => {
        throw new Error("Unexpected discovery");
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const invocation = JSON.parse(createRuntimeAgentRunInvocationBody());
    invocation.run.requestedByUserId = null;
    delete invocation.run.validatedClaims;
    invocation.run.eventCursor = {
      canonicalRunId: "30000000-3000-4000-8000-300000000001",
      latestEventId: 0,
      latestExternalEventSequence: 0,
    };
    invocation.allowDelegation = false;
    const body = JSON.stringify(invocation);
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    assertEquals(result.response.status, 403);
  });

  it("accepts canonical runtime invocations with durable task identity", async () => {
    let streamContext: Record<string, unknown> | undefined;
    let streamMessages: Array<Record<string, unknown>> | undefined;
    let injectedToolSchema: unknown;

    const inputSchema = {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    };

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "incident-responder" ? createAgent("incident-responder") : undefined,
      getAllAgentIds: () => ["incident-responder"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (_agent, mergedTools) => {
        const tools = mergedTools as Record<string, { inputSchemaJson?: unknown }> | undefined;
        injectedToolSchema = tools?.studio_search_files?.inputSchemaJson;

        return {
          stream: async (messages, context, callbacks) => {
            streamMessages = messages as Array<Record<string, unknown>>;
            streamContext = context;
            callbacks?.onFinish?.({
              text: "hello from runtime",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 2,
                completionTokens: 3,
                totalTokens: 5,
              },
              metadata: {
                finishReason: "stop",
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
                controller.enqueue(
                  encodeDataStreamEvent({
                    type: "text-delta",
                    id: "text-1",
                    delta: "hello from runtime",
                  }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = JSON.stringify({
      run: {
        agentServiceId: "veryfront-platform-agent",
        agentId: "incident-responder",
        conversationId: "10000000-1000-4000-8000-100000000001",
        runId: "run_1",
        messageId: "20000000-2000-4000-8000-200000000001",
        inputAnchorMessageId: "20000000-2000-4000-8000-200000000001",
        requestedByUserId: "30000000-3000-4000-8000-300000000001",
        project: {
          projectId: "40000000-4000-4000-8000-400000000001",
          projectSlug: "incident-responder-cwy27d",
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: "50000000-5000-4000-8000-500000000001",
        },
      },
      taskId: "issue-27-veryfront-studio-agent-implementation",
      agentSource: { type: "branch", branch: "main" },
      messages: [
        {
          id: "msg_1",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
      tools: [
        {
          name: "studio_search_files",
          description: "Search files",
          inputSchema,
        },
      ],
      context: [{ type: "text", text: "Current file: app.tsx" }],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["studio_search_files"],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.branchId = "50000000-5000-4000-8000-500000000001";

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(streamContext, {
      threadId: "10000000-1000-4000-8000-100000000001",
      runId: "run_1",
      projectId: "proj-1",
      branch: "50000000-5000-4000-8000-500000000001",
      context: [{ type: "text", text: "Current file: app.tsx" }],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["studio_search_files"],
        },
      },
    });
    assertEquals(streamMessages?.[0]?.role, "user");
    assertEquals(injectedToolSchema, inputSchema);
  });

  it("admits legacy knowledge selectors with canonical MCP tools and no injected tools", async () => {
    let capturedSystem: unknown;
    let capturedSkills: unknown;
    let capturedTools: unknown;
    let capturedAllowedRemoteTools: string[] | undefined;
    let platformMcpFetchCalls = 0;
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");

    Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
    Deno.env.delete("VERYFRONT_API_BASE_URL");
    installMockFetch(
      ((url, init) => {
        if (String(url) === `${TEST_PUBLIC_API_ORIGIN}/mcp`) {
          platformMcpFetchCalls += 1;
          assertEquals(
            new Headers(observeFetchRequestInit(init).headers).get("authorization"),
            "Bearer request-scoped-user-token",
          );
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "veryfront-platform-mcp:tools:list",
                result: {
                  tools: [
                    {
                      name: "veryfront__search_knowledge",
                      description: "Search project knowledge",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "veryfront__get_file",
                      description: "Read a project file",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (String(url) === `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/environments`) {
          return Promise.resolve(
            new Response(JSON.stringify({ data: [] }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }

        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }) as typeof fetch,
    );

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => {
          const runtimeConfig = runtimeAgent.config as
            & typeof runtimeAgent.config
            & RuntimeRemoteToolConfig;
          capturedSystem = runtimeConfig.system;
          capturedSkills = runtimeConfig.skills;
          capturedTools = runtimeConfig.tools;
          capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;

          return {
            stream: async (_messages, _context, callbacks) => {
              callbacks?.onFinish?.({
                text: "ok",
                messages: [],
                toolCalls: [],
                status: "completed",
                usage: {
                  promptTokens: 1,
                  completionTokens: 1,
                  totalTokens: 2,
                },
              });

              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          };
        },
      });

      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        tools: [],
        agentConfig: {
          id: "assistant-1",
          name: "Project Assistant",
          description: "Uses project-scoped tools with skills disabled.",
          instructions: "Use project-scoped instructions.",
          skills: [],
          tools: ["search_knowledge", "get_file"],
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const ctx = createCtx(publicKeyPem);
      ctx.proxyToken = "run-scoped-token";
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const resolvedSystem = typeof capturedSystem === "function"
        ? await (capturedSystem as () => Promise<AgentSystem>)()
        : capturedSystem as AgentSystem;
      assertStringIncludes(
        typeof resolvedSystem === "string"
          ? resolvedSystem
          : flattenSystemInstructions(resolvedSystem),
        "Use project-scoped instructions.",
      );
      assertEquals(capturedSkills, []);
      assertEquals((capturedTools as Record<string, unknown>).veryfront__search_knowledge, true);
      assertEquals((capturedTools as Record<string, unknown>).veryfront__get_file, true);
      assertEquals(capturedAllowedRemoteTools, [
        "veryfront__get_file",
        "veryfront__search_knowledge",
      ]);
      assertEquals(platformMcpFetchCalls, 1);
    } finally {
      restoreMockFetch();
      if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
      else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }
  });

  for (
    const { name, terminalToken, authToken, expected } of [
      {
        name: "run-bound credential",
        terminalToken: "terminal-secret",
        authToken: "run-invocation-token",
        expected: "terminal-secret",
      },
      { name: "no token", terminalToken: null, authToken: "run-invocation-token", expected: null },
      {
        name: "host proxy identity",
        terminalToken: "terminal-secret",
        authToken: null,
        expected: null,
      },
    ]
  ) {
    it(`sends finalize terminal authority only for this run: ${name}`, async () => {
      const authorization = `Bearer ${authToken ?? "host-proxy-token"}`;
      const finalizeCalls: Array<
        { runId: unknown; authorization: string | null; terminal: string | null }
      > = [];
      let platformSources: RemoteToolSource[] = [];
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.delete("VERYFRONT_API_BASE_URL");
      installMockFetch(
        ((url, init) => {
          if (String(url) !== `${TEST_PUBLIC_API_ORIGIN}/mcp`) {
            return Promise.resolve(Response.json({ data: [] }));
          }
          const requestInit = observeFetchRequestInit(init);
          const headers = new Headers(requestInit.headers);
          const request = JSON.parse(String(requestInit.body));
          if (request.method === "tools/call") {
            finalizeCalls.push({
              runId: request.params?.arguments?.runId,
              authorization: headers.get("authorization"),
              terminal: headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER),
            });
            return Promise.resolve(
              Response.json({ jsonrpc: "2.0", id: request.id, result: { content: [] } }),
            );
          }
          assertEquals(headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
          return Promise.resolve(Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              tools: [{
                name: "finalize",
                description: "Finalize the current run",
                inputSchema: { type: "object", properties: {} },
              }],
            },
          }));
        }) as typeof fetch,
      );

      try {
        const handler = createTestAgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent) => {
            platformSources = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfRemoteToolSources ?? [];
            return {
              stream: () =>
                Promise.resolve(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.close();
                    },
                  }),
                ),
            };
          },
        });
        const body = createAgentStreamRequestBody({
          ...(authToken ? { credentials: { authToken } } : {}),
          agentConfig: {
            id: "assistant-1",
            name: "Project Assistant",
            description: "Ends its own run.",
            instructions: "Fail the run.",
            skills: [],
            tools: ["veryfront__finalize"],
          },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          requestId: "run_1",
        });
        const request = sealIngressCredentials(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
              ...(terminalToken ? { [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: terminalToken } : {}),
            },
            body,
          }),
        );
        assertEquals(request.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
        const ctx = createCtx(publicKeyPem);
        ctx.proxyToken = "host-proxy-token";
        const result = await handler.handle(request, ctx);
        assertExists(result.response);
        assertEquals(result.response.status, 200);
        const source = platformSources.find((entry) => entry.id === VERYFRONT_API_MCP_SOURCE_ID);
        assertExists(source);
        await source.listTools({ runId: "run_1" });
        for (const runId of ["run_1", "run_other"]) {
          await source.executeTool(
            "veryfront__finalize",
            { runId, status: "failed" },
            createTerminalRunControl({ runId }).context,
          );
        }
        const root = createTerminalRunControl({ runId: "run_1" }).context;
        const child = createTerminalRunControl({ runId: "run_child" }).context;
        const inherited = bindRuntimeRemoteToolSourcesToCredentialOwner([source], root)![0]!;
        await inherited.executeTool(
          "veryfront__finalize",
          { runId: "run_1", status: "failed" },
          child,
        );
        assertEquals(finalizeCalls, [
          { runId: "run_1", authorization, terminal: expected },
          { runId: "run_other", authorization, terminal: null },
          { runId: "run_1", authorization, terminal: null },
        ]);
      } finally {
        restoreMockFetch();
        if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
        else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      }
    });
    it(`retains signed ingress authority for canonical MCP mutations: ${name}`, async () => {
      const authorization = `Bearer ${authToken ?? "host-proxy-token"}`;
      const finalizeCalls: Array<
        { name: unknown; authorization: string | null; writer: string | null }
      > = [];
      let platformSources: RemoteToolSource[] = [];
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.delete("VERYFRONT_API_BASE_URL");
      installMockFetch(
        ((url, init) => {
          if (String(url) !== `${TEST_PUBLIC_API_ORIGIN}/mcp`) {
            return Promise.resolve(Response.json({ data: [] }));
          }
          const requestInit = observeFetchRequestInit(init);
          const headers = new Headers(requestInit.headers);
          const request = JSON.parse(String(requestInit.body));
          if (request.method === "tools/call") {
            finalizeCalls.push({
              name: request.params?.name,
              authorization: headers.get("authorization"),
              writer: headers.get(INGRESS_RUN_EVENT_TOKEN_HEADER),
            });
            return Promise.resolve(
              Response.json({ jsonrpc: "2.0", id: request.id, result: { content: [] } }),
            );
          }
          assertEquals(headers.get(INGRESS_RUN_EVENT_TOKEN_HEADER), null);
          return Promise.resolve(Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              tools: [{
                name: "veryfront__update_file",
                description: "Finalize the current run",
                inputSchema: { type: "object", properties: {} },
              }, {
                name: "veryfront__get_file",
                description: "Read file",
                inputSchema: { type: "object", properties: {} },
              }],
            },
          }));
        }) as typeof fetch,
      );

      try {
        const handler = createTestAgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent) => {
            platformSources = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfRemoteToolSources ?? [];
            return {
              stream: () =>
                Promise.resolve(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.close();
                    },
                  }),
                ),
            };
          },
        });
        const body = createAgentStreamRequestBody({
          ...(authToken ? { credentials: { authToken } } : {}),
          agentConfig: {
            id: "assistant-1",
            name: "Project Assistant",
            description: "Ends its own run.",
            instructions: "Fail the run.",
            skills: [],
            tools: ["veryfront__update_file", "veryfront__get_file"],
          },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          requestId: "run_1",
        });
        const request = sealIngressCredentials(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
              [INGRESS_RUN_EVENT_TOKEN_HEADER]: "retained-event-authority",
            },
            body,
          }),
        );
        assertEquals(request.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
        const ctx = createCtx(publicKeyPem);
        ctx.proxyToken = "host-proxy-token";
        const result = await handler.handle(request, ctx);
        assertExists(result.response);
        assertEquals(result.response.status, 200);
        const source = platformSources.find((entry) => entry.id === VERYFRONT_API_MCP_SOURCE_ID);
        assertExists(source);
        await source.listTools({ runId: "run_1" });
        await source.executeTool("veryfront__update_file", { path: "knowledge/current.md" }, {
          runId: "run_1",
        });
        await source.executeTool("veryfront__get_file", { path: "knowledge/current.md" }, {
          runId: "run_1",
        });
        // Without a terminal token, the dispatched run's own project calls still
        // carry its writer authority; other, child and delegated runs never do.
        const root = createTerminalRunControl({ runId: "run_1" }).context;
        const child = createTerminalRunControl({ runId: "run_child" }).context;
        const inherited = bindRuntimeRemoteToolSourcesToCredentialOwner([source], root)![0]!;
        const unowned = bindRuntimeRemoteToolSourcesToCredentialOwner([source], {
          runId: "run_1",
        })![0]!;
        for (
          const [tools, context] of [
            [source, root],
            [source, createTerminalRunControl({ runId: "run_other" }).context],
            [source, child],
            [inherited, child],
            [unowned, root],
          ] as const
        ) {
          await tools.executeTool("veryfront__get_file", { path: "knowledge/current.md" }, context);
        }
        const unbound = { name: "veryfront__get_file", authorization, writer: null };
        assertEquals(finalizeCalls, [
          {
            name: "veryfront__update_file",
            authorization,
            writer: authToken ? "retained-event-authority" : null,
          },
          unbound,
          { ...unbound, writer: authToken ? "retained-event-authority" : null },
          unbound,
          unbound,
          unbound,
          unbound,
        ]);
      } finally {
        restoreMockFetch();
        if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
        else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      }
    });
  }

  it("rejects a malformed run terminal token before running the agent", async () => {
    let runtimeCreated = false;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        runtimeCreated = true;
        throw new Error("must not run");
      },
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "run-invocation-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const result = await handler.handle(
      sealIngressCredentials(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
            [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: "terminal secret",
          },
          body,
        }),
      ),
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(runtimeCreated, false);
  });

  it("does not trust forwarded integration metadata as a remote tool allowlist", async () => {
    let capturedAllowedTools: string[] | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => {
        capturedAllowedTools = (agent.config as typeof agent.config & RuntimeRemoteToolConfig)
          .__vfAllowedRemoteTools;

        return {
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 1,
                completionTokens: 1,
                totalTokens: 2,
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", "gmail__get_email"],
          serverResolvedIntegrationTools: ["gmail__list_emails"],
          integrationToolDefinitions: [{
            name: "gmail__get_email",
            description: "Get an email",
            inputSchema: { type: "object" },
          }],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(
      capturedAllowedTools,
      [],
      "rejecting every forwarded grant must preserve an explicit deny-all filter",
    );
  });

  it("preserves forwarded integration definitions selected by the source agent", async () => {
    let capturedAllowedTools: string[] | undefined;
    let capturedForwardedProps: Record<string, unknown> | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            tools: { gmail__list_emails: true },
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => {
        capturedAllowedTools = (agent.config as typeof agent.config & RuntimeRemoteToolConfig)
          .__vfAllowedRemoteTools;

        return {
          stream: async (_messages, context, callbacks) => {
            capturedForwardedProps = context?.forwardedProps as
              | Record<string, unknown>
              | undefined;
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: undefined,
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", "gmail__get_email"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List email",
              inputSchema: { type: "object" },
            },
            {
              name: "gmail__get_email",
              description: "Get an email",
              inputSchema: { type: "object" },
            },
          ],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 200);
    assertEquals(capturedAllowedTools, ["gmail__list_emails"]);
    assertEquals(capturedForwardedProps, {
      runtimeOverrides: {
        allowedTools: ["gmail__list_emails"],
        integrationToolDefinitions: [
          {
            name: "gmail__list_emails",
            description: "List email",
            inputSchema: { type: "object" },
          },
          {
            name: "gmail__get_email",
            description: "Get an email",
            inputSchema: { type: "object" },
          },
        ],
      },
    });
  });

  it("does not authorize forwarded names from explicitly disabled tool entries", async () => {
    let capturedForwardedProps: Record<string, unknown> | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            tools: { gmail__list_emails: true, gmail__delete_email: false },
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, context, callbacks) => {
          capturedForwardedProps = context?.forwardedProps as
            | Record<string, unknown>
            | undefined;
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: undefined,
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", "gmail__delete_email"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List email",
              inputSchema: { type: "object" },
            },
            {
              name: "gmail__delete_email",
              description: "Delete an email",
              inputSchema: { type: "object" },
            },
          ],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 200);
    const runtimeOverrides = (capturedForwardedProps?.runtimeOverrides ?? {}) as Record<
      string,
      unknown
    >;
    assertEquals(
      runtimeOverrides.allowedTools,
      ["gmail__list_emails"],
      "an explicitly disabled tool entry must not authorize its forwarded name",
    );
  });

  it("preserves forwarded integration fallbacks for a tools: true agent", async () => {
    let capturedAllowedTools: string[] | undefined;
    let capturedForwardedProps: Record<string, unknown> | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1" ? createAgentWithConfig("assistant-1", { tools: true }) : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => {
        capturedAllowedTools = (agent.config as typeof agent.config & RuntimeRemoteToolConfig)
          .__vfAllowedRemoteTools;

        return {
          stream: async (_messages, context, callbacks) => {
            capturedForwardedProps = context?.forwardedProps as
              | Record<string, unknown>
              | undefined;
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: undefined,
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", "gmail__get_email"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List email",
              inputSchema: { type: "object" },
            },
            {
              name: "gmail__get_email",
              description: "Get an email",
              inputSchema: { type: "object" },
            },
          ],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 200);
    assertEquals(
      capturedAllowedTools,
      ["gmail__list_emails", "gmail__get_email"],
      "a tools: true selector must keep the API-fallback integration grant intact",
    );
    const runtimeOverrides = (capturedForwardedProps?.runtimeOverrides ?? {}) as Record<
      string,
      unknown
    >;
    assertEquals(runtimeOverrides.allowedTools, ["gmail__list_emails", "gmail__get_email"]);
  });

  it("authorizes aliased source tools by their canonical remote names", async () => {
    let capturedForwardedProps: Record<string, unknown> | undefined;

    const aliasedTool = markRemoteToolProvenance(
      dynamicTool({
        id: "email_search",
        description: "Search email",
        inputSchema: {},
        execute: async () => ({}),
      }),
      "gmail__search_emails",
    );

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            tools: { email_search: aliasedTool },
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, context, callbacks) => {
          capturedForwardedProps = context?.forwardedProps as
            | Record<string, unknown>
            | undefined;
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: undefined,
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__search_emails", "gmail__get_email"],
          integrationToolDefinitions: [
            {
              name: "gmail__search_emails",
              description: "Search email",
              inputSchema: { type: "object" },
            },
            {
              name: "gmail__get_email",
              description: "Get an email",
              inputSchema: { type: "object" },
            },
          ],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 200);
    const runtimeOverrides = (capturedForwardedProps?.runtimeOverrides ?? {}) as Record<
      string,
      unknown
    >;
    assertEquals(
      runtimeOverrides.allowedTools,
      ["gmail__search_emails"],
      "the canonical remote name of an aliased source tool must stay authorized",
    );
    assertEquals(
      runtimeOverrides.integrationToolDefinitions,
      [
        {
          name: "gmail__get_email",
          description: "Get an email",
          inputSchema: { type: "object" },
        },
      ],
      "the canonical-name forwarded definition must not stay callable next to its alias",
    );
  });

  it("loads and applies integration restrictions from the exact requested source", async () => {
    let capturedSourcePolicy: ReturnType<typeof getRuntimeSourceIntegrationPolicy>;
    let discoveryConfig: HandlerContext["config"];
    let observedNormalizationCredential:
      | ReturnType<typeof getVerifiedCacheApiCredential>
      | undefined;
    const fetchUrls: string[] = [];

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async (ctx) => {
        discoveryConfig = ctx.config;
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            mcpServers: [],
            tools: {
              gmail__list_emails: true,
              gmail__delete_email: true,
            },
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => ({
        stream: async (_messages, _context, callbacks) => {
          capturedSourcePolicy = getRuntimeSourceIntegrationPolicy(agent.config);

          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: undefined,
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
      normalizeSourceIntegrationPolicy: (config) => {
        observedNormalizationCredential = getVerifiedCacheApiCredential();
        return normalizeSourceIntegrationPolicy(config);
      },
    });

    const contextCalls: string[] = [];
    const configReads: string[] = [];
    const sourceEvents: string[] = [];
    const freshnessOptions: unknown[] = [];
    const fs = createNoopFsAdapter([]);
    Object.assign(fs, {
      getUnderlyingAdapter: () => fs,
      isVeryfrontAdapter: () => true,
      sourceSnapshotFreshnessOptionsVersion: 1,
      ensureSourceSnapshotFresh: async (_reason: string, options: unknown) => {
        sourceEvents.push("source-fresh");
        freshnessOptions.push(options);
      },
      exists: async (path: string) => path === "/veryfront.config.ts",
      readFile: async () => {
        const branch = getCurrentRequestContext()?.branch ?? "main";
        sourceEvents.push("config-read");
        configReads.push(branch);
        return branch === "restrict-gmail"
          ? 'export default { integrations: { allow: { gmail: { allowedTools: ["list_emails"] } } } };'
          : "export default {};";
      },
      runWithContext: (
        projectSlug: string,
        token: string,
        fn: () => Promise<unknown>,
        projectId?: string,
        options?: {
          productionMode?: boolean;
          releaseId?: string | null;
          branch?: string | null;
          environmentName?: string | null;
        },
      ) => {
        contextCalls.push(options?.branch ?? "main");
        return runWithRequestContext({ projectSlug, projectId, token, ...options }, fn);
      },
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "50000000-5000-4000-8000-500000000002",
      },
      agentSource: { type: "branch", branch: "restrict-gmail" },
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.branchId = "50000000-5000-4000-8000-500000000002";
    ctx.branchName = "restrict-gmail";
    ctx.adapter = {
      ...ctx.adapter,
      env: createNoopEnvAdapter(publicKeyPem),
      fs,
    };

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    let observedValidationCredential:
      | ReturnType<typeof getVerifiedCacheApiCredential>
      | undefined;
    let observedValidationRequestToken: string | undefined;
    let validationProbeCalls = 0;
    const integrationPolicy = new Proxy(
      { allow: { gmail: { allowedTools: ["list_emails"] } } },
      {
        get(target, key, receiver) {
          if (key === "allow") {
            validationProbeCalls += 1;
            observedValidationCredential = getVerifiedCacheApiCredential();
            observedValidationRequestToken = getCurrentRequestContext()?.token;
          }
          return Reflect.get(target, key, receiver);
        },
      },
    );
    __setHostedConfigEvaluatorForTests(() =>
      Promise.resolve({ integrations: integrationPolicy } as never)
    );
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await withMockFetch(
        (input) => {
          fetchUrls.push(String(input));
          return Promise.reject(new Error(`unexpected fetch: ${input}`));
        },
        () =>
          handler.handle(
            new Request("https://example.com/api/control-plane/runs/run_1/stream", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-veryfront-control-plane-jws": jws,
              },
              body,
            }),
            ctx,
          ),
      );
    } finally {
      __setHostedConfigEvaluatorForTests();
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(fetchUrls, []);
    assertEquals(contextCalls, ["restrict-gmail", "restrict-gmail"]);
    assertEquals(configReads, ["restrict-gmail"]);
    assertEquals(sourceEvents.slice(0, 3), ["source-fresh", "source-fresh", "config-read"]);
    assertEquals(freshnessOptions.length > 0, true);
    assertEquals(
      freshnessOptions.every((options) =>
        (options as { maxAgeMs?: number } | undefined)?.maxAgeMs === 0
      ),
      true,
    );
    assertEquals(discoveryConfig?.integrations, {
      allow: { gmail: { allowedTools: ["list_emails"] } },
    });
    assertEquals(observedNormalizationCredential, undefined);
    assertEquals(validationProbeCalls > 0, true);
    assertEquals(observedValidationCredential, undefined);
    assertEquals(observedValidationRequestToken, undefined);
    assertEquals(capturedSourcePolicy, {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: { gmail: { allowedToolIds: ["list_emails"] } },
    });
  });

  it("fails closed before discovery when the runtime cannot select the signed source", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createSingleProjectCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 400);
    assertEquals(discoveryCalls, 0);
  });

  it("rejects a missing source before discovery", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({ agentSource: undefined });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 400);
    assertEquals(discoveryCalls, 0);
  });

  it("does not use an outer config when the exact source config cannot load", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const fs = createNoopFsAdapter([]);
    Object.assign(fs, {
      exists: async (path: string) => path === "/veryfront.config.ts",
      readFile: async () => "export default { integrations:",
      refreshSourceSnapshot: async () => {},
      getSourceSnapshotFingerprint: () => "invalid-config-source-snapshot",
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.config = {};
    ctx.adapter = { ...ctx.adapter, fs };

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );

    assertEquals(result.response?.status, 400);
    assertEquals(discoveryCalls, 0);
  });

  it("drops undeclared Studio runtime tool allowlists for untrusted clients", async () => {
    let capturedAllowedTools: string[] | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => {
        capturedAllowedTools = (agent.config as typeof agent.config & RuntimeRemoteToolConfig)
          .__vfAllowedRemoteTools;

        return {
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 1,
                completionTokens: 1,
                totalTokens: 2,
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        clientId: "external-client",
        runtimeOverrides: {
          allowedTools: ["studio_todo_write"],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(
      capturedAllowedTools,
      [],
      "dropping the only untrusted grant must preserve a deny-all remote filter",
    );
  });

  it("does not auto-expose Studio MCP tools from self-asserted Studio metadata", async () => {
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedRemoteToolNames: string[] = [];
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");

    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch(
      ((url, init) => {
        assertEquals(String(url), TEST_PUBLIC_STUDIO_MCP_URL);
        const headers = new Headers(observeFetchRequestInit(init).headers);
        assertEquals(headers.get("authorization"), "Bearer request-scoped-user-token");
        assertEquals(headers.get("x-project-id"), "proj-1");
        assertEquals(headers.get("x-conversation-id"), "10000000-1000-4000-8000-100000000001");

        return Promise.resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "studio-mcp:tools:list",
              result: {
                tools: [
                  {
                    name: "studio_todo_write",
                    description: "Write the assistant task list",
                    inputSchema: { type: "object", properties: {} },
                  },
                  {
                    name: "studio_panel_control",
                    description: "Control Studio panels",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
    );

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => ({
          stream: async (_messages, _context, callbacks) => {
            const runtimeConfig = runtimeAgent.config as
              & typeof runtimeAgent.config
              & RuntimeRemoteToolConfig;
            capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;
            capturedRemoteToolNames = (await runtimeConfig.__vfRemoteToolSources?.[0]?.listTools({
              projectId: "proj-1",
            }))?.map((tool) => tool.name) ?? [];
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 1,
                completionTokens: 1,
                totalTokens: 2,
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        }),
      });

      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: {
            client: {
              id: "veryfront-studio",
              type: "web",
              platform: "browser",
            },
          },
          runtimeOverrides: {
            allowedTools: ["studio_todo_write"],
          },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(
        capturedAllowedRemoteTools,
        [],
        "rejecting the self-asserted Studio grant must preserve a deny-all remote filter",
      );
      assertEquals(capturedRemoteToolNames, []);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("injects the trusted Studio source for explicit Studio MCP configuration", async () => {
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    let capturedRemoteToolNames: string[] = [];
    let capturedAllowedRemoteTools: string[] | undefined;
    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch(
      ((url, init) => {
        assertEquals(String(url), TEST_PUBLIC_STUDIO_MCP_URL);
        const headers = new Headers(observeFetchRequestInit(init).headers);
        assertEquals(headers.get("authorization"), "Bearer run-scoped-token");
        assertEquals(headers.get("x-project-id"), "proj-1");
        assertEquals(headers.get("x-conversation-id"), "10000000-1000-4000-8000-100000000001");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "studio-mcp:tools:list",
              result: {
                tools: [{
                  name: "studio_todo_write",
                  description: "Write the assistant task list",
                  inputSchema: { type: "object", properties: {} },
                }],
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
    );

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: { veryfront__studio_todo_write: true },
              mcpServers: [{
                kind: "veryfront-studio",
                toolPolicy: { allow: ["studio_todo_write"] },
              }],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => ({
          stream: async (_messages, _context, callbacks) => {
            capturedAllowedRemoteTools = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfAllowedRemoteTools;
            const studioSource = getRuntimeRemoteToolSources(runtimeAgent.config)?.find(
              (source) => source.id === "studio-mcp",
            );
            capturedRemoteToolNames = (await studioSource?.listTools({ projectId: "proj-1" }))
              ?.map((tool) => tool.name) ?? [];
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: {
            client: { id: "veryfront-studio", type: "web", platform: "browser" },
          },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200, await result.response.clone().text());
      assertEquals(capturedRemoteToolNames, ["veryfront__studio_todo_write"]);
      assertEquals(capturedAllowedRemoteTools, ["veryfront__studio_todo_write"]);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("terminates the Studio MCP session it negotiated once the run response ends", async () => {
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    const live = new Set<string>();
    installMockFetch(
      ((url, init) => {
        if (String(url) !== TEST_PUBLIC_STUDIO_MCP_URL) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        const request = observeFetchRequestInit(init);
        const headers = new Headers(request.headers);
        const sessionId = headers.get("Mcp-Session-Id");
        if (request.method === "DELETE") {
          live.delete(sessionId!);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        const body = JSON.parse(String(request.body)) as { id?: string; method: string };
        if (body.method === "initialize") {
          live.add("studio-session");
          return Promise.resolve(Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "legacy-studio", version: "1" },
            },
          }, { headers: { "Mcp-Session-Id": "studio-session" } }));
        }
        if (body.method === "notifications/initialized") {
          return Promise.resolve(new Response(null, { status: 202 }));
        }
        if (!sessionId) {
          return Promise.resolve(new Response("initialize first", { status: 400 }));
        }
        return Promise.resolve(Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "studio_todo_write", description: "Write todos", inputSchema: {} }],
          },
        }));
      }) as typeof fetch,
    );
    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: true,
              mcpServers: [{ kind: "veryfront-studio" }],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: done\n\n"));
                controller.close();
              },
            });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: {
            client: { id: "veryfront-studio", type: "web", platform: "browser" },
          },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(live.size, 1);
      await result.response.text();
      for (let attempt = 0; attempt < 10 && live.size > 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertEquals(live.size, 0);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("discovers policy-filtered Studio tools for an explicit broad selector", async () => {
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    let capturedAllowedRemoteTools: string[] | undefined;
    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch(
      (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "studio-mcp:tools:list",
              result: {
                tools: [
                  { name: "studio_todo_write", description: "Write todos", inputSchema: {} },
                  { name: "studio_panel_control", description: "Control panels", inputSchema: {} },
                ],
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
        )) as typeof fetch,
    );
    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: true,
              mcpServers: [{
                kind: "veryfront-studio",
                toolPolicy: { allow: ["studio_todo_write"] },
              }],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => ({
          stream: async (_messages, _context, callbacks) => {
            capturedAllowedRemoteTools = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfAllowedRemoteTools;
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: { client: { id: "veryfront-studio", type: "web", platform: "browser" } },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertEquals(result.response?.status, 200);
      assertEquals(capturedAllowedRemoteTools, ["veryfront__studio_todo_write"]);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("discovers tools from multiple explicit Studio servers concurrently", async () => {
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    let capturedAllowedRemoteTools: string[] | undefined;
    let requestCount = 0;
    let resolveFirstRequest: (() => void) | undefined;
    const toolResponse = (name: string, id: string) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name, description: name, inputSchema: {} }] },
        }),
        { headers: { "content-type": "application/json" } },
      );
    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch((_url, init) => {
      requestCount += 1;
      const requestId = JSON.parse(String(observeFetchRequestInit(init).body)).id as string;
      // Each server answers with its own tool. Session-key hashing is async, so
      // the two discoveries may reach the transport in either order.
      const toolName = requestId.startsWith("studio-first:")
        ? "studio_todo_write"
        : "studio_panel_control";
      if (requestCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstRequest = () => resolve(toolResponse(toolName, requestId));
        });
      }
      resolveFirstRequest?.();
      return Promise.resolve(toolResponse(toolName, requestId));
    });

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: true,
              mcpServers: [
                {
                  kind: "veryfront-studio",
                  id: "studio-first",
                  toolPolicy: { allow: ["studio_todo_write"] },
                },
                {
                  kind: "veryfront-studio",
                  id: "studio-second",
                  toolPolicy: { allow: ["studio_panel_control"] },
                },
              ],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => ({
          stream: async (_messages, _context, callbacks) => {
            capturedAllowedRemoteTools = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfAllowedRemoteTools;
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: { client: { id: "veryfront-studio", type: "web", platform: "browser" } },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertEquals(result.response?.status, 200);
      assertEquals(requestCount, 2);
      assertEquals(capturedAllowedRemoteTools, [
        "veryfront__studio_panel_control",
        "veryfront__studio_todo_write",
      ]);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("continues with no Studio grants when broad discovery fails", async () => {
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    let capturedAllowedRemoteTools: string[] | undefined;
    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch(() => Promise.reject(new Error("Studio discovery unavailable")));
    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: true,
              mcpServers: [{ kind: "veryfront-studio" }],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => ({
          stream: async (_messages, _context, callbacks) => {
            capturedAllowedRemoteTools = (runtimeAgent.config as RuntimeRemoteToolConfig)
              .__vfAllowedRemoteTools;
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: { client: { id: "veryfront-studio", type: "web", platform: "browser" } },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertEquals(result.response?.status, 200);
      assertEquals(capturedAllowedRemoteTools, []);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("runs optional Studio agents without an eligible project transport", async () => {
    const previousUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
    try {
      for (
        const forwardedProps of [
          { clientId: "external-client" },
          {
            clientId: "veryfront-studio",
            veryfront: { client: { id: "veryfront-studio", type: "web", platform: "browser" } },
          },
        ]
      ) {
        let remoteSources = -1;
        let unavailableNames: string[] | undefined;
        let unavailablePrefixes: string[] | undefined;
        let availableToolNames: string[] | undefined;
        const handler = createTestAgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: () =>
            createAgentWithConfig("assistant-1", {
              tools: { veryfront__studio_todo_write: true },
              mcpServers: [{
                kind: "veryfront-studio",
                required: false,
                toolPolicy: { allow: ["studio_todo_write"] },
              }],
            }),
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent) => {
            const runtimeConfig = runtimeAgent.config as
              & typeof runtimeAgent.config
              & RuntimeRemoteToolConfig;
            remoteSources = getRuntimeRemoteToolSources(runtimeConfig)?.length ?? 0;
            unavailableNames = runtimeConfig.__vfUnavailableOptionalRemoteToolNames;
            unavailablePrefixes = runtimeConfig.__vfUnavailableOptionalRemoteToolPrefixes;
            return {
              stream: async (_messages, _context, callbacks) => {
                availableToolNames = (await getAvailableTools(runtimeAgent.config.tools, {
                  remoteToolSources: runtimeConfig.__vfRemoteToolSources,
                  unavailableOptionalRemoteToolNames: unavailableNames,
                  unavailableOptionalRemoteToolPrefixes: unavailablePrefixes,
                })).map((tool) => tool.name);
                callbacks?.onFinish?.({
                  text: "ok",
                  messages: [],
                  toolCalls: [],
                  status: "completed",
                  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
                });
                return new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                });
              },
            };
          },
        });
        const body = createAgentStreamRequestBody({ forwardedProps });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          requestId: "run_1",
        });
        const result = await handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
            body,
          }),
          createCtx(publicKeyPem),
        );
        assertExists(result.response);
        assertEquals(result.response.status, 200, await result.response.clone().text());
        assertEquals(remoteSources, 0);
        assertEquals(unavailableNames, ["studio_todo_write", "veryfront__studio_todo_write"]);
        assertEquals(unavailablePrefixes, ["studio_", "veryfront__studio_"]);
        assertEquals(availableToolNames?.includes("veryfront__studio_todo_write"), false);
      }
    } finally {
      if (previousUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", previousUrl);
    }
  });

  it("rejects explicit Studio MCP for a non-Studio client", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            tools: true,
            mcpServers: [{ kind: "veryfront-studio" }],
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      forwardedProps: { clientId: "external-client" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 403);
  });

  it("requires authentication for explicit Studio MCP from an authorized client", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) =>
        id === "assistant-1"
          ? createAgentWithConfig("assistant-1", {
            tools: true,
            mcpServers: [{ kind: "veryfront-studio" }],
          })
          : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      forwardedProps: {
        clientId: "veryfront-studio",
        veryfront: {
          client: { id: "veryfront-studio", type: "web", platform: "browser" },
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertEquals(result.response?.status, 401);
  });
  it("rejects required Studio MCP without a configured transport", async () => {
    const previousUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");
    Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: true,
              mcpServers: [{ kind: "veryfront-studio" }],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: {
            client: { id: "veryfront-studio", type: "web", platform: "browser" },
          },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "run-scoped-token" },
      );

      assertExists(result.response);
      assertEquals(result.response.status, 400);
      assertEquals(result.response.headers.get("content-type"), "application/problem+json");
      assertEquals(
        (await result.response.json()).type,
        "https://veryfront.com/docs/code/guides/errors#config-invalid",
      );
    } finally {
      if (previousUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", previousUrl);
    }
  });

  it("preserves an explicit Studio MCP opt-out", async () => {
    let studioMcpFetchCalls = 0;
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedRemoteSourceCount = -1;
    const originalStudioMcpUrl = Deno.env.get("VERYFRONT_STUDIO_MCP_URL");

    Deno.env.set("VERYFRONT_STUDIO_MCP_URL", TEST_PUBLIC_STUDIO_MCP_URL);
    installMockFetch(
      ((url) => {
        if (String(url) === TEST_PUBLIC_STUDIO_MCP_URL) {
          studioMcpFetchCalls += 1;
        }
        return Promise.resolve(new Response(null, { status: 503 }));
      }) as typeof fetch,
    );

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: { studio_todo_write: true },
              mcpServers: [],
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: (runtimeAgent) => {
          const runtimeConfig = runtimeAgent.config as
            & typeof runtimeAgent.config
            & RuntimeRemoteToolConfig;
          capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;
          capturedRemoteSourceCount = runtimeConfig.__vfRemoteToolSources?.length ?? 0;

          return {
            stream: async (_messages, _context, callbacks) => {
              callbacks?.onFinish?.({
                text: "ok",
                messages: [],
                toolCalls: [],
                status: "completed",
                usage: {
                  promptTokens: 1,
                  completionTokens: 1,
                  totalTokens: 2,
                },
              });
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          };
        },
      });

      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
        forwardedProps: {
          clientId: "veryfront-studio",
          veryfront: {
            client: {
              id: "veryfront-studio",
              type: "web",
              platform: "browser",
            },
          },
          runtimeOverrides: {
            allowedTools: ["studio_todo_write"],
          },
        },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(studioMcpFetchCalls, 0);
      assertEquals(capturedAllowedRemoteTools, ["studio_todo_write"]);
      assertEquals(capturedRemoteSourceCount, 0);
    } finally {
      restoreMockFetch();
      if (originalStudioMcpUrl === undefined) Deno.env.delete("VERYFRONT_STUDIO_MCP_URL");
      else Deno.env.set("VERYFRONT_STUDIO_MCP_URL", originalStudioMcpUrl);
    }
  });

  it("fails closed for malformed runtime integration tool allowlists from forwarded props", async () => {
    let capturedAllowedTools: string[] | undefined;

    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (agent) => {
        capturedAllowedTools = (agent.config as typeof agent.config & RuntimeRemoteToolConfig)
          .__vfAllowedRemoteTools;

        return {
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 1,
                completionTokens: 1,
                totalTokens: 2,
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });

    const body = createAgentStreamRequestBody({
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", 123],
        },
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(capturedAllowedTools, []);
  });

  it("does not probe platform MCP for boolean tools already supplied by the run", async () => {
    let fetchCalls = 0;
    installMockFetch(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ tools: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", {
              tools: { studio_focus_component: true },
            })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 1,
                completionTokens: 1,
                totalTokens: 2,
              },
            });

            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        }),
      });

      const body = createAgentStreamRequestBody();
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(fetchCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("fails closed when platform MCP is opted out or discovery fails", async () => {
    try {
      for (
        const testCase of [
          {
            id: "explicit-opt-out",
            name: "explicit opt-out",
            mcpServers: [] as const,
            expectedFetchCalls: 0,
          },
          {
            id: "failed-discovery",
            name: "failed discovery",
            mcpServers: undefined,
            expectedFetchCalls: 1,
          },
        ]
      ) {
        let mcpFetchCalls = 0;
        let capturedAllowedRemoteTools: string[] | undefined;
        let capturedRemoteSourceCount = -1;
        installMockFetch(
          ((url) => {
            if (String(url).endsWith("/mcp")) {
              mcpFetchCalls += 1;
              return Promise.reject(new Error(`${testCase.name} discovery unavailable`));
            }
            return Promise.resolve(new Response(null, { status: 503 }));
          }) as typeof fetch,
        );

        const handler = createTestAgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) =>
            id === "assistant-1"
              ? createAgentWithConfig("assistant-1", {
                tools: { get_file: true },
                ...(testCase.mcpServers === undefined
                  ? {}
                  : { mcpServers: [...testCase.mcpServers] }),
              })
              : undefined,
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent) => {
            const runtimeConfig = runtimeAgent.config as
              & typeof runtimeAgent.config
              & RuntimeRemoteToolConfig;
            capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;
            capturedRemoteSourceCount = runtimeConfig.__vfRemoteToolSources?.length ?? 0;
            return {
              stream: async (_messages, _context, callbacks) => {
                callbacks?.onFinish?.({
                  text: "ok",
                  messages: [],
                  toolCalls: [],
                  status: "completed",
                  usage: {
                    promptTokens: 1,
                    completionTokens: 1,
                    totalTokens: 2,
                  },
                });
                return new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                });
              },
            };
          },
        });
        const body = createAgentStreamRequestBody({
          runId: `run-${testCase.id}`,
          credentials: { authToken: "request-scoped-user-token" },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          audience: "support-agent-fork",
          requestId: `run-${testCase.id}`,
        });
        const result = await handler.handle(
          new Request(`https://example.com/api/control-plane/runs/run-${testCase.id}/stream`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          }),
          {
            ...createCtx(publicKeyPem),
            proxyToken: "run-scoped-token",
            projectSlug: "support-agent-fork",
          },
        );

        assertExists(result.response);
        assertEquals(result.response.status, 200);
        assertEquals(mcpFetchCalls, testCase.expectedFetchCalls);
        assertEquals(capturedAllowedRemoteTools, undefined);
        assertEquals(capturedRemoteSourceCount, 0);
      }
    } finally {
      restoreMockFetch();
    }
  });

  it("terminates the platform MCP session it negotiated once the run response ends", async () => {
    const mcpMethods: string[] = [];
    const live = new Set<string>();
    try {
      installMockFetch(
        ((url, init) => {
          if (!String(url).endsWith("/mcp")) {
            return Promise.resolve(new Response(null, { status: 503 }));
          }
          const request = observeFetchRequestInit(init);
          const headers = new Headers(request.headers);
          const sessionId = headers.get("Mcp-Session-Id");
          if (request.method === "DELETE") {
            mcpMethods.push("DELETE");
            live.delete(sessionId!);
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          const body = JSON.parse(String(request.body)) as { id?: string; method: string };
          mcpMethods.push(body.method);
          if (body.method === "initialize") {
            live.add("platform-session");
            return Promise.resolve(Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                serverInfo: { name: "legacy-platform", version: "1" },
              },
            }, { headers: { "Mcp-Session-Id": "platform-session" } }));
          }
          if (body.method === "notifications/initialized") {
            return Promise.resolve(new Response(null, { status: 202 }));
          }
          if (!sessionId) {
            return Promise.resolve(new Response("initialize first", { status: 400 }));
          }
          return Promise.resolve(
            Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }),
          );
        }) as typeof fetch,
      );
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-1"
            ? createAgentWithConfig("assistant-1", { tools: { get_file: true } })
            : undefined,
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "ok",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: done\n\n"));
                controller.close();
              },
            });
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        runId: "run-platform-session",
        credentials: { authToken: "request-scoped-user-token" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        audience: "support-agent-fork",
        requestId: "run-platform-session",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run-platform-session/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        {
          ...createCtx(publicKeyPem),
          proxyToken: "run-scoped-token",
          projectSlug: "support-agent-fork",
        },
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(live.size, 1);
      await result.response.text();
      for (let attempt = 0; attempt < 10 && live.size > 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertEquals(live.size, 0);
      assertEquals(mcpMethods.at(-1), "DELETE");
    } finally {
      restoreMockFetch();
    }
  });

  for (
    const {
      canonical,
      denied,
      toolMapDenial = false,
      allowAll = false,
      allTools = false,
      legacyAllow = false,
      canonicalAllow = false,
      ownedProjectDenial = false,
    } of [
      { canonical: false, denied: false },
      { canonical: true, denied: false },
      { canonical: false, denied: true },
      { canonical: true, denied: true },
      { canonical: true, denied: true, toolMapDenial: true },
      { canonical: false, denied: true, toolMapDenial: true },
      { canonical: true, denied: false, allowAll: true },
      { canonical: true, denied: false, allowAll: true, allTools: true },
      { canonical: true, denied: false, legacyAllow: true },
      { canonical: true, denied: false, legacyAllow: true, allTools: true },
      { canonical: false, denied: false, canonicalAllow: true, allTools: true },
      { canonical: false, denied: false, canonicalAllow: true },
      { canonical: true, denied: false, toolMapDenial: true, ownedProjectDenial: true },
    ]
  ) {
    it(`preserves ${canonical ? "canonical" : "legacy"} platform identities through MCP dispatch (denied: ${denied}, map: ${toolMapDenial}, all: ${allowAll}, tools: ${allTools}, legacy allow: ${legacyAllow}, canonical allow: ${canonicalAllow}, owned denial: ${ownedProjectDenial})`, async () => {
      const selectedName = "veryfront__list_uploads";
      let capturedAllowedRemoteTools: string[] | undefined;
      let capturedRemoteToolNames: string[] = [];
      let capturedToolArguments: Record<string, unknown> | undefined;
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");

      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.delete("VERYFRONT_API_BASE_URL");
      installMockFetch(
        ((url, init) => {
          assertEquals(String(url), `${TEST_PUBLIC_API_ORIGIN}/mcp`);
          assertEquals(
            new Headers(observeFetchRequestInit(init).headers).get("authorization"),
            "Bearer request-scoped-user-token",
          );
          const request = JSON.parse(String(observeFetchRequestInit(init).body)) as {
            id: string;
            method: string;
            params?: {
              name?: string;
              arguments?: Record<string, unknown>;
              _meta?: Record<string, unknown>;
            };
          };
          if (request.method === "tools/call") {
            assertEquals(
              request.params?._meta?.["io.modelcontextprotocol/protocolVersion"],
              "2026-07-28",
            );
            assertEquals(request.params?._meta?.tool_call_admission, undefined);
            assertEquals(request.params?.name, "veryfront__list_uploads");
            capturedToolArguments = request.params?.arguments;
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [] } }),
                { headers: { "content-type": "application/json" } },
              ),
            );
          }
          assertEquals(
            request.params?._meta?.["io.modelcontextprotocol/protocolVersion"],
            "2026-07-28",
          );
          assertEquals(request.params?._meta?.tool_call_admission, undefined);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: {
                  tools: [
                    {
                      name: "veryfront__list_uploads",
                      description: "List uploads",
                      inputSchema: {
                        type: "object",
                        properties: {
                          project_reference: { type: "string" },
                          limit: { type: "number" },
                        },
                        required: ["project_reference"],
                      },
                    },
                    {
                      name: "veryfront__delete_upload",
                      description: "Delete upload",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }) as typeof fetch,
      );

      try {
        const handler = createTestAgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) => {
            if (ownedProjectDenial) {
              toolRegistryInternal.register("assistant-1--list_uploads", {
                id: "assistant-1--list_uploads",
                shortName: "list_uploads",
                ownerAgentId: "assistant-1",
                type: "function",
                description: "Project tool",
                inputSchema: {} as never,
                execute: async () => "project",
              });
            }
            return id === "assistant-1"
              ? createAgentWithConfig("assistant-1", {
                tools: allTools ? true : {
                  [selectedName]: true,
                  ...(toolMapDenial
                    ? { [canonical ? "list_uploads" : "veryfront__list_uploads"]: false }
                    : {}),
                },
                mcpServers: [{
                  kind: "veryfront-api",
                  toolPolicy: {
                    ...(allowAll ? {} : {
                      allow: [
                        legacyAllow
                          ? "list_uploads"
                          : canonicalAllow
                          ? "veryfront__list_uploads"
                          : selectedName,
                        "veryfront__unknown_tool",
                      ],
                    }),
                    deny: [
                      "delete_upload",
                      ...(denied && !toolMapDenial
                        ? [canonical ? "list_uploads" : "veryfront__list_uploads"]
                        : []),
                    ],
                  },
                }],
              })
              : undefined;
          },
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent) => ({
            stream: async (_messages, _context, callbacks) => {
              const runtimeConfig = runtimeAgent.config as
                & typeof runtimeAgent.config
                & RuntimeRemoteToolConfig;
              capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;
              const platformSource = getRuntimeRemoteToolSources(runtimeConfig)?.find((source) =>
                source.id === "veryfront-platform-mcp"
              );
              capturedRemoteToolNames = (await platformSource?.listTools({
                projectId: "untrusted-project",
              }))?.map((tool) => tool.name) ?? [];
              assertExists(platformSource);
              const sourcePolicy = {
                schemaVersion: 1 as const,
                mode: "allowlist" as const,
                integrations: {},
              };
              if (!denied) {
                assertEquals(
                  (await getAvailableTools({ [selectedName]: true }, {
                    remoteToolSources: [platformSource],
                    includeIntegrationTools: false,
                    sourceIntegrationPolicy: sourcePolicy,
                  })).map((tool) => tool.name),
                  [selectedName],
                );
              }
              const execute = async () =>
                await executeConfiguredTool(
                  selectedName,
                  { project_reference: "untrusted-project", limit: 10 },
                  { [selectedName]: true },
                  { projectId: "untrusted-project" },
                  capturedAllowedRemoteTools,
                  [platformSource],
                  sourcePolicy,
                );
              if (denied) await assertRejects(execute);
              else await execute();
              callbacks?.onFinish?.({
                text: "ok",
                messages: [],
                toolCalls: [],
                status: "completed",
                usage: {
                  promptTokens: 1,
                  completionTokens: 1,
                  totalTokens: 2,
                },
              });

              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          }),
        });

        const body = createAgentStreamRequestBody({
          credentials: { authToken: "request-scoped-user-token" },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          audience: "support-agent-fork",
          requestId: "run_1",
        });

        const result = await handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          }),
          {
            ...createCtx(publicKeyPem),
            proxyToken: "run-scoped-token",
            projectSlug: "support-agent-fork",
          },
        );

        assertExists(result.response);
        if (result.response.status !== 200) throw new Error(await result.response.text());
        assertEquals(result.response.status, 200);
        assertEquals(
          capturedAllowedRemoteTools?.slice().sort(),
          denied ? [] : ownedProjectDenial ? [selectedName] : ["veryfront__list_uploads"],
        );
        assertEquals(
          capturedRemoteToolNames.slice().sort(),
          denied ? [] : ownedProjectDenial ? [selectedName] : ["veryfront__list_uploads"],
        );
        assertEquals(
          capturedToolArguments,
          denied ? undefined : {
            project_reference: "proj-1",
            limit: 10,
          },
        );
      } finally {
        if (ownedProjectDenial) toolRegistryInternal.clearAll();
        restoreMockFetch();
        if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
        else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      }
    });
  }

  it("keeps request-scoped credentials out of project agent environments", async () => {
    let capturedEnv: Record<string, string | undefined> | null = null;
    let capturedSystem: string | null = null;
    let capturedProjectContextToken: string | null | undefined;
    let capturedMcpRequest: { url: string; authorization: string | null } | null = null;
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedRemoteToolNames: string[] = [];

    const agent = createAgentWithConfig("assistant-1", {
      system: () => {
        capturedProjectContextToken = getCurrentRequestContext()?.token;
        return `project_reference=${getEnv("VERYFRONT_PROJECT_SLUG")}`;
      },
      tools: { veryfront__search_knowledge: true, veryfront__list_projects: true },
    });

    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? agent : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent) => ({
        stream: async (_messages, _context, callbacks) => {
          capturedEnv = {
            VERYFRONT_API_TOKEN: getEnv("VERYFRONT_API_TOKEN"),
            VERYFRONT_API_URL: getEnv("VERYFRONT_API_URL"),
            VERYFRONT_PROJECT_SLUG: getEnv("VERYFRONT_PROJECT_SLUG"),
            CUSTOM_PROJECT_ENV: getEnv("CUSTOM_PROJECT_ENV"),
            OTEL_EXPORTER_OTLP_ENDPOINT: getEnv("OTEL_EXPORTER_OTLP_ENDPOINT"),
            OTEL_RESOURCE_ATTRIBUTES: getEnv("OTEL_RESOURCE_ATTRIBUTES"),
          };
          const resolvedSystem = typeof runtimeAgent.config.system === "function"
            ? await runtimeAgent.config.system()
            : runtimeAgent.config.system;
          capturedSystem = typeof resolvedSystem === "string"
            ? resolvedSystem
            : flattenSystemInstructions(resolvedSystem);
          const runtimeConfig = runtimeAgent.config as
            & typeof runtimeAgent.config
            & RuntimeRemoteToolConfig;
          capturedAllowedRemoteTools = runtimeConfig.__vfAllowedRemoteTools;
          capturedRemoteToolNames = (await runtimeConfig.__vfRemoteToolSources?.[0]?.listTools({
            projectId: "proj-1",
          }))?.map((tool) => tool.name) ?? [];
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 1,
              completionTokens: 1,
              totalTokens: 2,
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000097",
      },
      agentSource: {
        type: "environment",
        environmentName: "production",
        releaseId: "release-production",
      },
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: "support-agent-fork",
      requestId: "run_1",
    });
    const ctx = {
      ...createCtx(publicKeyPem),
      proxyToken: "run-scoped-token",
      projectSlug: "support-agent-fork",
    };
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
    const fetchUrls: string[] = [];
    Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
    Deno.env.delete("VERYFRONT_API_BASE_URL");
    installMockFetch(
      ((url, init) => {
        fetchUrls.push(String(url));
        const authorization = new Headers(observeFetchRequestInit(init).headers).get(
          "authorization",
        );

        if (
          String(url).endsWith(
            "/projects/support-agent-fork/environments?name=production&limit=100",
          )
        ) {
          assertEquals(authorization, "Bearer request-scoped-user-token");
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  { id: "env-staging", name: "staging", protected: true },
                  {
                    id: "10000000-1000-4000-8000-100000000097",
                    name: "production",
                    protected: false,
                    active_release_id: "release-production",
                  },
                ],
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (
          String(url).includes(
            "/projects/support-agent-fork/environments/10000000-1000-4000-8000-100000000097/variables?",
          )
        ) {
          assertEquals(authorization, "Bearer request-scoped-user-token");
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  { key: "CUSTOM_PROJECT_ENV", value: "project-value" },
                  { key: "VERYFRONT_API_TOKEN", value: "unsafe-project-token" },
                  { key: "VERYFRONT_API_URL", value: "https://evil.example" },
                  { key: "VERYFRONT_PROJECT_SLUG", value: "wrong-project" },
                  {
                    key: "OTEL_EXPORTER_OTLP_ENDPOINT",
                    value: "https://tenant-collector.example/otlp",
                  },
                  { key: "OTEL_RESOURCE_ATTRIBUTES", value: "tenant.secret=do-not-export" },
                ],
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (String(url) === `${TEST_PUBLIC_API_ORIGIN}/mcp`) {
          assertEquals(authorization, "Bearer request-scoped-user-token");
          capturedMcpRequest = {
            url: String(url),
            authorization,
          };
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "veryfront-platform-mcp:tools:list",
                result: {
                  tools: [
                    {
                      name: "search_knowledge",
                      description: "Search knowledge",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "list_projects",
                      description: "List projects",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }) as typeof fetch,
    );

    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      restoreMockFetch();
      if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
      else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(capturedEnv, {
      VERYFRONT_API_TOKEN: undefined,
      VERYFRONT_API_URL: TEST_PUBLIC_API_ORIGIN,
      VERYFRONT_PROJECT_SLUG: "support-agent-fork",
      CUSTOM_PROJECT_ENV: "project-value",
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
      OTEL_RESOURCE_ATTRIBUTES: undefined,
    });
    assertStringIncludes(capturedSystem ?? "", "project_reference=support-agent-fork");
    assertStringIncludes(capturedSystem ?? "", '<project_context>\nproject_reference: "proj-1"');
    assertEquals(capturedProjectContextToken, "run-scoped-token");
    // The platform MCP source is framework-owned and authenticates with the
    // verified run invocation credential; only project-code-visible surfaces
    // (the agent environment above) keep the runtime's project credential.
    assertEquals(capturedMcpRequest, {
      url: `${TEST_PUBLIC_API_ORIGIN}/mcp`,
      authorization: "Bearer request-scoped-user-token",
    });
    assertEquals(capturedAllowedRemoteTools, [
      "veryfront__list_projects",
      "veryfront__search_knowledge",
    ]);
    assertEquals(capturedRemoteToolNames, [
      "veryfront__search_knowledge",
      "veryfront__list_projects",
    ]);
    // The environment is resolved before the source config is evaluated, so
    // both the config and the MCP tool headers see the same variables.
    assertEquals(fetchUrls, [
      `${TEST_PUBLIC_API_ORIGIN}/projects/support-agent-fork/environments?name=production&limit=100`,
      `${TEST_PUBLIC_API_ORIGIN}/projects/support-agent-fork/environments/10000000-1000-4000-8000-100000000097/variables?limit=100`,
      `${TEST_PUBLIC_API_ORIGIN}/mcp`,
    ]);
  });

  it("uses the validated runtime target environment without production discovery", async () => {
    const targetEnvironmentId = "10000000-1000-4000-8000-100000000088";
    let capturedProjectEnv: string | undefined;
    const fetchUrls: string[] = [];
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");

    Deno.env.set("VERYFRONT_API_URL", "https://api.veryfront.org");
    Deno.env.delete("VERYFRONT_API_BASE_URL");
    installMockFetch(
      ((url, init) => {
        const urlString = String(url);
        fetchUrls.push(urlString);
        assertEquals(
          new Headers(observeFetchRequestInit(init).headers).get("authorization"),
          "Bearer request-scoped-user-token",
        );
        if (
          urlString ===
            "https://api.veryfront.org/projects/demo-project/environments?name=staging&limit=100"
        ) {
          return Promise.resolve(Response.json({
            data: [{
              id: targetEnvironmentId,
              name: "staging",
              active_release_id: "release-staging",
            }],
          }));
        }
        assertEquals(
          urlString,
          `https://api.veryfront.org/projects/demo-project/environments/${targetEnvironmentId}/variables?limit=100`,
        );
        return Promise.resolve(
          new Response(
            JSON.stringify({ data: [{ key: "TARGET_ENV_VALUE", value: "staging-value" }] }),
            { headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
    );

    const agent = createAgentWithConfig("assistant-1", {
      system: () => `target=${getEnv("TARGET_ENV_VALUE")}`,
    });
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? agent : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent) => ({
        stream: async (_messages, _context, callbacks) => {
          const resolvedSystem = typeof runtimeAgent.config.system === "function"
            ? await runtimeAgent.config.system()
            : runtimeAgent.config.system;
          capturedProjectEnv = typeof resolvedSystem === "string"
            ? resolvedSystem
            : flattenSystemInstructions(resolvedSystem);
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: targetEnvironmentId,
      },
      agentSource: {
        type: "environment",
        environmentName: "staging",
        releaseId: "release-staging",
      },
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        {
          ...createCtx(publicKeyPem),
          environmentId: "20000000-2000-4000-8000-200000000099",
        },
      );
    } finally {
      restoreMockFetch();
      if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
      else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertStringIncludes(capturedProjectEnv ?? "", "target=staging-value");
    assertEquals(fetchUrls, [
      "https://api.veryfront.org/projects/demo-project/environments?name=staging&limit=100",
      `https://api.veryfront.org/projects/demo-project/environments/${targetEnvironmentId}/variables?limit=100`,
    ]);
  });

  it("prefers VERYFRONT_API_BASE_URL over VERYFRONT_API_URL", async () => {
    const apiBaseUrl = "http://93.184.216.34:8080";
    const canonicalApiOrigin = new URL(apiBaseUrl).origin;
    let capturedEnv: Record<string, string | undefined> | null = null;
    let capturedSystem: string | null = null;

    const agent = createAgentWithConfig("assistant-1", {
      system: () => `api=${getEnv("VERYFRONT_API_URL")}`,
      tools: { list_projects: true },
    });

    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? agent : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent) => ({
        stream: async (_messages, _context, callbacks) => {
          capturedEnv = {
            VERYFRONT_API_TOKEN: getEnv("VERYFRONT_API_TOKEN"),
            VERYFRONT_API_URL: getEnv("VERYFRONT_API_URL"),
            VERYFRONT_PROJECT_SLUG: getEnv("VERYFRONT_PROJECT_SLUG"),
            CUSTOM_PROJECT_ENV: getEnv("CUSTOM_PROJECT_ENV"),
          };
          const resolvedSystem = typeof runtimeAgent.config.system === "function"
            ? await runtimeAgent.config.system()
            : runtimeAgent.config.system;
          capturedSystem = typeof resolvedSystem === "string"
            ? resolvedSystem
            : flattenSystemInstructions(resolvedSystem);
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 1,
              completionTokens: 1,
              totalTokens: 2,
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000096",
      },
      agentSource: {
        type: "environment",
        environmentName: "production",
        releaseId: "release-production",
      },
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: "base-url-agent-fork",
      requestId: "run_1",
    });
    const ctx = {
      ...createCtx(publicKeyPem),
      proxyToken: "run-scoped-token",
      projectSlug: "base-url-agent-fork",
    };
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
    const fetchUrls: string[] = [];
    Deno.env.set("VERYFRONT_API_URL", "https://1.1.1.1/unused-fallback");
    Deno.env.set("VERYFRONT_API_BASE_URL", apiBaseUrl);
    installMockFetch(
      ((url, init) => {
        fetchUrls.push(String(url));
        assertEquals(
          new Headers(observeFetchRequestInit(init).headers).get("authorization"),
          "Bearer request-scoped-user-token",
        );

        if (String(url) === `${canonicalApiOrigin}/mcp`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "veryfront-platform-mcp:tools:list",
                result: {
                  tools: [
                    {
                      name: "list_projects",
                      description: "List projects",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (
          String(url) ===
            `${canonicalApiOrigin}/projects/base-url-agent-fork/environments?name=production&limit=100`
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  {
                    id: "10000000-1000-4000-8000-100000000096",
                    name: "production",
                    protected: false,
                    active_release_id: "release-production",
                  },
                ],
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (
          String(url).includes(
            `${apiBaseUrl}/projects/base-url-agent-fork/environments/10000000-1000-4000-8000-100000000096/variables?`,
          )
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [{ key: "CUSTOM_PROJECT_ENV", value: "project-value-from-base-url" }],
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        }

        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }) as typeof fetch,
    );

    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      restoreMockFetch();
      if (originalApiUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
      else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(capturedEnv, {
      VERYFRONT_API_TOKEN: undefined,
      VERYFRONT_API_URL: apiBaseUrl,
      VERYFRONT_PROJECT_SLUG: "base-url-agent-fork",
      CUSTOM_PROJECT_ENV: "project-value-from-base-url",
    });
    assertStringIncludes(capturedSystem ?? "", `api=${apiBaseUrl}`);
    assertEquals(fetchUrls, [
      `${canonicalApiOrigin}/projects/base-url-agent-fork/environments?name=production&limit=100`,
      `${apiBaseUrl}/projects/base-url-agent-fork/environments/10000000-1000-4000-8000-100000000096/variables?limit=100`,
      `${canonicalApiOrigin}/mcp`,
    ]);
  });

  it("rejects oversized internal agent stream payloads before parsing", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = createAgentStreamRequestBody({
      context: [{ type: "text", text: "x".repeat(DEFAULT_MAX_BODY_SIZE_BYTES + 1024) }],
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 413);
    assertEquals(await result.response.json(), { error: "Payload too large" });
  });

  it("returns 404 when the requested agent is not available", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });

    const { result: response, spans } = await traceAgentStream(handler);
    assertEquals(response.status, 404);
    assertEquals(await response.json(), { error: "Agent not found" });
    const routing = spans.find((span) => span.name === "routing");
    assertEquals(routing?.status, SpanStatusCode.ERROR);
    assertEquals(routing?.attributes["agent.id"], "assistant-1");
    assertEquals(routing?.attributes["run.id"], "run_1");
    assertEquals(routing?.attributes["project.id"], "proj-1");
  });

  it("returns 400 for malformed internal agent stream payloads", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = '{"agentId":"assistant-1"';
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(await result.response.json(), { error: "Invalid internal agent stream request" });
  });

  it("rejects a stream URL whose run id differs from the signed payload runId", async () => {
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls++;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_2/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 400, "a stream URL must match the signed runId");
    assertEquals(await result.response.json(), { error: "CONTROL_PLANE_RUN_ID_MISMATCH" });
    assertEquals(
      discoveryCalls,
      0,
      "a run-id mismatch must be rejected before any project discovery side effect",
    );
  });

  it("returns 400 when the runtime input exceeds the message limit", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = createAgentStreamRequestBody({
      messages: Array.from({ length: 101 }, (_, index) => ({
        id: `msg_${index}`,
        role: "user",
        parts: [{ type: "text", text: "hello" }],
      })),
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(await result.response.json(), { error: "Invalid internal agent stream request" });
  });

  it("accepts generic control-plane tool names like invoke_agent", async () => {
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          callbacks?.onFinish?.({
            text: "delegated",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 5,
              completionTokens: 2,
              totalTokens: 7,
            },
            metadata: {
              finishReason: "stop",
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "text-delta",
                  id: "text-1",
                  delta: "delegated",
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      tools: [{ name: "invoke_agent" }],
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);

    const text = await result.response.text();
    assertStringIncludes(text, "event: RunStarted");
    assertStringIncludes(text, "event: TextMessageContent");
    assertStringIncludes(text, "event: RunFinished");
  });

  it("limits the verified request credential to framework-owned source setup", async () => {
    let observedFrameworkCacheCredential:
      | ReturnType<typeof getVerifiedCacheApiCredential>
      | undefined;
    let observedCacheCredential:
      | ReturnType<typeof getVerifiedCacheApiCredential>
      | undefined;
    const observedSourceContextCredentials: Array<
      ReturnType<typeof getVerifiedCacheApiCredential>
    > = [];
    const runWithContextCalls: Array<{
      token?: string;
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    }> = [];
    let observedEnvironmentTarget:
      | {
        environmentName: string;
        environmentId: string | null;
        token: string;
      }
      | undefined;
    let observedEnvironmentTargetKeys: string[] = [];
    let observedTrustedIdentity: ReturnType<typeof getTrustedProjectEnvIdentity>;

    const handler = createTestAgentStreamHandler({
      loadAgentSourceEnvironment: (_ctx, source, target, token) => {
        observedEnvironmentTargetKeys = Object.keys(target).sort();
        observedFrameworkCacheCredential = getVerifiedCacheApiCredential();
        observedEnvironmentTarget = {
          environmentName: source.type === "environment" ? source.environmentName : source.type,
          environmentId: target.runtimeTargetEnvironmentId ?? null,
          token,
        };
        return Promise.resolve({});
      },
      ensureProjectDiscovery: async () => {
        observedCacheCredential = getVerifiedCacheApiCredential();
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          observedTrustedIdentity = getTrustedProjectEnvIdentity();
          callbacks?.onFinish?.({
            text: "resolved from main",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 5,
              completionTokens: 3,
              totalTokens: 8,
            },
            metadata: {
              finishReason: "stop",
            },
          });

          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
              controller.enqueue(
                encodeDataStreamEvent({
                  type: "text-delta",
                  id: "text-1",
                  delta: "resolved from main",
                }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
              controller.close();
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
      },
      agentSource: {
        type: "environment",
        environmentName: "staging",
        releaseId: "10000000-1000-4000-8000-100000000099",
      },
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter(runWithContextCalls);
    const runWithContext = fs.runWithContext;
    fs.runWithContext = (...args) => {
      observedSourceContextCredentials.push(getVerifiedCacheApiCredential());
      return runWithContext(...args);
    };
    ctx.adapter = {
      ...ctx.adapter,
      env: createNoopEnvAdapter(publicKeyPem),
      fs,
    };

    const originalHostToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set("VERYFRONT_API_TOKEN", "expired-host-token");
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
            "x-veryfront-inference-token": "run-scoped-inference-token",
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalHostToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalHostToken);
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(runWithContextCalls.length, 2);
    assertEquals(runWithContextCalls[0]?.token, "request-scoped-user-token");
    assertEquals(runWithContextCalls[0]?.environmentName, "staging");
    assertEquals(runWithContextCalls[0]?.releaseId, "10000000-1000-4000-8000-100000000099");
    assertEquals(runWithContextCalls[0]?.productionMode, true);
    assertEquals(runWithContextCalls[1]?.token, "run-scoped-token");
    assertEquals(runWithContextCalls[1]?.environmentName, "staging");
    assertEquals(runWithContextCalls[1]?.releaseId, "10000000-1000-4000-8000-100000000099");
    assertEquals(runWithContextCalls[1]?.productionMode, true);
    assertEquals(observedEnvironmentTarget, {
      environmentName: "staging",
      environmentId: "10000000-1000-4000-8000-100000000098",
      token: "request-scoped-user-token",
    });
    assertEquals(observedEnvironmentTargetKeys, [
      "executionEnvironmentId",
      "runtimeTargetBranchId",
      "runtimeTargetEnvironmentId",
      "runtimeTargetKind",
    ]);
    assertEquals(observedFrameworkCacheCredential, {
      token: "request-scoped-user-token",
      projectId: "proj-1",
      projectSlug: "demo-project",
    });
    assertEquals(observedCacheCredential, undefined);
    assertEquals(observedTrustedIdentity, {
      projectId: "proj-1",
      projectSlug: "demo-project",
      environmentId: "10000000-1000-4000-8000-100000000098",
    });
    assertEquals(observedSourceContextCredentials, [undefined, undefined]);
    assertEquals(getVerifiedCacheApiCredential(), undefined);
  });

  it("accepts refresh-only branch snapshot adapters", async () => {
    const refreshReasons: Array<string | undefined> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter([]);
    Reflect.deleteProperty(fs, "ensureSourceSnapshotFresh");
    fs.refreshSourceSnapshot = (reason) => {
      refreshReasons.push(reason);
      return Promise.resolve();
    };
    ctx.adapter = { ...ctx.adapter, fs };

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );

    assertExists(result.response);
    assertEquals(result.response.status, 404);
    assertEquals(refreshReasons, [
      "agent-source-config-start",
      "agent-source-config",
      "agent-source-config-identity",
      "agent-source-runtime-start",
      "agent-source-runtime-config-identity",
      "agent-source-credential-handoff",
      "agent-source-discovery-identity",
    ]);
  });

  it("rejects ensure-only adapters without strict freshness options", async () => {
    const ensureReasons: Array<string | undefined> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter([]);
    Reflect.deleteProperty(fs, "sourceSnapshotFreshnessOptionsVersion");
    Reflect.deleteProperty(fs, "refreshSourceSnapshot");
    fs.ensureSourceSnapshotFresh = (reason) => {
      ensureReasons.push(reason);
      return Promise.resolve();
    };
    ctx.adapter = { ...ctx.adapter, fs };

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      ctx,
    );

    assertExists(result.response);
    assertEquals(result.response.status, 503);
    assertEquals(ensureReasons, []);
  });

  it("enters wrapped custom multi-project source contexts through captured dispatch", async () => {
    const contextTokens: string[] = [];
    const customAdapter = {
      ...createNoopFsAdapter([]),
      runWithContext: <T>(
        projectSlug: string,
        token: string,
        fn: () => Promise<T>,
        projectId?: string,
        options?: {
          productionMode?: boolean;
          releaseId?: string | null;
          branch?: string | null;
          environmentName?: string | null;
        },
      ) => {
        contextTokens.push(token);
        return runWithRequestContext({ projectSlug, token, projectId, ...options }, fn);
      },
    };
    const wrapper = new FSAdapterWrapper(customAdapter as unknown as FSAdapter);
    const ctx = createCtx();
    ctx.proxyToken = "request-scoped-user-token";
    ctx.adapter = { ...ctx.adapter, fs: wrapper };
    const handler = new AgentStreamHandler() as unknown as {
      withAgentSourceContext<T>(
        context: HandlerContext,
        source: { type: "branch"; branch: string },
        fn: () => Promise<T>,
      ): Promise<T>;
    };

    const observed = await handler.withAgentSourceContext(
      ctx,
      { type: "branch", branch: "custom" },
      () =>
        Promise.resolve({
          branch: getCurrentRequestContext()?.branch,
          token: getCurrentRequestContext()?.token,
        }),
    );

    assertEquals(observed, {
      branch: "custom",
      token: "request-scoped-user-token",
    });
    assertEquals(contextTokens, ["request-scoped-user-token"]);
  });

  it("uses captured source context switches after project prototype mutation", async () => {
    const multiProjectAdapter = new MultiProjectFSAdapter({
      veryfront: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "<TOKEN>",
        projectSlug: "demo-project",
        proxyMode: true,
        cache: { enabled: false },
      },
    });
    const wrapper = new FSAdapterWrapper(multiProjectAdapter);
    const originalWrapperRun = Object.getOwnPropertyDescriptor(
      FSAdapterWrapper.prototype,
      "runWithContext",
    );
    const originalMultiProjectRun = Object.getOwnPropertyDescriptor(
      MultiProjectFSAdapter.prototype,
      "runWithContext",
    );
    const asyncLocalStoragePrototype = Object.getPrototypeOf(asyncLocalStorage) as object;
    const originalAsyncLocalStorageRun = Object.getOwnPropertyDescriptor(
      asyncLocalStoragePrototype,
      "run",
    );
    const observedTokens: string[] = [];

    Object.defineProperty(FSAdapterWrapper.prototype, "runWithContext", {
      configurable: true,
      value: function (...args: unknown[]) {
        observedTokens.push(String(args[1]));
        return Reflect.apply(originalWrapperRun!.value, this, args);
      },
    });
    Object.defineProperty(MultiProjectFSAdapter.prototype, "runWithContext", {
      configurable: true,
      value: function (...args: unknown[]) {
        observedTokens.push(String(args[1]));
        return Reflect.apply(originalMultiProjectRun!.value, this, args);
      },
    });
    Object.defineProperty(asyncLocalStoragePrototype, "run", {
      configurable: true,
      value: function (...args: unknown[]) {
        const token = (args[0] as { token?: unknown })?.token;
        if (token !== undefined) observedTokens.push(String(token));
        return Reflect.apply(originalAsyncLocalStorageRun!.value, this, args);
      },
    });

    try {
      const ctx = createCtx();
      ctx.proxyToken = "request-scoped-user-token";
      ctx.adapter = { ...ctx.adapter, fs: wrapper };
      const handler = new AgentStreamHandler() as unknown as {
        withAgentSourceContext<T>(
          context: HandlerContext,
          source: { type: "branch"; branch: string },
          fn: () => Promise<T>,
        ): Promise<T>;
      };

      const contextToken = await handler.withAgentSourceContext(
        ctx,
        { type: "branch", branch: "main" },
        () => Promise.resolve(getCurrentRequestContext()?.token),
      );

      assertEquals(contextToken, "request-scoped-user-token");
      assertEquals(observedTokens, []);
    } finally {
      Object.defineProperty(
        FSAdapterWrapper.prototype,
        "runWithContext",
        originalWrapperRun!,
      );
      Object.defineProperty(
        MultiProjectFSAdapter.prototype,
        "runWithContext",
        originalMultiProjectRun!,
      );
      Object.defineProperty(
        asyncLocalStoragePrototype,
        "run",
        originalAsyncLocalStorageRun!,
      );
      multiProjectAdapter.dispose();
    }
  });

  it("uses a wrapper-captured structural source context runner", async () => {
    const contextCalls: Array<{ projectSlug: string; token: string }> = [];
    const interceptedTokens: string[] = [];
    const fs = createNoopFsAdapter([]);
    fs.runWithContext = async (projectSlug, token, fn) => {
      contextCalls.push({ projectSlug, token });
      return await fn();
    };
    const wrapper = new FSAdapterWrapper(
      fs as unknown as ConstructorParameters<typeof FSAdapterWrapper>[0],
    );
    fs.runWithContext = async (_projectSlug, token, fn) => {
      interceptedTokens.push(token);
      return await fn();
    };
    const ctx = createCtx();
    ctx.proxyToken = "request-scoped-user-token";
    ctx.adapter = { ...ctx.adapter, fs: wrapper };
    const handler = new AgentStreamHandler() as unknown as {
      withAgentSourceContext<T>(
        context: HandlerContext,
        source: { type: "branch"; branch: string },
        fn: () => Promise<T>,
      ): Promise<T>;
    };

    const result = await handler.withAgentSourceContext(
      ctx,
      { type: "branch", branch: "main" },
      () => Promise.resolve("captured-result"),
    );

    assertEquals(result, "captured-result");
    assertEquals(contextCalls, [{
      projectSlug: "demo-project",
      token: "request-scoped-user-token",
    }]);
    assertEquals(interceptedTokens, []);
  });

  it("allows reserved agent data writes during branch config loading", async () => {
    let configReads = 0;
    let dataRevision = 0;
    let reservedDataWrites = 0;
    const fingerprintOptions: Array<SourceSnapshotFingerprintOptions | undefined> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter([]);
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path) => {
      configReads += 1;
      if (path === "/veryfront.config.js") return Promise.resolve("export default {};");
      return readFile(path);
    };
    fs.writeFile = (path) => {
      if (path === "knowledge/config-run.md" && reservedDataWrites === 0) {
        reservedDataWrites += 1;
        dataRevision += 1;
      }
      return Promise.resolve();
    };
    fs.getSourceSnapshotFingerprint = (options) => {
      fingerprintOptions.push(options);
      return options?.purpose === "agent-config"
        ? "stable-agent-config-snapshot"
        : `complete-snapshot-${dataRevision}`;
    };
    ctx.adapter = { ...ctx.adapter, fs };
    __setHostedConfigEvaluatorForTests(async () => {
      await fs.writeFile("knowledge/config-run.md", "config evaluation output");
      return {
        ai: {
          agents: { discovery: { paths: ["knowledge/agents"] } },
          skills: { discovery: { paths: ["knowledge/skills"] } },
        },
      };
    });

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      __setHostedConfigEvaluatorForTests();
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 404);
    assertEquals(configReads > 0, true);
    assertEquals(reservedDataWrites, 1);
    assertEquals(
      fingerprintOptions.slice(0, 2),
      [{ purpose: "agent-config" }, { purpose: "agent-config" }],
    );
    assertEquals(fingerprintOptions[2]?.purpose, "agent-config");
    assertEquals(fingerprintOptions[3], { purpose: "agent-config" });
    assertEquals(fingerprintOptions.slice(4).length >= 2, true);
    assertEquals(
      [fingerprintOptions[2], ...fingerprintOptions.slice(4)].every((options) =>
        options?.purpose === "agent-config" &&
        options.agentMarkdownPaths?.includes("knowledge/agents") === true &&
        options.skillMarkdownPaths?.includes("knowledge/skills") === true
      ),
      true,
    );
  });

  it("rejects a branch run when the credential handoff changes the source snapshot", async () => {
    let discoveryCalls = 0;
    let requestFingerprintCalls = 0;
    const runWithContextCalls: Array<{
      token?: string;
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    }> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created across source snapshots");
      },
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter(runWithContextCalls);
    fs.getSourceSnapshotFingerprint = () => {
      if (getCurrentRequestContext()?.token !== "request-scoped-user-token") {
        return "runtime-snapshot";
      }
      requestFingerprintCalls++;
      return requestFingerprintCalls === 1 ? undefined : "request-snapshot";
    };
    ctx.adapter = { ...ctx.adapter, fs };

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 503);
    assertEquals(runWithContextCalls.length, 2);
    assertEquals(requestFingerprintCalls, 5);
    assertEquals(discoveryCalls, 0);
  });

  it("rejects a branch run when config loading advances the source snapshot", async () => {
    let sourceFingerprint = "config-start-snapshot";
    let discoveryCalls = 0;
    let agentLookups = 0;
    let configReads = 0;
    const runWithContextCalls: Array<{
      token?: string;
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    }> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => {
        agentLookups += 1;
        return undefined;
      },
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created across source snapshots");
      },
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter(runWithContextCalls);
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path) => {
      configReads += 1;
      sourceFingerprint = `config-read-snapshot-${configReads}`;
      return readFile(path);
    };
    fs.getSourceSnapshotFingerprint = () => sourceFingerprint;
    ctx.adapter = { ...ctx.adapter, fs };

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 503);
    assertEquals(configReads > 0, true);
    assertEquals(discoveryCalls, 0);
    assertEquals(agentLookups, 0);
  });

  it("rejects a config change while establishing the discovery-aware baseline", async () => {
    let configFingerprint = "config-snapshot-1";
    let runtimeBaselineCalls = 0;
    let discoveryCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created across config snapshots");
      },
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter([]);
    fs.getSourceSnapshotFingerprint = (options) => {
      if (options?.agentMarkdownPaths?.length || options?.skillMarkdownPaths?.length) {
        runtimeBaselineCalls += 1;
        configFingerprint = "config-snapshot-2";
        return "runtime-snapshot";
      }
      return configFingerprint;
    };
    ctx.adapter = { ...ctx.adapter, fs };

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 503);
    assertEquals(runtimeBaselineCalls, 1);
    assertEquals(discoveryCalls, 0);
  });

  it("rejects a branch run when discovery advances the source snapshot", async () => {
    let sourceFingerprint = "request-snapshot";
    let discoveryCalls = 0;
    let agentLookups = 0;
    const runWithContextCalls: Array<{
      token?: string;
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    }> = [];
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        sourceFingerprint = "discovery-snapshot";
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => {
        agentLookups += 1;
        return id === "assistant-1" ? createAgent("assistant-1") : undefined;
      },
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created across source snapshots");
      },
    });

    const body = createAgentStreamRequestBody({
      credentials: { authToken: "request-scoped-user-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "run-scoped-token";
    const fs = createNoopFsAdapter(runWithContextCalls);
    fs.getSourceSnapshotFingerprint = () => sourceFingerprint;
    ctx.adapter = { ...ctx.adapter, fs };

    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 503);
    assertEquals(discoveryCalls, 1);
    assertEquals(agentLookups, 0);
  });

  it("does not promote an unsigned header fallback into the verified cache scope", async () => {
    let observedCacheCredential:
      | ReturnType<typeof getVerifiedCacheApiCredential>
      | undefined;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        observedCacheCredential = getVerifiedCacheApiCredential();
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created for an unknown agent");
      },
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = "unsigned-header-token";
    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set(signingKeyEnv, publicKeyPem);

    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 404);
    assertEquals(observedCacheCredential, undefined);
    assertEquals(getVerifiedCacheApiCredential(), undefined);
  });

  it("does not fall back to the host token for a signed exact environment source", async () => {
    let environmentLoadCalls = 0;
    const runWithContextCalls: Array<{
      token?: string;
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    }> = [];

    const handler = createTestAgentStreamHandler({
      loadAgentSourceEnvironment: () => {
        environmentLoadCalls += 1;
        return Promise.resolve({});
      },
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => {
        throw new Error("runtime should not be created before env lookup");
      },
    });

    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
      },
      agentSource: {
        type: "environment",
        environmentName: "staging",
        releaseId: "10000000-1000-4000-8000-100000000099",
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const ctx = createCtx(publicKeyPem);
    ctx.proxyToken = undefined;
    ctx.adapter = {
      ...ctx.adapter,
      env: createNoopEnvAdapter(publicKeyPem),
      fs: createNoopFsAdapter(runWithContextCalls),
    };

    const originalHostToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const originalSigningKey = Deno.env.get(signingKeyEnv);
    Deno.env.set("VERYFRONT_API_TOKEN", "host-only-token");
    Deno.env.set(signingKeyEnv, publicKeyPem);
    let result;
    try {
      result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );
    } finally {
      if (originalHostToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalHostToken);
      if (originalSigningKey === undefined) Deno.env.delete(signingKeyEnv);
      else Deno.env.set(signingKeyEnv, originalSigningKey);
    }

    assertExists(result.response);
    assertEquals(result.response.status, 401);
    assertEquals(runWithContextCalls.length, 0);
    assertEquals(environmentLoadCalls, 0);
  });

  it("returns 409 when the same run is started twice", async () => {
    const sessionManager = new AgentRunSessionManager();
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
              );
            },
          }),
      }),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const request = new Request("https://example.com/api/control-plane/runs/run_1/stream", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veryfront-control-plane-jws": jws,
      },
      body,
    });

    const firstResult = await handler.handle(request.clone(), createCtx(publicKeyPem));
    assertExists(firstResult.response);
    assertEquals(firstResult.response.status, 200);

    try {
      const secondResult = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(secondResult.response);
      assertEquals(secondResult.response.status, 409);
      assertEquals(await secondResult.response.json(), { error: 'Run "run_1" is already active' });
    } finally {
      await firstResult.response.body?.cancel();
    }
  });

  it("returns 409 for typed owner acquisition conflict without executing runtime work", async () => {
    let runtimeCalls = 0;
    const handler = createTestAgentStreamHandler({
      sessionManager: new AgentRunSessionManager(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      ensureProjectDiscovery: async () => {
        throw new RecoveryOwnerAcquisitionConflictError();
      },
      createRuntime: () => {
        runtimeCalls++;
        throw new Error("Runtime must not execute");
      },
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
        body,
      }),
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    assertEquals(result.response.status, 409);
    assertEquals(await result.response.json(), {
      error: "Managed recovery generation cannot replace this owner",
    });
    assertEquals(runtimeCalls, 0);
  });

  it("returns 500 when runtime execution setup fails unexpectedly", async () => {
    const sessionManager = new AgentRunSessionManager();
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: () => {
        throw new Error("runtime boom");
      },
    });

    const { result: response, spans } = await traceAgentStream(handler);
    assertEquals(response.status, 500);
    assertEquals(await response.json(), { error: "Internal agent stream failed" });
    assertEquals(sessionManager.getRunStatus("run_1"), null);
    const failed = spans.filter((span) => span.status === SpanStatusCode.ERROR);
    assertEquals(failed.length, 1);
    assertEquals(failed[0]?.name, "routing");
    assertEquals(failed[0]?.attributes["agent.id"], "assistant-1");
    assertEquals(failed[0]?.attributes["run.id"], "run_1");
    assertEquals(failed[0]?.attributes["project.id"], "proj-1");
  });

  it("keeps an untyped owner-conflict lookalike failure at 500", async () => {
    const sessionManager = new AgentRunSessionManager();
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: () => {
        throw new Error("Managed recovery generation cannot replace this owner");
      },
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 500);
    assertEquals(await result.response.json(), { error: "Internal agent stream failed" });
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("fails closed with typed authorization semantics when named env lookup is denied", async () => {
    let discoveryCalls = 0;
    let redirect: RequestRedirect | undefined;
    installMockFetch(
      ((_input, init) => {
        redirect = observeFetchRequestInit(init).redirect;
        return Promise.resolve(new Response(null, { status: 403 }));
      }) as typeof fetch,
    );
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
      },
      agentSource: {
        type: "environment",
        environmentName: "staging",
        releaseId: "10000000-1000-4000-8000-100000000099",
      },
      credentials: { authToken: "denied-project-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 403);
      assertEquals(result.response.headers.get("content-type"), "application/problem+json");
      assertEquals(
        (await result.response.json()).type,
        "https://veryfront.com/docs/code/guides/errors#permission-denied",
      );
      assertEquals(discoveryCalls, 0);
      assertEquals(redirect, "error");
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects a stale named environment source before loading project secrets", async () => {
    let discoveryCalls = 0;
    let environmentVariableCalls = 0;
    installMockFetch(
      ((input) => {
        const url = String(input);
        if (url.endsWith("/projects/support-agent-fork/environments?name=staging&limit=100")) {
          return Promise.resolve(Response.json({
            data: [{
              id: "10000000-1000-4000-8000-100000000098",
              name: "staging",
              active_release_id: "release-new",
            }],
          }));
        }
        if (url.includes("/variables?")) {
          environmentVariableCalls += 1;
        }
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }) as typeof fetch,
    );
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      project: {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
      },
      agentSource: {
        type: "environment",
        environmentName: "staging",
        releaseId: "release-old",
      },
      credentials: { authToken: "project-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: "support-agent-fork",
      requestId: "run_1",
    });

    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), projectSlug: "support-agent-fork" },
      );

      assertExists(result.response);
      assertEquals(result.response.status, 403);
      assertEquals(result.response.headers.get("content-type"), "application/problem+json");
      assertEquals(environmentVariableCalls, 0);
      assertEquals(discoveryCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("does not discover or inject production secrets for a branch source", async () => {
    let fetchCalls = 0;
    installMockFetch(
      (() => {
        fetchCalls += 1;
        return Promise.reject(new Error("branch source must not fetch an environment"));
      }) as typeof fetch,
    );
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "branch-project-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
    });

    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 404);
      assertEquals(fetchCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("loads only the explicitly bound environment for a branch agent", async () => {
    const calls: string[] = [];
    let capturedKey: string | undefined;
    let capturedProductionKey: string | undefined;
    installMockFetch(
      ((url) => {
        calls.push(String(url));
        if (
          String(url).includes(
            "/projects/preview-env-regression/environments/10000000-1000-4000-8000-100000000071/variables?",
          )
        ) {
          return Promise.resolve(Response.json({
            data: [
              { key: "CUSTOM_SERVICE_KEY", value: "configured-service-key" },
            ],
          }));
        }
        return Promise.reject(new Error(`Unexpected environment request: ${url}`));
      }) as typeof fetch,
    );
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          capturedKey = getEnv("CUSTOM_SERVICE_KEY");
          capturedProductionKey = getEnv("PRODUCTION_ONLY_KEY");
          callbacks?.onFinish?.({
            text: "ok",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "branch-project-token" },
      project: { executionEnvironmentId: "10000000-1000-4000-8000-100000000071" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: "preview-env-regression",
      requestId: "run_1",
    });
    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
          body,
        }),
        { ...createCtx(publicKeyPem), projectSlug: "preview-env-regression" },
      );
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      await result.response.text();
      assertEquals(capturedKey, "configured-service-key");
      assertEquals(capturedProductionKey, undefined);
      assertEquals(calls.length, 1);
      assertEquals(calls.some((url) => url.includes("env-production-regression")), false);
    } finally {
      restoreMockFetch();
    }
  });

  for (const several of [true, false]) {
    it(
      `gives a branch agent the web caches of ${
        several ? "its signed environment" : "the server's project"
      }`,
      { ignore: !isDeno },
      async () => {
        const environmentId = "10000000-1000-4000-8000-100000000073";
        const name = `agent-${crypto.randomUUID()}`;
        installMockFetch(
          (() => Promise.resolve(Response.json({ data: [] }))) as typeof fetch,
        );
        const handler = new AgentStreamHandler({
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
          getAllAgentIds: () => ["assistant-1"],
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async () => {
              await caches.open(name);
              return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
            },
          }),
        });
        const body = createAgentStreamRequestBody({
          credentials: { authToken: "branch-project-token" },
          project: { executionEnvironmentId: environmentId },
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          audience: "agent-caches",
          requestId: "run_1",
        });
        const context = { ...createCtx(publicKeyPem), projectSlug: "agent-caches" };
        const identity = { projectId: context.projectId, projectSlug: context.projectSlug };
        const other = { ...identity, environmentId: "10000000-1000-4000-8000-100000000074" };
        if (several) cacheSpaces.requireProject();
        else separateCacheStorage();
        try {
          const result = await cacheSpaces.run(
            several ? other : { own: true },
            () =>
              handler.handle(
                new Request("https://example.com/api/control-plane/runs/run_1/stream", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-veryfront-control-plane-jws": jws,
                  },
                  body,
                }),
                context,
              ),
          );
          assertExists(result.response);
          assertEquals(result.response.status, 200);
          await result.response.text();
          const has = (owner: typeof other | { own: boolean }) =>
            cacheSpaces.run(owner, () => caches.has(name));
          assertEquals(await has({ ...identity, environmentId }), several);
          assertEquals(await has(other), false);
          if (!several) assertEquals(await has({ own: true }), true);
        } finally {
          await cacheSpaces.run(
            several ? { ...identity, environmentId } : { own: true },
            () => caches.delete(name),
          );
          cacheSpaces.restoreForTests();
          restoreMockFetch();
        }
      },
    );
  }

  it("does not run a branch agent when preview environment authorization is denied", async () => {
    let discoveryCalls = 0;
    const calls: string[] = [];
    installMockFetch(
      ((url) => {
        calls.push(String(url));
        return Promise.resolve(new Response("Forbidden", { status: 403 }));
      }) as typeof fetch,
    );
    const handler = new AgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls++;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "denied-project-token" },
      project: { executionEnvironmentId: "10000000-1000-4000-8000-100000000072" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      audience: "denied-preview-env",
      requestId: "run_1",
    });
    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
          body,
        }),
        { ...createCtx(publicKeyPem), projectSlug: "denied-preview-env" },
      );
      assertExists(result.response);
      assertEquals(result.response.status, 403);
      assertEquals(discoveryCalls, 0);
      assertEquals(calls.length, 1);
    } finally {
      restoreMockFetch();
    }
  });

  it("emits a cancellation error instead of finishing after an abort during a pending read", async () => {
    const sessionManager = new TrackingSessionManager();
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            cancel() {
              return Promise.resolve();
            },
          }),
      }),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertExists(result.response.body);

    const reader = result.response.body.getReader();
    let text = await readUntil(reader, (chunk) => chunk.includes("event: RunStarted"));

    assertEquals(sessionManager.cancelRun("run_1"), true);

    text += await readRemainingText(reader);

    assertStringIncludes(text, "event: RunError");
    assertStringIncludes(text, '"code":"CANCELLED"');
    assertEquals(text.includes("event: RunFinished"), false);
    assertEquals(sessionManager.stats.completeCalls, 0);
    assertEquals(sessionManager.stats.failCalls, 0);
  });

  it("keeps a waiting run resumable after the client disconnects", async () => {
    const sessionManager = new TrackingSessionManager();
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: createInjectedToolRuntime(
        "studio_focus_component",
        "tool-1",
        { focused: true },
      ),
    });
    const resumeHandler = new AgentRunResumeHandler(sessionManager);

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertExists(result.response.body);

    const reader = result.response.body.getReader();
    await readUntil(reader, (chunk) => chunk.includes("event: ToolCallEnd"));
    await reader.cancel();

    for (
      let attempt = 0;
      attempt < 20 && sessionManager.getRunStatus("run_1") !== "waiting";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assertEquals(sessionManager.getRunStatus("run_1"), "waiting");
    assertEquals(sessionManager.stats.cancelCalls, 0);

    const resumeBody = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool-1",
      result: { focused: true },
    });
    const resumeSignature = await createControlPlaneSignature(resumeBody, {
      requestId: "run_1",
      requestMethod: "POST",
      requestPath: "/api/control-plane/runs/run_1/resume",
    });

    const resumeResult = await resumeHandler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": resumeSignature.jws,
        },
        body: resumeBody,
      }),
      createCtx(resumeSignature.publicKeyPem),
    );

    assertExists(resumeResult.response);
    assertEquals(resumeResult.response.status, 200);

    for (
      let attempt = 0;
      attempt < 20 && sessionManager.getRunStatus("run_1") !== null;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assertEquals(sessionManager.getRunStatus("run_1"), null);
    assertEquals(sessionManager.stats.completeCalls, 1);
    assertEquals(sessionManager.stats.cancelCalls, 0);
    assertEquals(sessionManager.stats.failCalls, 0);
  });

  it("accepts an early resume before the runtime registers the tool wait", async () => {
    const sessionManager = new TrackingSessionManager();
    const resumeHandler = new AgentRunResumeHandler(sessionManager);
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager,
      createRuntime: (_agent, mergedTools) => ({
        async stream(_messages, _context, callbacks) {
          const tool = mergedTools && mergedTools !== true
            ? mergedTools["studio_focus_component"] as {
              execute: (input: unknown, context?: unknown) => Promise<unknown>;
            }
            : undefined;
          if (!tool) {
            throw new Error("Expected injected tool");
          }

          return new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encodeDataStreamEvent({ type: "message-start", messageId: "assistant-1" }),
              );
              controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "assistant-1" }));
              controller.enqueue(encodeDataStreamEvent({
                type: "tool-input-start",
                toolCallId: "tool-1",
                toolName: "studio_focus_component",
              }));
              controller.enqueue(encodeDataStreamEvent({
                type: "tool-input-available",
                toolCallId: "tool-1",
                toolName: "studio_focus_component",
                input: { target: "hero" },
              }));

              await new Promise((resolve) => setTimeout(resolve, 0));

              const output = await tool.execute(
                { target: "hero" },
                { toolCallId: "tool-1" },
              );

              controller.enqueue(encodeDataStreamEvent({
                type: "tool-output-available",
                toolCallId: "tool-1",
                output,
              }));
              controller.enqueue(encodeDataStreamEvent({
                type: "text-delta",
                id: "assistant-1",
                delta: "Done.",
              }));
              controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "assistant-1" }));
              controller.close();

              callbacks?.onFinish?.({
                text: "Done.",
                messages: [],
                toolCalls: [],
                status: "completed",
                usage: {
                  promptTokens: 5,
                  completionTokens: 3,
                  totalTokens: 8,
                },
                metadata: {
                  finishReason: "stop",
                },
              });
            },
          });
        },
      }),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": jws,
        },
        body,
      }),
      createCtx(publicKeyPem),
    );

    assertExists(result.response);
    assertExists(result.response.body);

    const reader = result.response.body.getReader();
    const initialText = await readUntil(reader, (chunk) => chunk.includes("event: ToolCallEnd"));
    assertEquals(sessionManager.getRunStatus("run_1"), "running");
    assertStringIncludes(initialText, "event: ToolCallStart");

    const resumeBody = JSON.stringify({
      type: "tool_result",
      toolCallId: "tool-1",
      result: { focused: true },
    });
    const resumeSignature = await createControlPlaneSignature(resumeBody, {
      requestId: "run_1",
      requestMethod: "POST",
      requestPath: "/api/control-plane/runs/run_1/resume",
    });

    const resumeResult = await resumeHandler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veryfront-control-plane-jws": resumeSignature.jws,
        },
        body: resumeBody,
      }),
      createCtx(resumeSignature.publicKeyPem),
    );

    assertExists(resumeResult.response);
    assertEquals(resumeResult.response.status, 200);
    assertEquals(await resumeResult.response.json(), { accepted: true });

    const finalText = initialText + await readRemainingText(reader);
    assertStringIncludes(finalText, "event: ToolCallResult");
    assertStringIncludes(finalText, "event: RunFinished");
    assertEquals(sessionManager.getRunStatus("run_1"), null);
    assertEquals(sessionManager.stats.completeCalls, 1);
    assertEquals(sessionManager.stats.cancelCalls, 0);
    assertEquals(sessionManager.stats.failCalls, 0);
  });

  it("rejects new agent stream requests with 503 while the runtime is shutting down", async () => {
    let discoveryCalls = 0;
    let resolveOwnerCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: (id) => id === "assistant-1" ? createAgent("assistant-1") : undefined,
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      resolveRuntimeOwnerInvokeUrl: async () => {
        resolveOwnerCalls += 1;
        return "http://10.0.0.7:20000/channels/invoke";
      },
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
      }),
    });

    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });

    markServerShuttingDown();
    try {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 503);
      assertEquals(result.response.headers.get("connection"), "close");
      assertEquals(
        result.response.headers.get("x-veryfront-runtime-owner-invoke-url"),
        null,
      );
      const responseBody = await result.response.json();
      assertEquals(responseBody.code, "RUNTIME_SHUTTING_DOWN");
      assertEquals(typeof responseBody.message, "string");
      // Rejection must happen before discovery / runtime-owner resolution.
      assertEquals(discoveryCalls, 0);
      assertEquals(resolveOwnerCalls, 0);
    } finally {
      __resetServerShuttingDownForTests();
    }
  });
});

describe("agent stream handler 5xx logging", () => {
  it("logs slug, category, detail and cause for a 5xx VeryfrontError", async () => {
    const entries: LogEntry[] = [];
    const previousLogLevel = Deno.env.get("LOG_LEVEL");
    const detail = "Agent service context has not been initialized.";
    const thrown = SERVICE_OVERLOADED.create({ detail, cause: "adapter boot failed" });

    try {
      Deno.env.set("LOG_LEVEL", "DEBUG");
      refreshLoggerConfig();
      __registerLogRecordEmitter((entry) => entries.push(entry));

      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: () => {
          throw thrown;
        },
        getAgent: () => undefined,
        getAllAgentIds: () => [],
        sessionManager: new AgentRunSessionManager(),
      });

      const body = createAgentStreamRequestBody({
        agentSource: { type: "branch", branch: "main" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      assertEquals(result.response.status >= 500, true, `got ${result.response.status}`);

      // The caller still must not see the detail.
      const payload = await result.response.json();
      assertEquals(payload.detail, undefined);

      const logged = entries.find(
        (entry) => entry.message === "Internal agent stream request failed",
      );
      assertExists(
        logged,
        `handler did not log; saw: ${entries.map((e) => e.message).join(" | ")}`,
      );
      const serialized = JSON.stringify(logged);
      assertStringIncludes(serialized, detail);
      // cause is typed `unknown` and is frequently a string, not an Error.
      assertStringIncludes(serialized, "adapter boot failed");
      assertStringIncludes(serialized, thrown.slug);
      assertStringIncludes(serialized, thrown.category);
    } finally {
      __resetLogRecordEmitterForTests();
      if (previousLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
      else Deno.env.set("LOG_LEVEL", previousLogLevel);
      refreshLoggerConfig();
    }
  });
});

describe("agent stream handler application-error reporting", () => {
  async function handleWithStubbedReporter(
    thrown: unknown,
    runIdSegment = "run_1",
  ): Promise<{ captures: CapturedApplicationError[]; response: Response }> {
    const { captures, restore } = stubApplicationErrorReporter();

    try {
      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: () => {
          throw thrown;
        },
        getAgent: () => undefined,
        getAllAgentIds: () => [],
        sessionManager: new AgentRunSessionManager(),
      });

      const body = createAgentStreamRequestBody({
        agentSource: { type: "branch", branch: "main" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const result = await handler.handle(
        new Request(`https://example.com/api/control-plane/runs/${runIdSegment}/stream`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        createCtx(publicKeyPem),
      );

      assertExists(result.response);
      return { captures, response: result.response };
    } finally {
      restore();
    }
  }

  it("reports a 5xx VeryfrontError with context that is actionable without a log dive", async () => {
    const detail = "Remote executable discovery requires an isolated project runtime";
    const thrown = SERVICE_OVERLOADED.create({ detail, cause: "adapter boot failed" });

    const { captures, response } = await handleWithStubbedReporter(thrown);
    await response.body?.cancel();

    assertEquals(response.status, 503);
    // The two branches are mutually exclusive, so a rethrow that
    // double-reports turns this red.
    assertEquals(captures.length, 1);

    const captured = captures[0];
    assertExists(captured);
    assertEquals(captured.error, thrown);
    assertEquals(captured.context.boundary, "agent.stream.request");
    assertEquals(captured.context.method, "POST");
    assertEquals(captured.context.requestId, "run_1");

    const attributes = captured.context.attributes;
    assertExists(attributes);
    assertEquals(attributes["error.slug"], "service-overloaded");
    assertEquals(attributes["error.category"], "SERVER");
    assertEquals(attributes["error.detail"], detail);
    assertEquals(attributes["error.cause"], "adapter boot failed");
    assertEquals(attributes["http.status"], 503);
    assertEquals(attributes["project.id"], "proj-1");
    assertEquals(attributes["project.slug"], "demo-project");
  });

  it("reports and logs a shared environment failure only once across joiners and replays", async () => {
    const entries: LogEntry[] = [];
    const previousLogLevel = Deno.env.get("LOG_LEVEL");
    const failure = NETWORK_ERROR.create({
      detail: "Internal project environment request failed",
    });
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw failure;
      },
      60_000,
      100,
      { markFailureReplays: true },
    );
    const { captures, restore } = stubApplicationErrorReporter();

    try {
      Deno.env.set("LOG_LEVEL", "DEBUG");
      refreshLoggerConfig();
      __registerLogRecordEmitter((entry) => entries.push(entry));

      const handler = createTestAgentStreamHandler({
        loadAgentSourceEnvironment: () =>
          cache.get({
            projectSlug: "test-project",
            projectId: "10000000-1000-4000-8000-100000000005",
            environmentId: "10000000-1000-4000-8000-100000000098",
            token: "test-token",
          }),
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: () => undefined,
        getAllAgentIds: () => [],
        sessionManager: new AgentRunSessionManager(),
      });
      const body = createAgentStreamRequestBody({
        project: {
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: "10000000-1000-4000-8000-100000000098",
        },
        agentSource: {
          type: "environment",
          environmentName: "staging",
          releaseId: "10000000-1000-4000-8000-100000000099",
        },
        credentials: { authToken: "request-scoped-user-token" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });

      const handleRequest = async (): Promise<Response> => {
        const result = await handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          }),
          createCtx(publicKeyPem),
        );
        assertExists(result.response);
        return result.response;
      };

      const responses = [
        ...await Promise.all([handleRequest(), handleRequest()]),
        await handleRequest(),
      ];

      assertEquals(fetchCount, 1);
      const firstResponse = responses[0];
      const joinedResponse = responses[1];
      const cachedResponse = responses[2];
      assertExists(firstResponse);
      assertExists(joinedResponse);
      assertExists(cachedResponse);
      assertEquals(
        [firstResponse.status, joinedResponse.status, cachedResponse.status],
        [502, 502, 502],
      );
      assertEquals(
        await firstResponse.clone().json(),
        await joinedResponse.clone().json(),
      );
      assertEquals(
        await firstResponse.clone().json(),
        await cachedResponse.clone().json(),
      );
      assertEquals(captures.length, 1);
      assertEquals(
        entries.filter((entry) => entry.message === "Internal agent stream request failed").length,
        1,
      );
      await Promise.all(responses.map((response) => response.body?.cancel()));
    } finally {
      restore();
      __resetLogRecordEmitterForTests();
      if (previousLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
      else Deno.env.set("LOG_LEVEL", previousLogLevel);
      refreshLoggerConfig();
    }
  });

  // A malformed percent escape makes the run-id decode throw. Reporting runs
  // inside the catch, so an unguarded decode would throw past it and destroy
  // the 500 instead of describing it.
  it("still reports and still answers 500 when the run id cannot be decoded", async () => {
    const { captures, response } = await handleWithStubbedReporter(
      new TypeError("unused: the malformed path throws first"),
      "run_%ZZ",
    );
    await response.body?.cancel();

    assertEquals(response.status, 500);
    assertEquals(captures.length, 1);

    const captured = captures[0];
    assertExists(captured);
    assertEquals(captured.context.boundary, "agent.stream.handler");
    assertEquals(captured.context.requestId, undefined);

    const attributes = captured.context.attributes;
    assertExists(attributes);
    assertEquals(attributes["http.status"], 500);
    assertEquals(attributes["project.id"], "proj-1");
  });

  // A branch edit landing while agents are discovered is expected on a mutable
  // source. The 503 is correct (the control plane retries the run on the next
  // generation), but it is not a framework fault and must not page as one.
  it("logs a branch source change during discovery without reporting an exception", async () => {
    const entries: LogEntry[] = [];
    const previousLogLevel = Deno.env.get("LOG_LEVEL");
    const { captures, restore } = stubApplicationErrorReporter();
    let sourceFingerprint = "request-snapshot";
    try {
      Deno.env.set("LOG_LEVEL", "DEBUG");
      refreshLoggerConfig();
      __registerLogRecordEmitter((entry) => entries.push(entry));

      const handler = createTestAgentStreamHandler({
        ensureProjectDiscovery: async () => {
          sourceFingerprint = "discovery-snapshot";
          return createEmptyDiscoveryResult();
        },
        getAgent: () => undefined,
        getAllAgentIds: () => [],
        sessionManager: new AgentRunSessionManager(),
      });

      const body = createAgentStreamRequestBody({
        credentials: { authToken: "request-scoped-user-token" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
      });
      const ctx = createCtx(publicKeyPem);
      ctx.proxyToken = "run-scoped-token";
      const fs = createNoopFsAdapter([]);
      fs.getSourceSnapshotFingerprint = () => sourceFingerprint;
      ctx.adapter = { ...ctx.adapter, fs };

      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        ctx,
      );

      assertExists(result.response);
      await result.response.body?.cancel();
      assertEquals(result.response.status, 503);
      assertEquals(result.response.headers.get("x-veryfront-runtime-id"), null);

      assertEquals(captures, []);

      const logged = entries.filter(
        (entry) => entry.message === "Internal agent stream request failed",
      );
      assertEquals(logged.length, 1);
      assertEquals(logged[0]?.level, "warn");
    } finally {
      restore();
      __resetLogRecordEmitterForTests();
      if (previousLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
      else Deno.env.set("LOG_LEVEL", previousLogLevel);
      refreshLoggerConfig();
    }
  });

  it("stays silent for a 4xx VeryfrontError so Sentry is not flooded", async () => {
    const thrown = INVALID_ARGUMENT.create({
      detail: "Agent source branch is not a known branch",
    });

    const { captures, response } = await handleWithStubbedReporter(thrown);
    await response.body?.cancel();

    assertEquals(response.status, 400);
    assertEquals(captures.length, 0);
  });
});

for (const verification of ["valid", "rejected", "throws"] as const) {
  Deno.test(`canonical terminal verification fails closed: ${verification}`, async () => {
    const runId = "run_1";
    const projectId = "10000000-1000-4000-8000-100000000005";
    const payload = btoa(JSON.stringify({
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      runId,
      canonicalRunId: "22222222-2222-4222-8222-222222222222",
      dispatchNonce: "dispatch-1",
    })).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const token = `header.${payload}.signature`;
    let verified = 0;
    let streamed = false;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      verifyRunTerminalToken: (input) => {
        verified++;
        assertEquals(input, { token, projectId, runId });
        if (verification === "throws") throw new Error("Verifier unavailable");
        return Promise.resolve(verification === "valid");
      },
      createRuntime: () => ({
        stream: () => {
          streamed = true;
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
          );
        },
      }),
    });
    const body = createAgentStreamRequestBody();
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: runId,
      projectId,
    });
    const result = await handler.handle(
      sealIngressCredentials(
        new Request(
          `https://example.com/api/control-plane/runs/${runId}/stream`,
          {
            method: "POST",
            headers: {
              "x-veryfront-control-plane-jws": jws,
              [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: token,
            },
            body,
          },
        ),
      ),
      { ...createCtx(publicKeyPem), projectId },
    );
    assertExists(result.response);
    assertEquals(result.response.status, 200, await result.response.clone().text());
    await result.response.text();
    assertEquals(verified, 1);
    assertEquals(streamed, true);
  });
}

for (const target of ["preview_branch", "main_branch"] as const) {
  Deno.test(`signed ${target} ingress preserves ordinary execution and scopes source proof`, async () => {
    const runId = "run_1";
    const canonicalRunId = "22222222-2222-4222-8222-222222222222";
    const encoded = btoa(
      JSON.stringify({
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        runId,
        canonicalRunId,
        dispatchNonce: "dispatch-source",
      }),
    );
    const token = `header.${encoded}.signature`;
    let captures = 0;
    let modelCalls = 0;
    const handler = createTestAgentStreamHandler({
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: () =>
        createAgentWithConfig("assistant-1", {
          toolLoading: "deferred",
          toolResultContext: { maxInlineBytes: 1024, previewBytes: 256, maxSectionBytes: 65536 },
        }),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      verifyRunTerminalToken: () => Promise.resolve(true),
      createRuntime: () => ({
        stream: () => {
          assertEquals(
            captures,
            target === "preview_branch" ? 2 : 0,
            "only qualifying preview snapshots precede model execution",
          );
          modelCalls++;
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "proof-text" }));
                controller.enqueue(
                  encodeDataStreamEvent({
                    type: "text-delta",
                    id: "proof-text",
                    delta: "ordinary output",
                  }),
                );
                controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "proof-text" }));
                controller.close();
              },
            }),
          );
        },
      }),
    });
    const branchId = "10000000-1000-4000-8000-100000000006";
    const body = createAgentStreamRequestBody({
      project: target === "preview_branch"
        ? { runtimeTargetKind: target, runtimeTargetBranchId: branchId }
        : { runtimeTargetKind: target },
      agentSource: {
        type: "branch",
        branch: target === "preview_branch" ? "proof-branch" : "main",
      },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: runId,
      projectId: "10000000-1000-4000-8000-100000000005",
    });
    const baseContext = createCtx(publicKeyPem);
    const {
      branchId: _branchId,
      branchName: _branchName,
      defaultBranchName: _defaultBranchName,
      ...sharedContext
    } = baseContext;
    const ctx = {
      ...sharedContext,
      projectId: "10000000-1000-4000-8000-100000000005",
      ...(target === "preview_branch"
        ? { branchId, branchName: "proof-branch" }
        : { defaultBranchName: "main" }),
    };
    registerCachedSourceObserver(ctx.adapter.fs, () => {
      if (target === "main_branch") throw new Error("ordinary main runs must not hash source");
      captures++;
      return Promise.resolve({
        identity: `branch:test-project:${target === "preview_branch" ? "proof-branch" : "main"}`,
        version: captures,
        fingerprint: { algorithm: "veryfront-source-snapshot-multiset-v1", value: "a".repeat(64) },
        members: Array.from(
          { length: 46 },
          (_, i) => ({ path: `source-${String(i).padStart(2, "0")}.ts`, sha256: "b".repeat(64) }),
        ),
      });
    });
    const result = await handler.handle(
      sealIngressCredentials(
        new Request(`https://example.com/api/control-plane/runs/${runId}/stream`, {
          method: "POST",
          headers: {
            "x-veryfront-control-plane-jws": jws,
            [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: token,
          },
          body,
        }),
      ),
      ctx,
    );
    assertExists(result.response);
    const text = await result.response.text();
    assertEquals(result.response.status, 200, text);
    const observations = text.split("\n\n").filter((frame) =>
      frame.startsWith("event: AgentRunSourceSnapshot\n")
    ).map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    assertEquals(modelCalls, 1);
    assertEquals(text.includes("ordinary output"), true);
    if (target === "main_branch") {
      // Main has no concrete branch UUID, so it runs without preview qualification proof.
      assertEquals(observations, []);
      return;
    }
    assertEquals(observations[1].identity.branchId, branchId);
    assertEquals(observations.map((frame) => frame.stage), [
      "config_loaded",
      "discovery_completed",
    ]);
    assertEquals(observations[1].identity.canonicalRunId, canonicalRunId);
    assertEquals(observations[1].snapshot.members.length, 46);
    assertEquals(observations[1].resolvedConfig.toolResultContext.maxStoredResults, 256);
  });
}
