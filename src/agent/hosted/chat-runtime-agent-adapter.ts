import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import {
  getHostedToolApprovalCapability,
  runHostedToolApprovalAttempt,
} from "./tool-approval-capability.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { runWithToolCallOccurrences } from "#veryfront/runtime/tool-call-occurrence.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import {
  hasHostedToolRunAuthorization,
  inheritHostedToolRunAuthorization,
} from "./tool-run-authorization.ts";
import { type HostedTaskInput, resolveHostedTaskInput } from "./task-input.ts";
import type { ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import { AGENT_ERROR } from "#veryfront/errors";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import type {
  HostedChatRuntimeAgent,
  HostedChatRuntimeStreamResult,
} from "./chat-runtime-contract.ts";
import { createToolExecutionDataEventBridgeStream } from "../streaming/tool-execution-data-event-bridge.ts";
import type { Agent } from "../types.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { runWithEffectiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";

/** Public API contract for hosted chat runtime agent adapter runner. */
export type HostedChatRuntimeAgentAdapterRunner = <TResult>(
  operation: () => Promise<TResult>,
) => Promise<TResult>;

/** Public API contract for hosted chat runtime agent adapter warning. */
export type HostedChatRuntimeAgentAdapterWarning = {
  toolCallId: string;
  inputPreview: string;
};

/** Input payload for hosted chat runtime agent adapter. */
export type HostedChatRuntimeAgentAdapterInput = {
  runtimeAgent: Pick<Agent, "stream">;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  runId?: string;
  rootRunId?: string;
  taskInput?: HostedTaskInput;
  agentId?: string;
  conversationId?: string;
  projectId?: string;
  projectSlug?: string;
  /**
   * @deprecated Ignored. Hosted auth tokens are scoped to first-party MCP and
   * are no longer forwarded to the runtime agent context.
   */
  authToken?: string;
  maxOutputTokens?: number;
  resolveProjectContext?: () => {
    projectId?: string;
    projectSlug?: string;
  };
  runStream?: HostedChatRuntimeAgentAdapterRunner;
  warnOrphanedToolInput?: (
    message: string,
    metadata: HostedChatRuntimeAgentAdapterWarning,
  ) => void;
};

function previewToolInput(inputText: string): string {
  return inputText.length > 500 ? `${inputText.slice(0, 500)}...` : inputText;
}

/** Create hosted chat runtime agent adapter. */
export function createHostedChatRuntimeAgentAdapter(
  input: HostedChatRuntimeAgentAdapterInput,
): HostedChatRuntimeAgent {
  const taskInput = resolveHostedTaskInput(input.taskInput, input);
  input = inheritHostedToolRunAuthorization({ ...input, taskInput }, input);
  const runStream = input.runStream ?? ((operation) => operation());
  return {
    stream: async (streamInput): Promise<HostedChatRuntimeStreamResult> => {
      const stream = await createHostedChatRuntimeDataStream(input, streamInput, runStream);

      return {
        steps: Promise.resolve([]),
        toUIMessageStream(options = {}) {
          return createChatUiMessageStreamFromDataStream(
            { stream },
            {
              generateMessageId: options.generateMessageId,
              sendReasoning: options.sendReasoning,
              onError: options.onError,
              messageMetadata: options.messageMetadata,
              onFinish: options.onFinish,
              privateRuntimeObservations: streamInput.runtimeObservations === true,
              onOrphanedToolInput: ({ toolCallId, inputText }) => {
                input.warnOrphanedToolInput?.(
                  "Dropping orphan AG-UI runtime tool-input-delta stream without a matching lifecycle",
                  {
                    toolCallId,
                    inputPreview: previewToolInput(inputText),
                  },
                );
              },
            },
          );
        },
      };
    },
  };
}

/** @internal Start the runtime data stream without installing broker UI callbacks. */
export async function createHostedChatRuntimeDataStream(
  input: HostedChatRuntimeAgentAdapterInput,
  streamInput: Parameters<HostedChatRuntimeAgent["stream"]>[0],
  runStream: HostedChatRuntimeAgentAdapterRunner = input.runStream ?? ((operation) => operation()),
): Promise<ReadableStream<Uint8Array>> {
  let publishDataEvent = (_event: ToolExecutionDataEvent) => {};
  const withOccurrences = getHostedToolApprovalCapability(input, input.runId)
    ? <T>(operation: () => T) =>
      runWithToolCallOccurrences(() => runHostedToolApprovalAttempt(input, input.runId, operation))
    : <T>(operation: () => T) => operation();
  const streamResponse = await runStream(() =>
    withOccurrences(() =>
      runWithEffectiveSourceIntegrationPolicy(
        input.sourceIntegrationPolicy,
        async () => {
          const projectContext = input.resolveProjectContext?.() ?? {
            projectId: input.projectId,
            projectSlug: input.projectSlug,
          };
          const taskInput = resolveHostedTaskInput(input.taskInput, {
            projectId: projectContext?.projectId,
            rootRunId: input.rootRunId,
            runId: input.runId,
          });
          const boundProjectId = projectContext?.projectId;
          const boundRunId = input.runId;
          const gate =
            hasHostedToolRunAuthorization(input, { projectId: boundProjectId, runId: boundRunId })
              ? getHostedToolApprovalCapability(input, boundRunId)
              : undefined;
          const requestToolApproval: ToolApprovalGate | undefined = gate
            ? (request, signal) => {
              const current = input.resolveProjectContext?.() ?? { projectId: input.projectId };
              if (
                current.projectId !== boundProjectId || input.runId !== boundRunId ||
                !hasHostedToolRunAuthorization(input, {
                  projectId: current.projectId,
                  runId: boundRunId,
                })
              ) {
                throw AGENT_ERROR.create({
                  detail: "Hosted tool approval scope is no longer active",
                });
              }
              return gate(
                request,
                signal
                  ? joinPrivateAbortSignals(streamInput.abortSignal, signal)
                  : streamInput.abortSignal,
              );
            }
            : undefined;
          if (gate && requestToolApproval) inheritAccountApprovalRules(requestToolApproval, gate);
          const response = await input.runtimeAgent.stream({
            messages: streamInput.messages,
            ...(input.maxOutputTokens !== undefined
              ? { maxOutputTokens: input.maxOutputTokens }
              : {}),
            context: {
              runIdBindsToolAuthorization: hasHostedToolRunAuthorization(input, {
                projectId: projectContext?.projectId,
                runId: input.runId,
              }),
              ...(taskInput ? { taskInput } : {}),
              ...(input.rootRunId ? { rootRunId: input.rootRunId } : {}),
              ...(input.runId ? { runId: input.runId } : {}),
              ...(input.agentId ? { agentId: input.agentId } : {}),
              ...(input.conversationId ? { conversationId: input.conversationId } : {}),
              ...(projectContext?.projectId ? { projectId: projectContext.projectId } : {}),
              ...(projectContext?.projectSlug ? { projectSlug: projectContext.projectSlug } : {}),
              ...(streamInput.runtimeObservations ? { runtimeObservations: true } : {}),
              ...(requestToolApproval ? { requestToolApproval } : {}),
              ...signalFields(streamInput.abortSignal),
              publishDataEvent: (event: ToolExecutionDataEvent) => publishDataEvent(event),
            },
          });
          return response.toDataStreamResponse();
        },
      )
    )
  );

  if (!streamResponse.body) {
    throw AGENT_ERROR.create({ detail: "Agent runtime returned an empty stream body" });
  }

  return createToolExecutionDataEventBridgeStream({
    baseStream: streamResponse.body,
    installPublisher: (nextPublishDataEvent) => {
      publishDataEvent = nextPublishDataEvent;
    },
  });
}
