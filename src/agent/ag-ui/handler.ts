import { formatStandardAgUiEvent, type StandardAgUiRun } from "./standard-event.ts";
import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { readAgentAvatarUrl } from "#veryfront/agent/runtime-agent-config.ts";
import { formAnswerHeader } from "#veryfront/chat/form-answer.ts";
import { forwardFormAnswer } from "./form-answer.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { devApprovalGateFor } from "#veryfront/tool/approval-dev-gate.ts";
import {
  ConnectedLocalAdmissionError,
  type ConnectedLocalRun,
  getConnectedLocalRuntime,
} from "./connected-local-runtime.ts";
import { NO_MODEL_CREDENTIALS_CODE } from "../inference-setup.ts";
import { missingCloudProjectHint } from "../inference-diagnostics.ts";
import { agentAvatarUrlForRunEvent } from "../runtime/agent-avatar-url.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { getAgentExecutionConfig, getModelOverrideError } from "../runtime/execution-config.ts";
import { resolveRuntimeToolLoading } from "../runtime/runtime-tool-config.ts";
import { isResponseLike } from "../service/response-like.ts";
import { getAgent } from "../composition/index.ts";
import {
  createEphemeralAgent,
  createEphemeralAgentWithRuntimeOptions,
  streamAgentRequest,
} from "#veryfront/agent/factory.ts";
import {
  admitApplicationInferenceRuntime,
  mayRequireApplicationInferenceRuntime,
  type PrivateApplicationInferenceRuntime,
  runWithRetainedApplicationInferenceAdmission,
} from "../runtime/application-inference-admission.ts";
import { checkAgentCanStart, isWorkerAgentRefusal } from "../hosted/worker-agent-refusal.ts";
import type { Agent, AgentResponse, Message } from "../types.ts";
import { readStructuredAgentOutput } from "../output-schema.ts";
import { fromError, getErrorMessage, INVALID_ARGUMENT } from "#veryfront/errors";
import {
  AgentRuntime,
  RunAlreadyExistsError,
  type RunResumeSessionManager,
  streamWithAgentRuntimeDispatch,
} from "../runtime/index.ts";
import {
  createStreamTransformState,
  finalizeRunEvents,
} from "#veryfront/internal-agents/ag-ui-sse.ts";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import { streamDataStreamEvents } from "../streaming/data-stream.ts";
import { createMirroredStepChunk, getStepIdentity } from "../streaming/step-identity.ts";
import { type AgUiChatUiChunkEncoder, createChatChunkEncoder } from "./chat-ui-chunk-encoder.ts";
import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import { type AgUiRunEventRecording, createAgUiRunEventRecording } from "./run-event-recording.ts";
import {
  createToolExecutionDataEventBridgeStream,
  type ToolExecutionDataEventPublisher,
} from "../streaming/tool-execution-data-event-bridge.ts";
import {
  type AgUiBeforeStream,
  type AgUiBeforeStreamResult,
  applyBeforeStreamResult,
  extractLastUserText,
} from "../service/before-stream.ts";
import type { ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import { agentLogger } from "#veryfront/utils";
import {
  type AgUiRequest,
  normalizeAgUiMessages,
  parseAgUiRequestOrError,
  withoutProviderOwnedToolParts,
} from "./host-support.ts";
import {
  boundAgUiRequestBody,
  createAgUiSchemaValidationErrorResponse,
  extractRequest,
  parseAgUiJsonBody,
} from "./request-shared.ts";
import { resolveAppAgent } from "./app-agent.ts";
import { openDurableChat, type StoredChatInput } from "./durable-chat.ts";
import { type AgUiResumeValue, buildMergedAgUiTools } from "./tool-shared.ts";
import {
  type AgUiRuntimeRestrictions,
  applyAgUiRuntimeRestrictionsForModel,
  hasAgUiRuntimeRestrictions,
} from "./runtime-restrictions.ts";
import {
  cancelUnusedRequestBody,
  createApplicationRequest,
} from "#veryfront/security/http/application-request.ts";
import { createHostAgentHandoffResponse, isHostAgentHandoffEnabled } from "./host-agent-handoff.ts";
import {
  createHostAgentBeforeStream,
  type HostAgentBeforeStream,
  type HostAgentRunIds,
} from "./host-agent-before-stream.ts";
import { AGENT_CHECK_ID_HEADER, isAgentCheckRequest } from "./agent-check.ts";

export {
  type AgUiRuntimeRestrictions,
  applyAgUiRuntimeRestrictions,
  hasAgUiRuntimeRestrictions,
} from "./runtime-restrictions.ts";

export {
  type AgUiContextItem,
  AgUiContextItemSchema,
  type AgUiInjectedTool,
  AgUiInjectedToolSchema,
  type AgUiRequest,
  getAgUiRequestSchema,
} from "./host-support.ts";

const AG_UI_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-store",
  Connection: "keep-alive",
};

/**
 * Payload handed to {@link AgUiHandlerOptions.onComplete} after an AG-UI run
 * streams to completion successfully — the server-side counterpart to the
 * client's `useConversationChat` persistence path. Lets an application persist
 * the finalized conversation without reconstructing it from the SSE stream.
 */
export interface AgUiCompletion {
  agentId: string;
  threadId: string;
  runId: string;
  /**
   * The finalized messages this run produced (the assistant turn plus any tool
   * messages), as returned by the agent's own `onFinish`.
   */
  messages: Message[];
  /** The messages sent to the agent for this run (after `beforeStream`). */
  inputMessages: Message[];
  /** The full finalized response (text, toolCalls, usage, metadata). */
  response: AgentResponse;
}

/**
 * Called once after a successful AG-UI run with the finalized conversation.
 *
 * Semantics:
 * - Fires exactly once, and only on success (a run that produced a finalized
 *   response). It does NOT fire on error, or when the client disconnects before
 *   the stream finishes.
 * - Runs after the SSE stream has been fully flushed and closed, so a slow or
 *   throwing persistence never delays or corrupts the response stream.
 * - A rejected/throwing callback is caught and logged (never rethrown into the
 *   stream); the run is still considered complete.
 */
export type AgUiOnComplete = (completion: AgUiCompletion) => void | Promise<void>;

function isModelCredentialError(error: ReturnType<typeof fromError>): boolean {
  if (!error) return false;
  if (error.type === "no_ai_available") return true;
  if (error.type !== "config") return false;

  const message = error.message.toLowerCase();
  return (
    (message.includes("not set") || message.includes("missing credentials")) &&
    (
      message.includes("api_key") ||
      message.includes("api token") ||
      message.includes("veryfront_api_token") ||
      message.includes("credentials")
    )
  );
}

type PreparedAgUiStreamInput = {
  effectiveRunId: string;
  messages: Message[];
  context: Record<string, unknown>;
};
type DirectAgentUpstream = {
  body: ReadableStream<Uint8Array> | null;
  status: number;
  statusText: string;
};

function generateRunId(): string {
  return `run_${crypto.randomUUID().replaceAll("-", "")}`;
}

function getProviderToolNames(agent: Agent): string[] {
  return Array.isArray(agent.config.providerTools)
    ? agent.config.providerTools.filter((toolName): toolName is string =>
      typeof toolName === "string" && toolName.length > 0
    )
    : [];
}

function createToolDataEventBridge() {
  const pendingEvents: ToolExecutionDataEvent[] = [];
  let publishDataEvent: ToolExecutionDataEventPublisher = (event) => {
    pendingEvents.push(event);
  };

  return {
    publishDataEvent: (event: ToolExecutionDataEvent) => publishDataEvent(event),
    wrapStream(baseStream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
      return createToolExecutionDataEventBridgeStream({
        baseStream,
        installPublisher(nextPublishDataEvent) {
          publishDataEvent = nextPublishDataEvent;
          while (pendingEvents.length > 0) {
            const event = pendingEvents.shift();
            if (event) publishDataEvent(event);
          }
        },
      });
    },
  };
}

function resolveRunIdBinding(
  request: AgUiRequest,
  baseContext: Record<string, unknown>,
): boolean | undefined {
  const configuredRunIdBinding = baseContext.runIdBindsToolAuthorization;
  if (typeof configuredRunIdBinding === "boolean") return configuredRunIdBinding;
  if (request.runId === undefined) return false;
  return undefined;
}

function buildStreamContext(
  request: AgUiRequest,
  baseContext: Record<string, unknown>,
  threadId: string,
  runId: string,
): Record<string, unknown> {
  return {
    ...baseContext,
    threadId,
    runId,
    // A trusted server context can mark locally generated client IDs, such as
    // eval IDs, as non-binding. Other client-supplied IDs keep existing behavior.
    runIdBindsToolAuthorization: resolveRunIdBinding(request, baseContext),
    agUi: {
      context: request.context,
      forwardedProps: request.forwardedProps,
    },
  };
}

function prepareAgUiStreamInput(options: {
  messages: Message[];
  beforeStreamResult?: AgUiBeforeStreamResult;
  context: Record<string, unknown>;
  baseContext: Record<string, unknown>;
  runId: string;
  privateRuntime?: PrivateApplicationInferenceRuntime;
  localRun?: ConnectedLocalRun;
}): PreparedAgUiStreamInput {
  const effectiveRunId = options.privateRuntime?.runId ?? options.localRun?.runId ?? options.runId;
  const runIdBindsToolAuthorization = (options.privateRuntime || options.localRun) &&
      typeof options.baseContext.runIdBindsToolAuthorization !== "boolean"
    ? true
    : options.context.runIdBindsToolAuthorization;

  return {
    effectiveRunId,
    messages: options.messages,
    context: {
      // beforeStream may return a fresh context, dropping the generated-run marker.
      ...(options.beforeStreamResult?.context ?? options.context),
      ...options.localRun?.context,
      runId: effectiveRunId,
      runIdBindsToolAuthorization,
    },
  };
}

function closeController(controller: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    controller.close();
  } catch {
    return;
  }
}

/** Write one frame of a run. Returns false once the client is gone. */
type EnqueueAgUiEvent = (event: string, payload: Record<string, unknown>) => boolean;

function createAgUiEventEnqueuer(
  controller: ReadableStreamDefaultController<Uint8Array>,
  run: StandardAgUiRun,
): EnqueueAgUiEvent {
  return (event, payload) => {
    try {
      controller.enqueue(formatStandardAgUiEvent(event, payload, run));
      return true;
    } catch {
      return false;
    }
  };
}

function hasFinalizedAssistantOutput(response: AgentResponse | null): boolean {
  if (!response) return false;
  if (response.text.length > 0) return true;
  if (response.messages.length > 0) return true;
  if (response.toolCalls.length > 0) return true;
  return readStructuredAgentOutput(response) !== undefined;
}

function createAgUiRequestErrorResponse(error: unknown): Response {
  if (error instanceof ConnectedLocalAdmissionError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  const validationError = createAgUiSchemaValidationErrorResponse(error, "Invalid AG-UI request");
  if (validationError) return validationError;

  if (isWorkerAgentRefusal(error)) {
    // The settings can name agents and tools that are not public.
    agentLogger.warn("An agent was refused", { reason: getErrorMessage(error) });
    return Response.json(
      { error: "This agent uses settings that cannot run in a project worker" },
      { status: 501 },
    );
  }

  const vfError = fromError(error);
  if (isModelCredentialError(vfError)) {
    const projectHint = vfError?.type === "no_ai_available" ? undefined : missingCloudProjectHint();
    return Response.json(
      {
        code: vfError?.type === "no_ai_available" ? "NO_AI_AVAILABLE" : NO_MODEL_CREDENTIALS_CODE,
        error: projectHint ??
          "No model credentials configured. Run veryfront login or set VERYFRONT_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_API_KEY.",
        ...(projectHint ? { guidance: [projectHint] } : {}),
      },
      { status: 503 },
    );
  }

  return Response.json(
    { error: "Internal server error" },
    { status: 500 },
  );
}

/**
 * Streams the agent's data stream through the hosted chat stream and its
 * AG-UI encoder, the same pair Studio and account chat use. A deployed page
 * therefore gets every feature built on that stream (knowledge citations,
 * tool-call materialization, reasoning de-duplication) without a second copy.
 */
async function pumpAgUiChatStreamEvents(
  upstreamBody: ReadableStream<Uint8Array>,
  responseMessageId: string,
  encoder: AgUiChatUiChunkEncoder,
  recording: AgUiRunEventRecording,
  enqueueEvent: EnqueueAgUiEvent,
  recordRunError: (event: string) => void,
  prepareToolResultIfNeeded: (event: string, payload: Record<string, unknown>) => void,
): Promise<boolean> {
  // The chat stream keeps a finish's reason and usage but not the rest of an
  // upstream `message-finish` (a custom stream's structured result). Read it
  // beside the chat stream so `RunFinished` still reports it.
  const [chatBody, finishBody] = upstreamBody.tee();
  // The source is cancelled only once both branches are. Stopping early aborts
  // both pipes, so the agent's stream stops when the page goes away.
  const stopReading = new AbortController();
  const abortable = (branch: ReadableStream<Uint8Array>) =>
    branch.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
      signal: stopReading.signal,
    });
  let upstreamFinish: Record<string, unknown> | undefined;
  const finishRead = (async () => {
    for await (const event of streamDataStreamEvents(abortable(finishBody))) {
      if (event.type === "message-finish" || event.type === "finish") {
        upstreamFinish = event as Record<string, unknown>;
      }
    }
  })().catch(() => undefined);
  const chunks = createChatUiMessageStreamFromDataStream({ stream: abortable(chatBody) }, {
    generateMessageId: () => responseMessageId,
  });
  try {
    for await (const rawChunk of chunks) {
      let chunk = rawChunk as ChatUiMessageChunk<ChatMessageMetadata>;
      // One step identity for the live frames and the recorded events, as hosted chat binds it.
      if (chunk.type === "start-step" && getStepIdentity(chunk) === undefined) {
        chunk = createMirroredStepChunk(chunk);
      }
      recording.record(chunk);
      let encoded = chunk;
      if (chunk.type === "finish") {
        // The chat stream ends after reading all of the upstream, so its finish is known.
        await finishRead;
        if (upstreamFinish) encoded = { ...upstreamFinish, ...chunk } as typeof chunk;
      }
      for (const mapped of encoder.encode(encoded)) {
        recordRunError(mapped.event);
        prepareToolResultIfNeeded(mapped.event, mapped.payload);
        if (!enqueueEvent(mapped.event, mapped.payload)) {
          return false;
        }
      }
    }
  } finally {
    stopReading.abort();
    await finishRead;
  }

  return true;
}

function enqueueAgUiFinalEvents(
  finalEvents: readonly { event: string; payload: Record<string, unknown> }[],
  enqueueEvent: EnqueueAgUiEvent,
  recordRunError: (event: string) => void,
): boolean {
  for (const event of finalEvents) {
    recordRunError(event.event);
    if (!enqueueEvent(event.event, event.payload)) {
      return false;
    }
  }
  return true;
}

function enqueueAgUiInitialEvents(
  enqueueEvent: EnqueueAgUiEvent,
  run: Record<string, unknown>,
  request: AgUiRequest,
): boolean {
  if (!enqueueEvent("RunStarted", run)) return false;
  if (!enqueueEvent("StateSnapshot", { snapshot: {} })) return false;
  return enqueueEvent("MessagesSnapshot", { messages: request.messages });
}

function finalizeAgUiEmptyUpstream(
  state: ReturnType<typeof createStreamTransformState>,
  completedResponse: AgentResponse | null,
  enqueueEvent: EnqueueAgUiEvent,
  recordRunError: (event: string) => void,
  finishRun: () => void,
): void {
  if (hasFinalizedAssistantOutput(completedResponse)) state.sawVisibleOutput = true;
  if (
    !enqueueAgUiFinalEvents(
      finalizeRunEvents(state, completedResponse),
      enqueueEvent,
      recordRunError,
    )
  ) return;
  finishRun();
}

async function completeAgUiStream(
  onComplete: (response: AgentResponse) => void | Promise<void>,
  response: AgentResponse,
): Promise<void> {
  try {
    await onComplete(response);
  } catch (error) {
    console.error("[AgUi] onComplete callback threw:", error);
  }
}

function startAgUiInjectedSession(
  sessionManager: RunResumeSessionManager<AgUiResumeValue>,
  effectiveRunId: string,
  threadId: string,
  privateRuntime: PrivateApplicationInferenceRuntime | undefined,
  onStarted: () => void,
): Response | undefined {
  try {
    sessionManager.startRun({ runId: effectiveRunId, threadId });
    onStarted();
    if (privateRuntime) {
      const cancelSession = () => sessionManager.cancelRun(effectiveRunId);
      if (privateRuntime.signal.aborted) cancelSession();
      else privateRuntime.signal.addEventListener("abort", cancelSession, { once: true });
    }
  } catch (error) {
    privateRuntime?.onAbandon();
    if (error instanceof RunAlreadyExistsError) {
      return Response.json({ error: "Run already active" }, { status: 409 });
    }
    throw error;
  }

  return undefined;
}

function createAgUiInjectedStreamDispatch(
  agent: Agent,
  runtimeConfig: ConstructorParameters<typeof AgentRuntime>[1],
  inferenceAgent: Agent | undefined,
  restrictions: AgUiRuntimeRestrictions | undefined,
): (...args: Parameters<AgentRuntime["stream"]>) => Promise<ReadableStream<Uint8Array>> {
  return inferenceAgent
    ? async (messages, context, callbacks, model, maxOutputTokens, abortSignal) => {
      const result = await inferenceAgent.stream({
        messages,
        context,
        onFinish: callbacks?.onFinish,
        model,
        maxOutputTokens,
        ...signalFields(abortSignal),
      });
      const body = result.toDataStreamResponse().body;
      if (!body) throw new Error("Agent stream is unavailable");
      return body;
    }
    : (() => {
      const runtime = new AgentRuntime(agent.id, runtimeConfig);
      return hasAgUiRuntimeRestrictions(restrictions)
        ? (...args: Parameters<AgentRuntime["stream"]>) =>
          streamWithAgentRuntimeDispatch(runtime, ...args)
        : (...args: Parameters<AgentRuntime["stream"]>) => runtime.stream(...args);
    })();
}

function checkInjectedAgUiRequest(
  options: AgUiHandlerOptions | undefined,
): Response | undefined {
  if (getConnectedLocalRuntime()) {
    return Response.json({
      error: "Client-injected tools are not supported by connected local development.",
    }, { status: 501 });
  }
  if (options?.runtimeRestrictions?.allowedTools !== undefined) {
    // The injected-tools path merges client tool definitions into the
    // agent runtime, so those tools would run outside a tool allowlist.
    // Refuse the run rather than execute it outside the ceiling. A
    // step-only ceiling has no allowlist to bypass, so it still runs and
    // the bound is applied to the merged runtime below.
    return Response.json(
      {
        error: "Injected AG-UI tools are not available on a restricted AG-UI run.",
      },
      { status: 400 },
    );
  }

  if (!options?.sessionManager) {
    return Response.json(
      {
        error:
          "Injected AG-UI tools require a public RunResumeSessionManager on createAgUiHandler().",
      },
      { status: 501 },
    );
  }

  return undefined;
}

async function createAgUiStreamResponse(
  options: {
    agentId: string;
    agentName?: string;
    agentAvatarUrl?: string;
    request: AgUiRequest;
    runId: string;
    threadId: string;
    audience: "client" | "eval";
    upstreamBody: ReadableStream<Uint8Array> | null;
    upstreamStatus: number;
    upstreamStatusText?: string;
    getCompletedResponse?: () => AgentResponse | null;
    /** The model the run streams with, reported on `RunFinished` as hosted chat does. */
    modelId?: string;
    /** Mirrors the stream to the run's events; absent when the run has no event token. */
    createRunChunkMirror?: PrivateApplicationInferenceRuntime["createRunChunkMirror"];
    onFinish?: () => void;
    onError?: (error: unknown) => void;
    onCancel?: () => void;
    onToolCallSeen?: (toolCallId: string) => void;
    /**
     * Fired once, after the stream is fully flushed and closed, with the
     * finalized response — only when the run succeeded and produced one.
     */
    onComplete?: (response: AgentResponse) => void | Promise<void>;
    /**
     * Resolves once the reply of a saved chat is stored. The stream stays open until then, so
     * the next message of the chat does not meet a run that is still ending.
     */
    savedBeforeClose?: Promise<void>;
  },
): Promise<Response> {
  const {
    agentId,
    agentName,
    agentAvatarUrl,
    request,
    runId,
    threadId,
    upstreamBody,
    upstreamStatus,
    upstreamStatusText,
    getCompletedResponse,
    modelId: agentModelId,
    createRunChunkMirror,
    onFinish,
    onError,
    onToolCallSeen,
    onCancel,
    onComplete,
    savedBeforeClose,
  } = options;
  const deliveredAvatarUrl = agentAvatarUrlForRunEvent(agentAvatarUrl);

  // A run that records its events is finalized only once they reached it:
  // the API refuses events for a run that already ended. A cancelled page
  // waits for the same settlement.
  let recording: AgUiRunEventRecording | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const enqueueEvent = createAgUiEventEnqueuer(controller, { threadId, runId });
      const state = createStreamTransformState();
      const prepareToolResultIfNeeded = (event: string, payload: Record<string, unknown>) => {
        if (
          event !== "ToolCallStart" && event !== "ToolCallArgs" &&
          event !== "ToolCallEnd"
        ) {
          return;
        }

        const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : null;
        if (toolCallId) {
          onToolCallSeen?.(toolCallId);
        }
      };

      if (
        !enqueueAgUiInitialEvents(enqueueEvent, {
          runId,
          threadId,
          agentId,
          ...(agentName ? { agentName } : {}),
          ...(deliveredAvatarUrl ? { agent_avatar_url: deliveredAvatarUrl } : {}),
        }, request)
      ) return;

      // Fires the completion callback exactly once, after the stream is closed,
      // so persistence never delays or corrupts the response. Only set on the
      // success paths below — a client disconnect early-returns before this is
      // flipped, and the error path leaves it false.
      let succeeded = false;
      let failed = false;
      let lost = false;
      let pendingTerminal: (() => void) | undefined;
      const settleTerminal = (terminal: () => void) => {
        if (createRunChunkMirror) pendingTerminal ??= terminal;
        else terminal();
      };
      const recordRunError = (event: string) => {
        if (event !== "RunError" || failed) return;
        failed = true;
        settleTerminal(() => onError?.(new Error("Agent run failed")));
      };
      const finishRun = () => {
        if (!failed) {
          settleTerminal(() => onFinish?.());
          succeeded = true;
        }
      };
      const recordFailure = (error: unknown) => {
        if (!failed) {
          failed = true;
          settleTerminal(() => onError?.(error));
        }
      };
      try {
        if (!upstreamBody) {
          finalizeAgUiEmptyUpstream(
            state,
            getCompletedResponse?.() ?? null,
            enqueueEvent,
            recordRunError,
            finishRun,
          );
          return;
        }

        const encoder = createChatChunkEncoder({ modelId: agentModelId }, options.audience);
        recording = createAgUiRunEventRecording(
          runId,
          createRunChunkMirror,
          // A reply that cannot be saved stops, so it can be asked for again.
          savedBeforeClose && (() => {
            lost = true;
            onError?.(new Error("Agent run failed"));
          }),
        );
        if (
          !(await pumpAgUiChatStreamEvents(
            upstreamBody,
            // The assistant message id hosted chat gives a run's answer.
            `${runId}:assistant`,
            encoder,
            recording,
            enqueueEvent,
            recordRunError,
            prepareToolResultIfNeeded,
          ))
        ) return;
        if (lost) throw new Error("The reply was stopped or could not be saved");

        if (
          !enqueueAgUiFinalEvents(
            encoder.finalize(getCompletedResponse?.() ?? null),
            enqueueEvent,
            recordRunError,
          )
        ) return;
        finishRun();
      } catch (error) {
        recordFailure(error);
        enqueueEvent("RunError", {
          message: error instanceof Error ? error.message : "Agent run failed",
        });
      } finally {
        if (!savedBeforeClose) closeController(controller);
        await recording?.settle();
        pendingTerminal?.();
        if (savedBeforeClose) {
          await savedBeforeClose;
          closeController(controller);
        }
        // Persist AFTER the stream is closed: a finalized response is required,
        // and a throwing callback is contained (logged, never rethrown).
        if (succeeded && onComplete) {
          const response = getCompletedResponse?.() ?? null;
          if (response) {
            await completeAgUiStream(onComplete, response);
          }
        }
      }
    },
    cancel() {
      const pending = recording;
      if (!pending) {
        onCancel?.();
        return;
      }
      void pending.settle().finally(() => onCancel?.());
    },
  });

  return new Response(stream, {
    status: upstreamStatus,
    statusText: upstreamStatusText,
    headers: { ...AG_UI_HEADERS },
  });
}

function createRestrictedDirectStreamAgent(
  agent: Agent,
  request: AgUiRequest,
  restrictions: AgUiRuntimeRestrictions | undefined,
): Agent {
  if (!hasAgUiRuntimeRestrictions(restrictions)) return agent;

  const restrictedConfig = {
    ...applyAgUiRuntimeRestrictionsForModel(
      getAgentExecutionConfig(agent.config),
      restrictions,
      request.model,
      agent.id,
    ),
    // A factory-assigned id lives on `agent.id` while `agent.config.id`
    // stays undefined. Rebuilding without it would mint a fresh id, hiding
    // owner-scoped registry tools and skills from the restricted run and
    // handing hooks such as `resolveModelTransport` the wrong identity.
    id: agent.id,
  };

  if (restrictions.allowedTools === undefined) return createEphemeralAgent(restrictedConfig);

  return createEphemeralAgentWithRuntimeOptions({ ...restrictedConfig, delegates: undefined }, {
    preserveToolCatalog: true,
  });
}

async function createDirectAgentUpstream(options: {
  agent: Agent;
  streamAgent: Agent;
  request: AgUiRequest;
  messages: Message[];
  context: Record<string, unknown>;
  toolDataEvents: ReturnType<typeof createToolDataEventBridge>;
  onFinish: (response: AgentResponse) => void;
  privateRuntime?: PrivateApplicationInferenceRuntime;
  preserveRestrictedToolCatalog?: boolean;
  localRun?: ConnectedLocalRun;
}): Promise<DirectAgentUpstream> {
  const privateRuntime = options.privateRuntime;
  if (privateRuntime) {
    const runtimeOptions = options.preserveRestrictedToolCatalog
      ? { ...privateRuntime.runtimeOptions, preserveToolCatalog: true }
      : privateRuntime.runtimeOptions;
    const inferenceAgent = await privateRuntime.prepareAgent(() => {
      const admittedAgent = createEphemeralAgentWithRuntimeOptions(
        { ...getAgentExecutionConfig(options.streamAgent.config), id: options.agent.id },
        runtimeOptions,
      );
      defineOwnDataProperty(admittedAgent, "then", undefined);
      return admittedAgent;
    });
    const result = await runWithRetainedApplicationInferenceAdmission(
      privateRuntime,
      () =>
        inferenceAgent.stream({
          messages: options.messages,
          context: options.context,
          onFinish: options.onFinish,
          model: options.request.model,
          maxOutputTokens: options.request.maxOutputTokens,
          ...signalFields(privateRuntime.signal),
        }),
    );
    const upstream = result.toDataStreamResponse();
    return {
      body: upstream.body ? options.toolDataEvents.wrapStream(upstream.body) : upstream.body,
      status: 200,
      statusText: "",
    };
  }

  const connectedAgent = options.localRun
    ? await options.localRun.prepareAgent(options.streamAgent)
    : options.streamAgent;
  const startStream = () => {
    const input = {
      messages: options.messages,
      context: options.context,
      ...(options.request.model ? { model: options.request.model } : {}),
      ...(options.request.maxOutputTokens
        ? { maxOutputTokens: options.request.maxOutputTokens }
        : {}),
      onFinish: options.onFinish,
      ...(options.localRun ? { ...signalFields(options.localRun.signal) } : {}),
    };
    // Restricted and connected local runs stream through an agent built for
    // this request alone. The shared agent runs the request on its own memory.
    return connectedAgent === options.agent
      ? streamAgentRequest(connectedAgent, input)
      : connectedAgent.stream(input);
  };
  const result = await (options.localRun ? options.localRun.execute(startStream) : startStream());

  const upstream = result.toDataStreamResponse();
  const body = upstream.body ? options.toolDataEvents.wrapStream(upstream.body) : upstream.body;
  return {
    body: body && options.localRun ? options.localRun.wrapStream(body) : body,
    status: upstream.status,
    statusText: upstream.statusText,
  };
}

async function getRequiredPrivateApplicationInferenceRuntime(
  agentId: string,
  model: string | undefined,
  signal: AbortSignal,
): Promise<PrivateApplicationInferenceRuntime | undefined> {
  if (signal.aborted) {
    throw signal.reason ??
      new DOMException("Application inference admission was cancelled", "AbortError");
  }
  if (!mayRequireApplicationInferenceRuntime(model)) return undefined;
  const admission = await admitApplicationInferenceRuntime(agentId, model, signal);
  if (!admission.required) return undefined;
  if (admission.runtime) return admission.runtime;

  if (signal.aborted) {
    throw signal.reason ??
      new DOMException("Application inference admission was cancelled", "AbortError");
  }

  throw new Error("Application inference admission was cancelled");
}

/**
 * Under `veryfront dev`, a chat request straight from the developer's machine may approve its own
 * gated calls in the chat. A host that brings its own approval channel keeps it.
 */
function devApprovalContext(
  context: Record<string, unknown>,
  request: Request,
  effectiveRunId: unknown,
  threadId: string,
  signal?: AbortSignal,
): { requestToolApproval?: ToolApprovalGate } {
  if (typeof context.requestToolApproval === "function") return {};
  const gate = devApprovalGateFor(request, {
    runId: String(context.runId ?? effectiveRunId),
    threadId,
    signal,
  });
  return gate ? { requestToolApproval: gate } : {};
}

async function createAgUiDirectStreamResponse(
  audience: "client" | "eval",
  agent: Agent,
  request: AgUiRequest,
  rawRequest: Request,
  baseContext: Record<string, unknown>,
  beforeStream?: AgUiBeforeStream,
  onComplete?: AgUiOnComplete,
  restrictions?: AgUiRuntimeRestrictions,
  stored?: StoredChatInput,
  handedOffIds?: HostAgentRunIds,
): Promise<Response> {
  const threadId = request.threadId ?? handedOffIds?.threadId ?? crypto.randomUUID();
  const runId = request.runId ?? handedOffIds?.runId ?? generateRunId();
  const context = buildStreamContext(request, baseContext, threadId, runId);
  let messages = normalizeAgUiMessages(request.messages, {
    providerOwnedToolNames: getProviderToolNames(agent),
  });

  const beforeStreamResult = await beforeStream?.({
    request: rawRequest,
    messages,
    context,
    lastUserText: extractLastUserText(messages),
  });
  if (isResponseLike(beforeStreamResult)) return beforeStreamResult;
  messages = applyBeforeStreamResult(messages, beforeStreamResult ?? undefined);
  if (handedOffIds) {
    messages = withoutProviderOwnedToolParts(messages, getProviderToolNames(agent));
  }

  const connectedRuntime = getConnectedLocalRuntime();
  const localRun = await connectedRuntime?.admit({
    agentId: agent.id,
    agentName: agent.config.name ?? agent.id,
    threadId,
    messages,
    // The reply of a saved chat outlives the request that asked for it.
    signal: stored ? new AbortController().signal : rawRequest.signal,
    ...(stored ? { stored } : {}),
  });
  let privateRuntime: PrivateApplicationInferenceRuntime | undefined;
  if (stored?.admitReply) privateRuntime = await stored.admitReply(agent.id);
  else if (!localRun) {
    privateRuntime = await getRequiredPrivateApplicationInferenceRuntime(
      agent.id,
      request.model ?? getAgentExecutionConfig(agent.config).model,
      rawRequest.signal,
    );
  }
  try {
    const prepared = prepareAgUiStreamInput({
      messages,
      beforeStreamResult: beforeStreamResult ?? undefined,
      context,
      baseContext,
      runId,
      privateRuntime,
      localRun,
    });
    messages = prepared.messages;

    const toolDataEvents = createToolDataEventBridge();
    let completedResponse: AgentResponse | null = null;
    const streamContext = {
      ...prepared.context,
      publishDataEvent: toolDataEvents.publishDataEvent,
      ...devApprovalContext(
        prepared.context,
        rawRequest,
        prepared.effectiveRunId,
        threadId,
        stored ? localRun?.signal : undefined,
      ),
    };
    const onFinish = (response: AgentResponse) => {
      completedResponse = response;
    };

    // `agent.stream()` runs the agent's own runtime, which carries its full
    // configured tool surface. A restricted run therefore streams through an
    // unregistered agent rebuilt by the same factory from the narrowed
    // configuration: the ceiling binds tool exposure and execution instead of
    // travelling as unenforced request metadata, while the run keeps the
    // framework's own prompt composition (project and environment context, and
    // the skill catalog only when the loader survives the ceiling), security
    // middleware, resolved skill-selector context, and private runtime dispatch.
    const streamAgent = createRestrictedDirectStreamAgent(agent, request, restrictions);
    const preserveRestrictedToolCatalog = hasAgUiRuntimeRestrictions(restrictions) &&
      restrictions.allowedTools !== undefined;

    let upstream: DirectAgentUpstream;
    try {
      upstream = await createDirectAgentUpstream({
        agent,
        streamAgent,
        request,
        messages,
        context: streamContext,
        toolDataEvents,
        onFinish,
        privateRuntime,
        preserveRestrictedToolCatalog,
        localRun,
      });
    } catch (error) {
      privateRuntime?.onAbandon();
      throw error;
    }

    return await createAgUiStreamResponse({
      audience,
      agentId: agent.id,
      agentName: agent.config.name ?? agent.id,
      agentAvatarUrl: readAgentAvatarUrl(agent.config),
      request,
      runId: prepared.effectiveRunId,
      threadId,
      upstreamBody: upstream.body,
      upstreamStatus: upstream.status,
      upstreamStatusText: upstream.statusText,
      getCompletedResponse: () => completedResponse,
      modelId: request.model ?? getAgentExecutionConfig(agent.config).model,
      createRunChunkMirror: privateRuntime?.createRunChunkMirror,
      onFinish: () => {
        privateRuntime?.finish("completed");
      },
      onError: () => {
        privateRuntime?.finish("failed");
      },
      onCancel: () => {
        privateRuntime?.finish("cancelled");
        void localRun?.finish("cancelled").catch(() => {});
      },
      savedBeforeClose: stored ? privateRuntime?.finished : undefined,
      onComplete: onComplete
        ? (response) =>
          onComplete({
            agentId: agent.id,
            threadId,
            runId: prepared.effectiveRunId,
            messages: response.messages,
            inputMessages: messages,
            response,
          })
        : undefined,
    });
  } catch (error) {
    privateRuntime?.onAbandon();
    await localRun?.finish("failed");
    throw error;
  }
}

async function createAgUiInjectedToolsStreamResponse(
  agent: Agent,
  request: AgUiRequest,
  rawRequest: Request,
  baseContext: Record<string, unknown>,
  sessionManager: RunResumeSessionManager<AgUiResumeValue>,
  options?: Pick<AgUiHandlerOptions, "beforeStream" | "onComplete" | "runtimeRestrictions">,
): Promise<Response> {
  const { beforeStream, onComplete, runtimeRestrictions: restrictions } = options ?? {};
  const threadId = request.threadId ?? crypto.randomUUID();
  const runId = request.runId ?? generateRunId();
  const context = buildStreamContext(request, baseContext, threadId, runId);
  let messages = normalizeAgUiMessages(request.messages, {
    providerOwnedToolNames: getProviderToolNames(agent),
  });

  const beforeStreamResult = await beforeStream?.({
    request: rawRequest,
    messages,
    context,
    lastUserText: extractLastUserText(messages),
  });
  if (isResponseLike(beforeStreamResult)) return beforeStreamResult;
  messages = applyBeforeStreamResult(messages, beforeStreamResult ?? undefined);

  const privateRuntime = await getRequiredPrivateApplicationInferenceRuntime(
    agent.id,
    request.model ?? getAgentExecutionConfig(agent.config).model,
    rawRequest.signal,
  );
  let sessionStarted = false;
  try {
    const prepared = prepareAgUiStreamInput({
      messages,
      beforeStreamResult: beforeStreamResult ?? undefined,
      context,
      baseContext,
      runId,
      privateRuntime,
    });
    const effectiveRunId = prepared.effectiveRunId;
    messages = prepared.messages;

    const conflict = startAgUiInjectedSession(
      sessionManager,
      effectiveRunId,
      threadId,
      privateRuntime,
      () => {
        sessionStarted = true;
      },
    );
    if (conflict) return conflict;

    // Only a step-only ceiling reaches here: a tool allowlist refuses the
    // injected-tools path outright, so this narrows the step budget without
    // touching the merged client tool surface.
    const restrictedConfig = hasAgUiRuntimeRestrictions(restrictions)
      ? applyAgUiRuntimeRestrictionsForModel(
        getAgentExecutionConfig(agent.config),
        restrictions,
        request.model,
        agent.id,
      )
      : getAgentExecutionConfig(agent.config);
    const runtimeConfig = {
      ...restrictedConfig,
      tools: buildMergedAgUiTools(agent, effectiveRunId, request.tools, sessionManager),
      toolLoading: resolveRuntimeToolLoading(restrictedConfig).mode,
    };
    const inferenceAgent = privateRuntime
      ? await privateRuntime.prepareAgent(() => {
        const admittedAgent = createEphemeralAgentWithRuntimeOptions(
          { ...runtimeConfig, id: agent.id, delegates: undefined },
          { ...privateRuntime.runtimeOptions, preserveToolCatalog: true },
        );
        defineOwnDataProperty(admittedAgent, "then", undefined);
        return admittedAgent;
      })
      : undefined;
    // A ceiling-bound run must not reach the model through the mutable
    // `AgentRuntime.prototype.stream`: project code can replace that method and
    // run outside the narrowed configuration, so the restricted run dispatches
    // through the framework-owned private capability instead. An unrestricted
    // run keeps the public method, which stays available as an extension seam.
    const streamRun = createAgUiInjectedStreamDispatch(
      agent,
      runtimeConfig,
      inferenceAgent,
      restrictions,
    );

    let upstreamBody: ReadableStream<Uint8Array>;
    let completedResponse: AgentResponse | null = null;
    const toolDataEvents = createToolDataEventBridge();
    try {
      const streamContext = {
        ...prepared.context,
        publishDataEvent: toolDataEvents.publishDataEvent,
        ...devApprovalContext(prepared.context, rawRequest, effectiveRunId, threadId),
      };
      const dispatch = () =>
        streamRun(
          messages,
          streamContext,
          {
            onFinish: (response) => {
              completedResponse = response;
            },
          },
          request.model,
          request.maxOutputTokens,
          privateRuntime?.signal,
        );
      upstreamBody = privateRuntime
        ? await runWithRetainedApplicationInferenceAdmission(privateRuntime, dispatch)
        : await dispatch();
      upstreamBody = toolDataEvents.wrapStream(upstreamBody);
    } catch (error) {
      privateRuntime?.onAbandon();
      sessionManager.failRun(effectiveRunId);
      throw error;
    }

    return await createAgUiStreamResponse({
      audience: "client",
      agentId: agent.id,
      agentName: agent.config.name ?? agent.id,
      agentAvatarUrl: readAgentAvatarUrl(agent.config),
      request,
      runId: effectiveRunId,
      threadId,
      upstreamBody,
      upstreamStatus: 200,
      getCompletedResponse: () => completedResponse,
      modelId: request.model ?? getAgentExecutionConfig(agent.config).model,
      createRunChunkMirror: privateRuntime?.createRunChunkMirror,
      onFinish: () => {
        sessionManager.completeRun(effectiveRunId);
        privateRuntime?.finish("completed");
      },
      onError: () => {
        privateRuntime?.finish("failed");
        sessionManager.failRun(effectiveRunId);
      },
      onCancel: () => {
        sessionManager.cancelRun(effectiveRunId);
        privateRuntime?.finish("cancelled");
      },
      onComplete: onComplete
        ? (response) =>
          onComplete({
            agentId: agent.id,
            threadId,
            runId: effectiveRunId,
            messages: response.messages,
            inputMessages: messages,
            response,
          })
        : undefined,
    });
  } catch (error) {
    privateRuntime?.onAbandon();
    if (sessionStarted) sessionManager.failRun(privateRuntime?.runId ?? runId);
    throw error;
  }
}

/** Options accepted by AG-UI handler. */
export interface AgUiHandlerOptions {
  /**
   * Authorize a cloned application request before agent lookup or execution,
   * including agent checks and isolated API routes. Return true to continue,
   * false for HTTP 401, or a Response to stop with a custom response.
   * Exceptions return a generic HTTP 500. The request body is bounded before
   * the callback runs. Omit this option to accept callers by default.
   */
  authorize?: (request: Request) => boolean | Response | Promise<boolean | Response>;
  context?:
    | Record<string, unknown>
    | ((request: Request) => Record<string, unknown> | Promise<Record<string, unknown>>);
  sessionManager?: RunResumeSessionManager<AgUiResumeValue>;
  beforeStream?: AgUiBeforeStream;
  /**
   * Called once after a successful run with the finalized conversation, so an
   * application can persist it server-side. See {@link AgUiOnComplete} for the
   * success / error / disconnect semantics.
   */
  onComplete?: AgUiOnComplete;
  /**
   * Trusted per-run ceiling for the agent's tools and step budget, set by a
   * server caller that resolved it itself (control-plane eval execution). It
   * only narrows the agent configuration; a request can never widen it.
   *
   * A restricted run streams through the agent's configuration rather than its
   * own `stream()` implementation, so the ceiling binds tool exposure and
   * execution.
   */
  runtimeRestrictions?: AgUiRuntimeRestrictions;
  /**
   * Save the chats of this route and finish each reply even when the browser leaves. Export the
   * handler as `POST`, `GET` and `DELETE`. Each signed-in user, or each browser without a
   * sign-in, can reach only its own chats. The server then takes only the new user message from
   * a request and reads the earlier ones from the saved chat.
   *
   * Available in a production deployment on Veryfront Cloud, and in `veryfront dev` with a
   * linked project. Other servers answer HTTP 501. It cannot be combined with `beforeStream`.
   */
  durable?: boolean;
}

/** Public API contract for AG-UI handler config with agent. */
export interface AgUiHandlerConfigWithAgent extends AgUiHandlerOptions {
  agent: Agent;
}

function mergeConfig(
  config: AgUiHandlerConfigWithAgent,
  options?: AgUiHandlerOptions,
): AgUiHandlerConfigWithAgent {
  if (!options) return config;
  return { ...options, ...config, authorize: config.authorize ?? options.authorize };
}

/** Run the route's `beforeStream` in the worker, for the host to apply to the run. */
async function runBeforeStreamForHost(
  beforeStream: AgUiBeforeStream,
  parsed: AgUiRequest,
  request: Request,
  baseContext: Record<string, unknown>,
): Promise<HostAgentBeforeStream | Response> {
  const threadId = parsed.threadId ?? crypto.randomUUID();
  const runId = parsed.runId ?? generateRunId();
  const messages = normalizeAgUiMessages(parsed.messages);
  const result = await beforeStream({
    request,
    messages,
    context: buildStreamContext(parsed, baseContext, threadId, runId),
    lastUserText: extractLastUserText(messages),
  });
  if (isResponseLike(result)) return result;
  return createHostAgentBeforeStream({ threadId, runId }, result ?? undefined) ??
    Response.json(
      {
        error: "beforeStream must return plain data of at most 10 MiB, with text, tool, image " +
          "or file message parts, to run an agent from an isolated API route",
      },
      { status: 500 },
    );
}

/**
 * Resolve, inside a project API worker, what the host cannot: the route's
 * handler context and its `beforeStream`. The host owns the agent and runs it
 * for this request.
 *
 * The worker parses the request first so a malformed body fails here exactly
 * as it does on the host, and calls a `context` function with the same
 * consumed request the host passes it. Options that run route code during or
 * after the stream cannot cross to the host, so a request that needs them is
 * refused instead of running without them.
 */
async function handOffAgUiRequestToHost(
  agentId: string | undefined,
  request: Request,
  options: AgUiHandlerOptions | undefined,
): Promise<Response> {
  // An agent check runs nothing here: only the host knows whether the agent exists.
  if (isAgentCheckRequest(request)) return createHostAgentHandoffResponse({ agentId, request });

  if (options?.onComplete || options?.runtimeRestrictions) {
    return Response.json(
      { error: HOST_AGENT_HANDOFF_UNSUPPORTED_OPTIONS },
      { status: 501 },
    );
  }

  // The host saves the chats: only it holds the credential and the verified user.
  const durable = options?.durable ? { durable: true as const } : {};
  if (options?.durable && request.method !== "POST") {
    return createHostAgentHandoffResponse({ agentId, request, ...durable });
  }

  try {
    const parseRequest = request.clone();
    const parsed = await parseAgUiRequestOrError(parseRequest);
    if (isResponseLike(parsed)) return parsed;

    if (parsed.tools.length > 0) {
      if (options?.sessionManager) {
        return Response.json(
          { error: HOST_AGENT_HANDOFF_UNSUPPORTED_OPTIONS },
          { status: 501 },
        );
      }
      // The host refuses injected tools without a session manager before it
      // resolves any context, so none is resolved here either.
      return createHostAgentHandoffResponse({ agentId, request, ...durable });
    }

    const context = typeof options?.context === "function"
      ? await options.context(parseRequest)
      : options?.context;
    if (context !== undefined) {
      try {
        structuredClone(context);
      } catch {
        return Response.json(
          {
            error:
              "AG-UI handler context must be plain data to run an agent from an isolated API route",
          },
          { status: 500 },
        );
      }
    }
    if (!options?.beforeStream) {
      return createHostAgentHandoffResponse({ agentId, request, context, ...durable });
    }
    const beforeStream = await runBeforeStreamForHost(
      options.beforeStream,
      parsed,
      parseRequest,
      context ?? {},
    );
    if (isResponseLike(beforeStream)) return beforeStream;
    return createHostAgentHandoffResponse({ agentId, request, context, beforeStream });
  } catch (error) {
    return createAgUiRequestErrorResponse(error);
  }
}

const HOST_AGENT_HANDOFF_UNSUPPORTED_OPTIONS =
  "onComplete, runtimeRestrictions and injected tools are not supported " +
  "for an agent referenced by id from an isolated API route";

/**
 * Read the agent id an AG-UI request names, from a clone so the handler still
 * parses the body itself. A body this cannot read is left to the schema parse,
 * which answers with the request's own validation error.
 */
async function readRequestedAgentId(request: Request): Promise<string | undefined> {
  let body: unknown;
  try {
    body = await parseAgUiJsonBody(request);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const agentId = (body as Record<string, unknown>).agentId;
  return typeof agentId === "string" && agentId.length > 0 ? agentId : undefined;
}

/**
 * Resolve the agent for a route that named none: the app's own agent, or the
 * one the request names as long as the app offers it.
 */
async function resolveAppAgentForRequest(
  applicationRequest: Request,
  options: AgUiHandlerOptions | undefined,
): Promise<{ agent: Agent } | { response: Response }> {
  const requestedAgentId = await readRequestedAgentId(applicationRequest.clone());
  const resolution = resolveAppAgent(requestedAgentId);

  const handOff = isHostAgentHandoffEnabled() &&
    (resolution.kind === "unresolved" || (resolution.kind === "agent" && options?.durable));
  if (resolution.kind === "agent" && !handOff) return { agent: resolution.agent };

  if (handOff) {
    // A project API worker holds no agent registry. The handoff names no
    // agent, so the host resolves the app's agent for this request from its
    // own registry and refuses an id the app does not offer.
    return { response: await handOffAgUiRequestToHost(undefined, applicationRequest, options) };
  }

  // A refused id answers as an unknown one: an agent the app does not offer is
  // not a public agent, so the response does not say that it exists.
  return { response: Response.json({ error: "Agent not found" }, { status: 404 }) };
}

/** Handler for create AG-UI. */
export function createAgUiHandler(
  agentId: string,
  options?: AgUiHandlerOptions,
): (requestOrCtx: unknown, routeContext?: unknown) => Promise<Response>;
/** Handler for create AG-UI. */
export function createAgUiHandler(
  config: AgUiHandlerConfigWithAgent,
  options?: AgUiHandlerOptions,
): (requestOrCtx: unknown, routeContext?: unknown) => Promise<Response>;
/** Handler for create AG-UI. */
export function createAgUiHandler(
  options?: AgUiHandlerOptions,
): (requestOrCtx: unknown, routeContext?: unknown) => Promise<Response>;
/** Handler for create AG-UI. */
export function createAgUiHandler(
  agentIdOrConfig?: string | AgUiHandlerConfigWithAgent | AgUiHandlerOptions,
  options?: AgUiHandlerOptions,
) {
  return buildAgUiHandler("client", agentIdOrConfig, options);
}

/** @internal For local eval execution only. No HTTP request can select this mode. */
export function createLocalEvalHandler(config: AgUiHandlerConfigWithAgent) {
  return buildAgUiHandler("eval", config);
}

/** Answer a request for a resolved agent. `routeContext` carries the verified user of the route. */
async function answerAgUiRequest(
  audience: "client" | "eval",
  agent: Agent,
  request: Request,
  options: AgUiHandlerOptions | undefined,
  routeContext: unknown,
  handedOffIds: HostAgentRunIds | undefined,
): Promise<Response> {
  try {
    if (options?.durable && request.method !== "POST") {
      return await manageDurableChat(request, routeContext, agent.id);
    }
    checkAgentCanStart(agent);
    if (isAgentCheckRequest(request)) {
      return new Response(null, {
        status: 204,
        headers: { [AGENT_CHECK_ID_HEADER]: encodeURIComponent(agent.id) },
      });
    }
    const parsed = await parseAgUiRequestOrError(request);
    if (isResponseLike(parsed)) {
      return parsed;
    }

    const error = getModelOverrideError(agent.config, parsed.model);
    if (error) return Response.json({ error }, { status: 403 });

    return await runAgUiRequest(
      audience,
      agent,
      parsed,
      request,
      options,
      routeContext,
      handedOffIds,
    );
  } catch (error) {
    return createAgUiRequestErrorResponse(error);
  }
}

async function manageDurableChat(
  request: Request,
  routeContext: unknown,
  agentId: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "DELETE") {
    return Response.json({ error: "Method not allowed" }, {
      status: 405,
      headers: { Allow: "GET, POST, DELETE" },
    });
  }
  const chat = await openDurableChat(request, routeContext);
  return isResponseLike(chat) ? chat : await chat.manage(request, agentId);
}

async function runAgUiRequest(
  audience: "client" | "eval",
  agent: Agent,
  parsed: AgUiRequest,
  request: Request,
  options: AgUiHandlerOptions | undefined,
  routeContext: unknown,
  handedOffIds: HostAgentRunIds | undefined,
): Promise<Response> {
  if (parsed.tools.length > 0 && !options?.durable) {
    const rejection = checkInjectedAgUiRequest(options);
    if (rejection) return rejection;

    const context = typeof options?.context === "function"
      ? await options.context(request)
      : options?.context ?? {};

    return await createAgUiInjectedToolsStreamResponse(
      agent,
      parsed,
      request,
      context,
      options!.sessionManager!,
      {
        beforeStream: options?.beforeStream,
        onComplete: options?.onComplete,
        runtimeRestrictions: options?.runtimeRestrictions,
      },
    );
  }

  const context = typeof options?.context === "function"
    ? await options.context(request)
    : options?.context ?? {};

  const stream = (input: AgUiRequest, stored?: StoredChatInput) =>
    createAgUiDirectStreamResponse(
      audience,
      agent,
      input,
      request,
      context,
      options?.beforeStream,
      options?.onComplete,
      options?.runtimeRestrictions,
      stored,
      handedOffIds,
    );
  if (!options?.durable) return await stream(parsed);
  const chat = await openDurableChat(request, routeContext);
  return isResponseLike(chat) ? chat : await chat.send(parsed, stream);
}

/** `beforeStream` could change a message after the route has stored it. */
function assertDurableOptions(
  options: AgUiHandlerOptions | undefined,
  config: string | AgUiHandlerOptions | undefined,
): void {
  const sources = typeof config === "object" ? [options, config] : [options];
  if (sources.some((item) => item?.durable) && sources.some((item) => item?.beforeStream)) {
    throw INVALID_ARGUMENT.create({
      detail: "createAgUiHandler does not support `beforeStream` together with `durable`",
    });
  }
}

/** Ask the route's `authorize` callback. Returns the answer for a refused request. */
async function authorizeAgUiRequest(
  request: Request,
  options: AgUiHandlerOptions | undefined,
): Promise<Response | undefined> {
  if (!options?.authorize) return undefined;
  const authorizationRequest = createApplicationRequest(request);
  try {
    const authorized = await options.authorize(authorizationRequest);
    if (isResponseLike(authorized)) return authorized;
    if (authorized === true) return undefined;
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  } catch {
    // Callback errors can contain private credential or session details.
    return Response.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    cancelUnusedRequestBody(authorizationRequest);
  }
}

/** The agent a route names by ID, or the app's agent when it names none. */
async function resolveRouteAgent(
  agentId: unknown,
  request: Request,
  options: AgUiHandlerOptions | undefined,
): Promise<{ agent: Agent } | { response: Response }> {
  const notFound = () => ({
    response: Response.json({ error: "Agent not found" }, { status: 404 }),
  });
  let agent: Agent | undefined;
  if (typeof agentId === "string") {
    try {
      agent = getAgent(agentId);
    } catch {
      return notFound();
    }
    if ((!agent || options?.durable) && isHostAgentHandoffEnabled()) {
      return { response: await handOffAgUiRequestToHost(agentId, request, options) };
    }
  } else {
    // The route names no agent: resolve the app's agent for this request.
    const resolved = await resolveAppAgentForRequest(request, options);
    if ("response" in resolved) return resolved;
    agent = resolved.agent;
  }
  return agent ? { agent } : notFound();
}

/**
 * @internal Run an agent on the host for a route whose project API worker
 * handed its request back. `beforeStream` is the outcome of the route's own,
 * which already ran in the worker with the ids in `runIds`.
 */
export function createHandedOffAgUiHandler(
  agentId: string | undefined,
  options: Pick<AgUiHandlerOptions, "context" | "beforeStream" | "durable">,
  runIds?: HostAgentRunIds,
): (requestOrCtx: unknown, routeContext?: unknown) => Promise<Response> {
  return buildAgUiHandler("client", agentId, options, runIds);
}

function buildAgUiHandler(
  audience: "client" | "eval",
  agentIdOrConfig?: string | AgUiHandlerConfigWithAgent | AgUiHandlerOptions,
  options?: AgUiHandlerOptions,
  handedOffIds?: HostAgentRunIds,
) {
  // `createAgUiHandler(options)`: an object without an `agent` names no agent,
  // so it is the options, and the route resolves its agent per request.
  if (
    typeof agentIdOrConfig === "object" && agentIdOrConfig !== null &&
    !("agent" in agentIdOrConfig)
  ) {
    options = {
      ...agentIdOrConfig,
      ...options,
      authorize: options?.authorize ?? agentIdOrConfig.authorize,
    };
    agentIdOrConfig = undefined;
  }
  assertDurableOptions(options, agentIdOrConfig);

  return async function POST(requestOrCtx: unknown, routeContext?: unknown): Promise<Response> {
    let request = extractRequest(requestOrCtx);

    const config = typeof agentIdOrConfig === "object" && agentIdOrConfig !== null &&
        "agent" in agentIdOrConfig
      ? mergeConfig(agentIdOrConfig as AgUiHandlerConfigWithAgent, options)
      : undefined;
    const requestOptions = config ?? options;
    if (requestOptions?.authorize) {
      const bounded = await boundAgUiRequestBody(request, "Invalid AG-UI request", true);
      if (isResponseLike(bounded)) return bounded;
      request = bounded;
    }
    const applicationRequest = createApplicationRequest(request);
    const refusal = await authorizeAgUiRequest(applicationRequest, requestOptions);
    if (refusal) return refusal;

    if (applicationRequest.headers.get(formAnswerHeader) === "1") {
      // The route authorizes the visitor here. Only the host has the configured
      // API transport. Hand it the unread answer without starting an agent.
      if (isHostAgentHandoffEnabled()) {
        return createHostAgentHandoffResponse({ request: applicationRequest });
      }
      return await forwardFormAnswer(applicationRequest);
    }

    if (config) options = config;
    const resolved = config
      ? { agent: config.agent }
      : await resolveRouteAgent(agentIdOrConfig, applicationRequest, options);
    if ("response" in resolved) return resolved.response;

    const routeInput = routeContext ?? requestOrCtx;
    return await answerAgUiRequest(
      audience,
      resolved.agent,
      applicationRequest,
      options,
      routeInput,
      handedOffIds,
    );
  };
}
