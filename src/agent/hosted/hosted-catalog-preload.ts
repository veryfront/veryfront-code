import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolExecutionContext,
} from "#veryfront/tool";
import type { HostToolTraceRunner } from "#veryfront/tool/tracing.ts";
import {
  type AgentServiceMcpServerConfig,
  createAgentServiceRemoteMcpConfig,
} from "../service/mcp-server-config.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import { hostedPlatformDependencyCredential } from "./platform-dependency-credential.ts";
import { bindHostedToolRunAuthorization, createHostedApiDiscovery } from "./terminal-credential.ts";
import { hasHostedToolRunAuthorization } from "./tool-run-authorization.ts";

const profileName = "veryfront__get_tool_access_profile";

/** Start ordinary discovery. Assembly still owns profile validation, freshness and policy. */
export function preloadHostedCatalog(input: {
  request: ParsedHostedChatRequest;
  branchId?: string | null;
  server: AgentServiceMcpServerConfig | undefined;
  apiMcpUrl: string;
  factory: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  signal: AbortSignal;
  trace: HostToolTraceRunner;
}) {
  const { request, server, factory, apiMcpUrl } = input;
  const { projectId, authToken } = request;
  const runId = request.durableRootRun?.runId;
  if (!projectId || !runId || server?.kind !== "veryfront-api") return;
  // Use the same private admission check as the eventual runtime. Never
  // infer a binding from the presence of a durable descriptor alone.
  const scope = { projectId, runId };
  bindHostedToolRunAuthorization(scope, request);
  if (!hasHostedToolRunAuthorization(scope, scope)) return;

  input.signal.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, input.signal]);
  const credential = () => hostedPlatformDependencyCredential(request);
  const initialToken = credential();
  const config = createAgentServiceRemoteMcpConfig({
    server,
    apiMcpUrl,
    authToken,
    getProjectId: () => projectId,
  })!;
  // After handoff use the runtime's live endpoint, including after a project switch.
  let endpoint = config.endpoint;
  const discovery = createHostedApiDiscovery(
    {
      ...config,
      endpoint: (context) => typeof endpoint === "function" ? endpoint(context) : endpoint,
    },
    server,
    factory,
    credential,
  );
  const source = discovery.ordinary;
  const discoveryContext = () => ({
    ...scope,
    runIdBindsToolAuthorization: true,
    ...signalFields(signal),
  });
  async function fetchCatalog() {
    return await input.trace(
      "chat.preloadRemoteCatalog",
      () => source.listTools(discoveryContext()),
    );
  }
  async function fetchProfile() {
    return await input.trace(
      "chat.preloadToolAccessProfile",
      () => source.executeTool(profileName, { project_reference: projectId }, discoveryContext()),
    );
  }
  let pending: ReturnType<typeof fetchCatalog> | undefined = fetchCatalog();
  let profile: Promise<unknown> | undefined = fetchProfile();
  let listingContext: ToolExecutionContext | undefined;
  // Steering or model resolution can fail before assembly consumes either result.
  const settled = Promise.allSettled([pending, profile]).then(() => undefined);
  let attached = false;
  let disposed = false;

  async function cancelDiscovery() {
    pending = undefined;
    profile = undefined;
    controller.abort();
    await settled;
  }

  async function dispose(context?: ToolExecutionContext) {
    if (disposed) return;
    disposed = true;
    if (pending || profile) await cancelDiscovery();
    await source.dispose?.(context);
  }

  function matchesScope(context: ToolExecutionContext) {
    return context.projectId === projectId && context.runId === runId &&
      context.runIdBindsToolAuthorization === true && !("authToken" in context) &&
      !context.branch && initialToken === credential();
  }

  async function listTools(context?: ToolExecutionContext) {
    // Drop the transport result on the first read. The run cache owns all
    // subsequent reuse and invalidation, including refreshes in this project.
    const first = pending;
    if (first) {
      if (context && matchesScope(context)) {
        pending = undefined;
        listingContext = context;
        try {
          const definitions = await first;
          signal.throwIfAborted();
          if (matchesScope(context)) return definitions;
        } finally {
          listingContext = undefined;
        }
      } else {
        await cancelDiscovery();
      }
    }
    return await source.listTools(context);
  }

  // The API wrapper requests the profile with the first listing's context.
  // A refresh, alternate operation or credential change must reach the live source.
  const executeTool: RemoteToolSource["executeTool"] = async (name, args, context) => {
    if (
      profile && context && context === listingContext && name === profileName &&
      args.project_reference === projectId && Object.keys(args).length === 1 &&
      matchesScope(context)
    ) {
      const first = profile;
      profile = undefined;
      const result = await first;
      signal.throwIfAborted();
      if (matchesScope(context)) return result;
    }
    return await source.executeTool(name, args, context);
  };

  return {
    take(
      options: {
        projectId?: string | null;
        runId?: string;
        authToken: string;
        branchId?: string | null;
      },
      url: string,
      createSource: typeof factory,
      actual: RemoteMCPToolSourceConfig,
      target: AgentServiceMcpServerConfig,
    ) {
      if (
        attached || disposed || target.kind !== "veryfront-api" || server.id !== target.id ||
        url !== apiMcpUrl || createSource !== factory || options.projectId !== projectId ||
        options.runId !== runId || options.authToken !== authToken ||
        options.branchId !== input.branchId || !hasHostedToolRunAuthorization(options, scope) ||
        initialToken !== credential()
      ) return;
      attached = true;
      endpoint = actual.endpoint;
      return {
        ...discovery,
        ordinary: {
          id: source.id,
          dispose,
          listTools,
          executeTool,
        } satisfies RemoteToolSource,
      };
    },
    // A variant factory can throw after take(), before the runtime owns
    // the source. Disposal is idempotent if assembly already released it.
    abandon: dispose,
    async finish() {
      if (!attached) await dispose();
      else if (pending || profile) await cancelDiscovery();
    },
  };
}
