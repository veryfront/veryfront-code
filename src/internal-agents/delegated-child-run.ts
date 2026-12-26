import type { createConnectedLocalPlatformTools } from "#veryfront/agent/ag-ui/connected-local-platform-tools.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { createLivePlatformMcpSource } from "#veryfront/agent/platform-mcp-tool-source.ts";
import {
  bindRemoteToolSourceToProject,
  delegatedRuntimeRemoteToolSources,
  VERYFRONT_API_MCP_SOURCE_ID,
} from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { runWithExactRuntimeRemoteToolSources } from "#veryfront/agent/runtime/remote-tool-source-context.ts";
import { createProjectScopedMcpUrl } from "#veryfront/agent/service/project-scoped-mcp-url.ts";
import { createPlatformRemoteMCPToolSourceFactoryWithTransport } from "#veryfront/tool/remote-mcp.ts";
import { instrumentConversationRunFetch } from "#veryfront/agent/conversation/durable.ts";
import {
  acceptWorkflowInheritedRunAdmission,
  hostedInheritedInferenceModelResolver,
  hostedInheritedInvocationCredentialReader,
  hostedTerminalToolSourceFactory,
  RUN_TERMINAL_TOKEN_HEADER,
} from "#veryfront/agent/hosted/terminal-credential.ts";
import {
  readInheritedLocalChildResult,
  runInheritedLocalAgent,
} from "#veryfront/agent/composition/inherited-local-agent.ts";
import {
  type LocalChildInvocation,
  type LocalChildResult,
  toolCallDeclaresAgent,
  withLocalChildExecution,
  withoutAutomaticRuntimeStreamObservation,
} from "#veryfront/agent/composition/local-child-execution.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

const stringify = JSON.stringify;
const ADMISSION_TIMEOUT_MS = 15_000;
const TOOL_START_WAIT_MS = 10_000;
const TOOL_START_RETRY_MAX_DELAY_MS = 1_000;

/** Resolve after `ms`, or reject as soon as `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** Host-verified binding a run needs before a delegated agent can run as its child. */
export interface DelegatedChildRunAuthority {
  /** Run API origin: child run admission, events, heartbeats and finalization. */
  apiUrl: string;
  /** Origin the child run's model calls go to. */
  inferenceApiUrl: string;
  /** How long an admission waits for the API to record the delegating tool call. */
  toolStartWaitMs?: number;
  projectId: string;
  /** Canonical id of the run that delegates. */
  parentRunId: string;
  authToken: string;
  terminalToken: string;
  fetch?: typeof globalThis.fetch;
}

export interface DelegatedChildRunScope {
  /** Run the delegating agent so that its delegate calls execute as child runs. */
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** End the scope; later delegate calls are refused. */
  close(): void;
}

/** Each admitted child owns its MCP sessions, including nested delegates. */
function delegatedPlatformTools(
  apiUrl: string,
  transport: typeof fetch,
): Pick<ReturnType<typeof createConnectedLocalPlatformTools>, "run" | "revoke"> {
  const cleanups = createPrivateWeakStore<object, () => Promise<void>>();
  const endpoint = `${apiUrl}/mcp`;
  const createSource = createPlatformRemoteMCPToolSourceFactoryWithTransport({
    trustedEndpoints: [endpoint],
    requestFetch: transport,
  });
  return {
    async run({ owner, scope, canonicalRunId, signal }, operation) {
      const readToken = "runId" in owner
        ? hostedInheritedInvocationCredentialReader(owner)
        : undefined;
      if (!readToken) throw new Error("Inherited child invocation authority is required");
      let active = true;
      const factory = hostedTerminalToolSourceFactory(owner, endpoint, createSource, () => {
        if (!active) throw new Error("Delegated agent run has ended");
        signal.throwIfAborted();
        return readToken();
      });
      const raw = factory({
        id: VERYFRONT_API_MCP_SOURCE_ID,
        endpoint: createProjectScopedMcpUrl(endpoint, scope.projectId),
      }, { kind: "veryfront-api" });
      cleanups.set(owner, async () => {
        active = false;
        await raw.dispose?.();
      });
      const source = bindRemoteToolSourceToProject(
        createLivePlatformMcpSource(raw, {
          runId: canonicalRunId,
          runIdBindsToolAuthorization: true,
        }),
        scope.projectId,
      );
      return await runWithExactRuntimeRemoteToolSources(
        delegatedRuntimeRemoteToolSources(source),
        operation,
      );
    },
    async revoke(owner) {
      await cleanups.get(owner)?.();
    },
  };
}

/**
 * Bind a run's delegate calls to child runs of their own.
 *
 * Each delegate call is admitted as a child of the delegating run and the
 * delegated agent executes as that child, with the child's model access. A call
 * that cannot be admitted fails; it never runs inside the delegating run.
 */
export function createDelegatedChildRunScope(
  authority: DelegatedChildRunAuthority | undefined,
  signal: AbortSignal,
): DelegatedChildRunScope {
  const lifetime = new AbortController();
  // Delegated work ends with the run or with its scope, whichever ends first.
  const active = AbortSignal.any([signal, lifetime.signal]);
  const admittedTools = new Map<string, { name: string; input: unknown }>();
  const executions = new Map<string, Promise<LocalChildResult>>();
  // The run's credentials leave only for the bound API origin and never follow a redirect.
  const send = authority
    ? instrumentConversationRunFetch(
      authority.fetch ?? createVeryfrontApiOriginBoundOutboundFetch(authority.apiUrl),
    )
    : undefined;

  const runChild = async (
    binding: DelegatedChildRunAuthority,
    transport: typeof globalThis.fetch,
    toolCallId: string,
    invocation: LocalChildInvocation,
    onAdmitted: () => void,
  ): Promise<LocalChildResult> => {
    const idempotencyKey = `inherited:${await computeHash(
      `${binding.parentRunId}:${toolCallId}`,
    )}`;
    const admit = () =>
      transport(`${binding.apiUrl}/runs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${binding.authToken}`,
          "Content-Type": "application/json",
          Accept: "application/vnd.veryfront.inherited-run+json",
          "Idempotency-Key": idempotencyKey,
          "X-Veryfront-Run-Execution-Mode": "inherited",
          [RUN_TERMINAL_TOKEN_HEADER]: binding.terminalToken,
        },
        body: stringify({
          project_id: binding.projectId,
          target: { type: "agent", id: invocation.agentId },
          parent_run_id: binding.parentRunId,
          tool_call_id: toolCallId,
          input: { text: invocation.input },
        }),
        signal: AbortSignal.any([active, AbortSignal.timeout(ADMISSION_TIMEOUT_MS)]),
      });
    // The API admits a child only after it recorded the delegating tool call, and
    // that record can still be on its way from this run's stream. A conflict is
    // therefore repeated, under the same idempotency key, until the wait ends;
    // the last answer then decides, so an unrecorded call stays refused.
    const waitEndsAt = Date.now() + (binding.toolStartWaitMs ?? TOOL_START_WAIT_MS);
    let response = await admit();
    for (let retryDelay = 50; response.status === 409; retryDelay *= 2) {
      const remaining = waitEndsAt - Date.now();
      if (remaining <= 0) break;
      await response.body?.cancel();
      await delay(Math.min(retryDelay, TOOL_START_RETRY_MAX_DELAY_MS, remaining), active);
      response = await admit();
    }
    const child = await acceptWorkflowInheritedRunAdmission(response, {
      inheritedToken: binding.authToken,
      projectId: binding.projectId,
      parentRunId: binding.parentRunId,
      agentId: invocation.agentId,
      apiUrl: binding.apiUrl,
      fetch: transport,
    });
    onAdmitted();
    const result = await runInheritedLocalAgent(
      child,
      {
        projectId: binding.projectId,
        apiUrl: binding.apiUrl,
        // Runs below this child keep the same model call origin.
        inferenceApiUrl: binding.inferenceApiUrl,
        fetch: transport,
      },
      async (childSignal, onEvent) => {
        if ("terminalReceipt" in child) {
          throw ORCHESTRATION_ERROR.create({ detail: "Delegated agent run already finished" });
        }
        const resolveModelRuntime = hostedInheritedInferenceModelResolver(child, {
          signal: childSignal,
          inferenceApiBaseUrl: binding.inferenceApiUrl,
        });
        if (!resolveModelRuntime) {
          throw ORCHESTRATION_ERROR.create({
            detail: "Delegated agent run has no model access of its own",
          });
        }
        const output = await invocation.execute({
          signal: childSignal,
          runId: child.runId,
          onEvent,
          resolveModelRuntime,
        });
        return { success: output.status !== "error", output, executionTime: 0 };
      },
      active,
      false,
      false,
      { tools: delegatedPlatformTools(binding.apiUrl, transport), agentId: invocation.agentId },
    );
    if (!result.success) throw new Error(result.error ?? "Delegated agent failed");
    return "terminalReceipt" in child && child.terminalReceipt.outputFormat === "text-data-v1"
      ? result.output as LocalChildResult
      : readInheritedLocalChildResult(result.output);
  };

  const execute = async (invocation: LocalChildInvocation): Promise<LocalChildResult> => {
    active.throwIfAborted();
    if (!authority || !send) {
      throw ORCHESTRATION_ERROR.create({
        detail: "This run cannot start a delegated agent run",
      });
    }
    const toolCallId = invocation.context?.toolCallId;
    const admitted = toolCallId ? admittedTools.get(toolCallId) : undefined;
    if (
      !toolCallId || !admitted || admitted.name !== invocation.toolName ||
      !toolCallDeclaresAgent(admitted.name, admitted.input, invocation.agentId)
    ) {
      throw ORCHESTRATION_ERROR.create({
        detail: "Delegated agent has no matching tool call",
      });
    }
    const previous = executions.get(toolCallId);
    if (previous !== undefined) return await previous;
    let admissionAccepted = false;
    const execution = runChild(authority, send, toolCallId, invocation, () => {
      admissionAccepted = true;
    }).finally(() => {
      // A refused admission may be retried; an admitted child runs at most once.
      if (!admissionAccepted && executions.get(toolCallId) === execution) {
        executions.delete(toolCallId);
      }
    });
    executions.set(toolCallId, execution);
    return await execution;
  };

  return {
    run: (operation) =>
      withLocalChildExecution(
        execute,
        // The delegating run persists its own stream, so nothing mirrors it here:
        // the observer exists only so that tool calls are admitted to this scope.
        () => withoutAutomaticRuntimeStreamObservation(operation),
        async () => {},
        (id, name, input) => {
          admittedTools.set(id, { name, input });
          return Promise.resolve();
        },
        undefined,
        lifetime.signal,
      ),
    close: () => lifetime.abort(),
  };
}
