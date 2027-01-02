/**
 * Integration calls that the code of a tool makes from a project worker.
 *
 * The worker names a tool and its arguments. Everything else comes from the
 * call the server started: the credential, the run, the agent and the approval.
 * The API binds the call to that run and applies the run's own tool list.
 *
 * @module agent/hosted/worker-agent-integrations
 */

import {
  INVALID_ARGUMENT,
  isVeryfrontError,
  NOT_SUPPORTED,
  PERMISSION_DENIED,
  PROJECT_EXECUTION_LIMIT_EXCEEDED,
  PROJECT_WORKER_RESTARTED,
} from "#veryfront/errors";
import {
  createEndedToolError,
  getRemoteIntegrationToolDiscovery,
  type IntegrationCallObserver,
  isStepTimeout,
  type RemoteIntegrationToolDiscoveryResult,
  runObservedIntegrationTool,
} from "#veryfront/integrations/remote-tools.ts";
import {
  isIntegrationToolAllowedBySourcePolicy,
  parseIntegrationToolIdentity,
} from "#veryfront/integrations/source-policy.ts";
import { requireActiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import {
  isWorkflowToolStepContext,
  markWorkflowToolStepContext,
} from "#veryfront/tool/workflow-step-context.ts";
import { eitherSignal, readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { createAgentHostService } from "./worker-agent-host-service.ts";
import { requireRunContext } from "./worker-run-credential.ts";
import {
  AGENT_INTEGRATION_CALL_SERVICE,
  AGENT_INTEGRATION_CANCEL_SERVICE,
  AGENT_INTEGRATION_LIST_SERVICE,
  getWorkerIntegrationCallSchema,
  getWorkerIntegrationRequestIdSchema,
} from "./worker-agent-work-protocol.ts";

/** One running tool call, as the server knows it. */
interface IntegrationCaller {
  readonly toolId: string;
  /** The names the tool declares in `delegatedIntegrationTools`. */
  readonly declared: readonly string[];
  /** A direct test of a tool, which reaches nothing outside the project. */
  readonly offline: boolean;
}

const LIST_UNAVAILABLE: RemoteIntegrationToolDiscoveryResult = {
  status: "unavailable",
  reason: "request_failed",
};

/** The identity of a call, named field by field from the server's own context. */
function createCallContext(
  context: ToolExecutionContext | undefined,
  signal: AbortSignal | undefined,
): ToolExecutionContext {
  const { authToken, projectSlug, runId, runIdBindsToolAuthorization, agentId } = requireRunContext(
    context,
  );
  const call: ToolExecutionContext = {
    authToken,
    projectSlug,
    runId,
    runIdBindsToolAuthorization,
    agentId,
    ...signalFields(signal),
  };
  // A refused call of a workflow step throws, so that the step fails and is not repeated.
  return context && isWorkflowToolStepContext(context) ? markWorkflowToolStepContext(call) : call;
}

function isAllowedBySource(name: string): boolean {
  return isIntegrationToolAllowedBySourcePolicy(name, requireActiveSourceIntegrationPolicy());
}

function assertAdmitted({ toolId, declared, offline }: IntegrationCaller, name: string): void {
  if (offline) {
    throw NOT_SUPPORTED.create({ detail: "Integration tools are not available in a tool test" });
  }
  if (!declared.includes(name)) {
    throw PERMISSION_DENIED.create({
      detail: `Tool "${toolId}" cannot call "${name}". Add the name to its ` +
        "delegatedIntegrationTools setting",
    });
  }
  if (!isAllowedBySource(name)) {
    throw PERMISSION_DENIED.create({
      detail: `Tool "${name}" is not allowed by the source integration policy`,
    });
  }
}

async function listIntegrationTools(
  { declared, offline }: IntegrationCaller,
  context: ToolExecutionContext | undefined,
  signal: AbortSignal | undefined,
): Promise<RemoteIntegrationToolDiscoveryResult> {
  if (offline || declared.length === 0) return LIST_UNAVAILABLE;
  const discovery = await getRemoteIntegrationToolDiscovery(createCallContext(context, signal));
  if (discovery.status !== "ok") return discovery;
  return {
    status: "ok",
    tools: discovery.tools.filter(({ name }) => declared.includes(name) && isAllowedBySource(name)),
  };
}

/** The calls that one tool call sent, so that nothing repeats a call that may have run. */
function createSentCalls(context: ToolExecutionContext | undefined) {
  const sent = new Set<{ name: string }>();
  const unanswered = new Set<{ name: string }>();
  return {
    async send<T>(
      name: string,
      toolCall: AbortSignal,
      work: (observer: IntegrationCallObserver) => Promise<T>,
    ): Promise<T> {
      const call = { name };
      const forget = () => {
        sent.delete(call);
        unanswered.delete(call);
      };
      try {
        return await work({
          onDispatched: () => {
            sent.add(call);
            unanswered.add(call);
          },
          onRefused: forget,
        });
      } finally {
        // Once the tool call has ended, its process no longer receives the answer.
        if (!toolCall.aborted && !readSignal(context)?.aborted) unanswered.delete(call);
      }
    },
    /** A call whose answer the process did not get, or may not have used before it stopped. */
    findUnanswered(processStopped: boolean): string | undefined {
      const [call] = processStopped ? sent : unanswered;
      return call?.name;
    },
  };
}

/** Whether the process gave no answer: it stopped, or ran out of its time or memory. */
function isProcessStopped(error: unknown): boolean {
  return isVeryfrontError(error) &&
    (error.slug === PROJECT_WORKER_RESTARTED.slug ||
      error.slug === PROJECT_EXECUTION_LIMIT_EXCEEDED.slug);
}

/** Requests of one tool call that may be open or cancelled ahead of their start. */
const MAX_INTEGRATION_REQUESTS = 10_000;

/** Runs the requests of one tool call, each until it settles, is cancelled or the call ends. */
function createRequests(context: ToolExecutionContext | undefined) {
  // A cancel may arrive before the request it is for.
  const requests = new Map<string, AbortController>();
  const controllerOf = (id: string): AbortController => {
    const known = requests.get(id);
    if (known) return known;
    if (requests.size >= MAX_INTEGRATION_REQUESTS) {
      throw INVALID_ARGUMENT.create({ detail: "Too many integration requests" });
    }
    const controller = new AbortController();
    requests.set(id, controller);
    return controller;
  };
  return {
    async run<T>(
      id: string,
      toolCall: AbortSignal,
      work: (signal: AbortSignal | undefined) => Promise<T>,
    ): Promise<T> {
      const cancelled = controllerOf(id).signal;
      try {
        // The tool call's signal ends with that call; the context's ends with the run.
        const signal = eitherSignal(eitherSignal(toolCall, cancelled), readSignal(context));
        signal?.throwIfAborted();
        return await work(signal);
      } finally {
        requests.delete(id);
      }
    },
    cancel: (id: string) => controllerOf(id).abort(),
  };
}

function readRequestId(payload: unknown): string {
  const request = getWorkerIntegrationRequestIdSchema().safeParse(payload);
  if (!request.success) throw INVALID_ARGUMENT.create({ detail: "Invalid integration request" });
  return request.data.id;
}

/**
 * The integration calls of one tool call. Create them inside that call: they
 * act with its run credential and its approval, and end with it.
 */
export function createToolIntegrations(
  context: ToolExecutionContext | undefined,
  caller: IntegrationCaller,
) {
  const requests = createRequests(context);
  const sentCalls = createSentCalls(context);
  const services: WorkerHostServices = {
    [AGENT_INTEGRATION_CALL_SERVICE]: createAgentHostService(async (payload, toolCall) => {
      const call = getWorkerIntegrationCallSchema().safeParse(payload);
      if (!call.success) throw INVALID_ARGUMENT.create({ detail: "Invalid integration call" });
      const { id, name, input } = call.data;
      return await requests.run(id, toolCall, async (signal) => {
        assertAdmitted(caller, name);
        const callContext = createCallContext(context, signal);
        // Sent once. A call that fails on the way may have run, so nothing here repeats it.
        return await sentCalls.send(
          name,
          toolCall,
          (observer) => runObservedIntegrationTool(name, input, callContext, observer),
        );
      });
    }),
    [AGENT_INTEGRATION_LIST_SERVICE]: createAgentHostService((payload, toolCall) =>
      requests.run(
        readRequestId(payload),
        toolCall,
        (signal) => listIntegrationTools(caller, context, signal),
      )
    ),
    [AGENT_INTEGRATION_CANCEL_SERVICE]: createAgentHostService((payload) => {
      requests.cancel(readRequestId(payload));
      return Promise.resolve(null);
    }),
  };
  return {
    services,
    /**
     * The error to report for a tool call that failed with `error`. When the tool ended
     * before it could act on the answer to a call it sent, the error says that the call may
     * have run.
     */
    async describeFailure(error: unknown): Promise<unknown> {
      const signal = readSignal(context);
      const timedOut = context !== undefined && isWorkflowToolStepContext(context) &&
        isStepTimeout(signal);
      // A cancelled run keeps its reason.
      if (signal?.aborted && !timedOut) return error;
      const name = sentCalls.findUnanswered(isProcessStopped(error));
      const identity = name === undefined ? null : parseIntegrationToolIdentity(name);
      if (!identity) return error;
      const ended = timedOut ? "The step timed out" : "The tool's process stopped";
      return await createEndedToolError(identity.integration, identity.toolId, ended, error);
    },
  };
}
