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

/** Start just the ordinary API listing. Assembly still owns policy, profile and validation. */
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
  async function fetchCatalog() {
    return await input.trace(
      "chat.preloadRemoteCatalog",
      () =>
        source.listTools({
          ...scope,
          runIdBindsToolAuthorization: true,
          ...signalFields(signal),
        }),
    );
  }
  let pending: ReturnType<typeof fetchCatalog> | undefined = fetchCatalog();
  // Steering or model resolution can fail before assembly consumes the result.
  const settled = pending.then(() => undefined, () => undefined);
  let attached = false;
  let disposed = false;

  async function cancelListing() {
    pending = undefined;
    controller.abort();
    await settled;
  }

  async function dispose(context?: ToolExecutionContext) {
    if (disposed) return;
    disposed = true;
    if (pending) await cancelListing();
    await source.dispose?.(context);
  }

  async function listTools(context?: ToolExecutionContext) {
    // Drop the transport result on the first read. The run cache owns all
    // subsequent reuse and invalidation, including refreshes in this project.
    const first = pending;
    if (first) {
      if (
        context?.projectId === projectId && context.runId === runId &&
        context.runIdBindsToolAuthorization === true && !("authToken" in context) &&
        !context.branch && initialToken === credential()
      ) {
        pending = undefined;
        const definitions = await first;
        signal.throwIfAborted();
        if (initialToken === credential()) return definitions;
      } else {
        await cancelListing();
      }
    }
    return await source.listTools(context);
  }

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
          executeTool: (name, args, context) => source.executeTool(name, args, context),
        } satisfies RemoteToolSource,
      };
    },
    // A variant factory can throw after take(), before the runtime owns
    // the source. Disposal is idempotent if assembly already released it.
    abandon: dispose,
    async finish() {
      if (!attached) await dispose();
      else if (pending) await cancelListing();
    },
  };
}
