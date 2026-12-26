import {
  isCanonicalFileMutationTool,
  isRunEventWriterTool,
} from "#veryfront/tool/platform-tool-policy.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { terminalRoute } from "#veryfront/agent/conversation/terminal-route.ts";
import {
  bindTerminalRunResponseIdentity,
  currentRunToolDefinitions,
  hasCurrentTerminalRunCredentialAuthority,
  isTerminalRunToolName,
  RUN_TERMINAL_TOOL_CALL_ID_HEADER,
  terminalToolCallIdHeaderValue,
} from "#veryfront/agent/runtime/terminal-run-control.ts";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolExecutionContext,
} from "#veryfront/tool";
import {
  createPlatformRemoteMCPToolSourceFactoryWithTransport,
  MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES,
  shareRemoteMCPProtocolState,
} from "#veryfront/tool/remote-mcp.ts";
import { disposeRemoteToolSources } from "#veryfront/tool/remote-tool-source-owner.ts";
import {
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
} from "#veryfront/security/http/ingress-credentials.ts";

/**
 * Builds the platform MCP source for one control-plane run. The API-minted
 * terminal credential is attached only to finalize calls from the dispatched
 * run's own terminal control. When a file writer is bound to a run and project,
 * that run's own project calls, reads included, carry its event authority;
 * canonical file mutations always do. Delegates retain ordinary run-bound
 * authorization without inheriting terminal or event authority.
 */
export function createRunPlatformToolSource(
  config: RemoteMCPToolSourceConfig & { headers: Record<string, string> },
  terminal: { token: string; runId: string } | null,
  createSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource,
  fileWriter:
    | {
      readonly apiBaseUrl: string;
      readonly token: string;
      /** The verified run and project the writer authority was issued for. */
      readonly runId?: string;
      readonly projectId?: string;
    }
    | null = null,
): RemoteToolSource {
  const hostApi = resolveHostOwnedSourceApiBaseUrl();
  createSource ??= createPlatformRemoteMCPToolSourceFactoryWithTransport({
    trustedEndpoints: [`${hostApi}/mcp`],
    requestFetch: createVeryfrontApiOriginBoundOutboundFetch(hostApi),
  });
  // Only the ordinary source runs discovery; the credential-specialized
  // sources reuse the protocol and header annotations it records.
  // Ask the platform to bound each schema before the strict reader checks
  // the whole catalog. One oversized input would hide every run tool.
  const shared = shareRemoteMCPProtocolState({
    ...config,
    listMeta: {
      ...config.listMeta,
      "veryfront/max-tool-schema-bytes": MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES,
    },
  });
  const ordinary = createSource(shared);
  let mutationSource: RemoteToolSource | null = null;
  if (fileWriter) {
    const trustedApi = requireHostPrivateApiHttps(fileWriter.apiBaseUrl);
    if (config.endpoint !== `${trustedApi}/mcp`) {
      throw new TypeError(
        "Canonical mutation authority requires the trusted API MCP endpoint",
      );
    }
    mutationSource = createSource({
      ...shared,
      headers: { ...config.headers, [INGRESS_RUN_EVENT_TOKEN_HEADER]: fileWriter.token },
    });
  }
  const retainedMutationSource = mutationSource;
  // Project calls by the verified current run, reads included, carry its exact-run
  // event authority so that project mutations are accepted. Delegates, other runs
  // and other projects stay on the ordinary source, create_run keeps its own
  // admission route, and run event log tools stay runtime-only. Terminal tools
  // never take this route, with or without a terminal authority to send instead.
  const isCurrentRunProjectCall = (name: string, context: ToolExecutionContext | undefined) =>
    !!fileWriter?.runId && !!fileWriter.projectId &&
    context?.projectId === fileWriter.projectId && context.runId === fileWriter.runId &&
    hasCurrentTerminalRunCredentialAuthority(context) &&
    name !== "create_run" && name !== "veryfront__create_run" && !isRunEventWriterTool(name) &&
    !isTerminalRunToolName(name);
  const fileSource: RemoteToolSource = retainedMutationSource
    ? {
      id: ordinary.id,
      dispose: (context) => disposeRemoteToolSources([ordinary, retainedMutationSource], context),
      listTools: (context) => ordinary.listTools(context),
      executeTool: (name, args, context) =>
        isCanonicalFileMutationTool(name) || isCurrentRunProjectCall(name, context)
          ? retainedMutationSource.executeTool(name, args, context)
          : ordinary.executeTool(name, args, context),
    }
    : ordinary;
  if (!terminal) return fileSource;
  const terminalHeaders = {
    ...config.headers,
    [INGRESS_RUN_TERMINAL_TOKEN_HEADER]: terminal.token,
  };
  const terminalSource = createSource({
    ...shared,
    // The call id only names which call the API closes; the token is the authority.
    headers: async (context) => {
      const toolCallId = terminalToolCallIdHeaderValue(context);
      // The held credential and admitted call remain stable across a lost-response retry.
      const idempotencyKey = await computeHash(`${terminal.token}:${toolCallId ?? "finalize"}`);
      let canonicalRunId: string | undefined;
      try {
        canonicalRunId = terminalRoute(terminal.token, terminal.runId).id;
      } catch {
        // Malformed credentials cannot establish canonical response identity; the API rejects them.
      }
      if (canonicalRunId) bindTerminalRunResponseIdentity(context, canonicalRunId);
      return {
        ...terminalHeaders,
        "Idempotency-Key": idempotencyKey,
        ...(toolCallId ? { [RUN_TERMINAL_TOOL_CALL_ID_HEADER]: toolCallId } : {}),
      };
    },
  });
  return {
    id: ordinary.id,
    dispose: (context) =>
      disposeRemoteToolSources(
        retainedMutationSource
          ? [ordinary, retainedMutationSource, terminalSource]
          : [ordinary, terminalSource],
        context,
      ),
    listTools: async (context) => currentRunToolDefinitions(await ordinary.listTools(context)),
    executeTool: (name, args, context) =>
      isTerminalRunToolName(name) && context?.runId === terminal.runId &&
        hasCurrentTerminalRunCredentialAuthority(context)
        ? terminalSource.executeTool(name, args, context)
        : fileSource.executeTool(name, args, context),
  };
}
