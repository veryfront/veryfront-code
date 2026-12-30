/**
 * useChat Hook - Layer 1 (Headless)
 *
 * Complete chat state management with zero UI.
 * Consumes AG-UI SSE by default.
 *
 * Supports two inference modes:
 * - cloud: server-side provider inference
 * - server-local: explicit local model on the server
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createError, ensureError, toError } from "#veryfront/errors/veryfront-error.ts";
import {
  DEV_ENV_RESTART_LINE,
  inferenceSetupChatLines,
  NO_INFERENCE_HEADING,
  NO_MODEL_CREDENTIALS_CODE,
} from "../../inference-setup.ts";

import { handleAgUiStreamingResponse } from "#veryfront/agent/react/use-chat/streaming/index.ts";
import type {
  BranchInfo,
  ChatFilePart,
  ChatMessage,
  ChatMessagePart,
  ChatStatus,
  InferenceMode,
  ToolOutput,
  UseChatError,
  UseChatOptions,
  UseChatResult,
} from "#veryfront/agent/react/use-chat/types.ts";
import { generateClientId } from "#veryfront/agent/react/use-chat/utils.ts";
import { markIncompleteToolPartsAsStopped } from "#veryfront/chat/conversation.ts";
import { csrfMutationHeaders } from "#veryfront/security/csrf/browser-mutation-headers.ts";

type UseChatStreamHandler = typeof handleAgUiStreamingResponse;

/** A snapshot of messages from a branch point onward */
interface Branch {
  messages: ChatMessage[];
}

/** Tracks branches keyed by the message ID where the edit occurred */
interface BranchState {
  branches: Branch[];
  currentIndex: number;
  baseMessages: ChatMessage[];
}

export function isLatestRequest(activeRequestId: number, requestId: number): boolean {
  return activeRequestId === requestId;
}

export function resolveBranchKey(
  messageId: string,
  branchMap: Map<string, BranchState>,
  branchKeyByMessageId: Map<string, string>,
): string | undefined {
  return branchKeyByMessageId.get(messageId) ??
    (branchMap.has(messageId) ? messageId : undefined);
}

export function findBranchUserMessageIndex(
  messages: ChatMessage[],
  branchKey: string,
  branchKeyByMessageId: Map<string, string>,
): number {
  return messages.findIndex((m) =>
    m.role === "user" && branchKeyByMessageId.get(m.id) === branchKey
  );
}

/**
 * Build the parts for an outgoing user message. File attachments lead (before
 * the text) so the model sees the referenced files first — matching how AI-SDK
 * orders multimodal parts. Exported for unit testing.
 */
export function buildUserMessageParts(
  text: string,
  files?: ChatFilePart[],
): ChatMessagePart[] {
  return [...(files ?? []), { type: "text", text }];
}

function isFilePart(part: ChatMessagePart): part is ChatFilePart {
  return part.type === "file";
}

/** Extract the text and file payload from a user message for regenerate. */
export function userMessagePayload(
  message: ChatMessage,
): { text: string; files?: ChatFilePart[] } | null {
  const text = message.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
  const files = message.parts.filter(isFilePart);
  if (!text && files.length === 0) return null;
  return { text, ...(files.length > 0 ? { files } : {}) };
}

export function resolveUseChatStreamHandler(
  transport: UseChatOptions["transport"],
): UseChatStreamHandler {
  void transport;
  return handleAgUiStreamingResponse;
}

/**
 * useChat hook for managing chat state with veryfront stream events.
 */
const DEFAULT_CHAT_API = "/api/ag-ui";

interface ResettableUseChatResult extends UseChatResult {
  reset: (messages?: ChatMessage[]) => void;
}

/**
 * The core chat session hook: manages messages, streaming status, input, submit,
 * regenerate, and branch navigation for a conversation. Powers `<Chat>` (L1) and
 * is the L3 headless entry point for building a fully custom chat UI.
 *
 * @example
 * ```tsx
 * import { useChat } from "veryfront/chat";
 *
 * export default function AssistantChat() {
 *   const chat = useChat();
 *   return (
 *     <form onSubmit={chat.handleSubmit}>
 *       <input value={chat.input} onChange={chat.handleInputChange} />
 *       <button disabled={chat.isLoading}>Send</button>
 *     </form>
 *   );
 * }
 * ```
 */
export function useChat(options: UseChatOptions = {}): UseChatResult {
  const { reset, ...chat } = useChatState(options);
  void reset;
  return chat;
}

/** @internal Chat session with the reset capability used by conversation hosts. */
export function useChatWithSessionReset(
  options: UseChatOptions = {},
): ResettableUseChatResult {
  return useChatState(options);
}

function useChatState(options: UseChatOptions): ResettableUseChatResult {
  const [messages, setMessages] = useState<ChatMessage[]>(options.initialMessages ?? []);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [status, setStatus] = useState<ChatStatus>("ready");
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [error, setError] = useState<UseChatError | null>(null);
  const [data, setData] = useState<unknown>(null);
  const [model, setModel] = useState<string | undefined>(options.model);
  const [inferenceMode, setInferenceMode] = useState<InferenceMode>("cloud");
  const [activeModel, setActiveModel] = useState<string | undefined>(undefined);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);

  // Branch tracking: keyed by the message ID at the edit point
  const branchMapRef = useRef<Map<string, BranchState>>(new Map());
  const branchKeyByMessageIdRef = useRef<Map<string, string>>(new Map());
  // Bumped whenever the branch maps change, so `getBranches` gets a new
  // identity then (and only then) and memoized readers recompute branch info.
  const [branchRevision, setBranchRevision] = useState(0);
  const bumpBranchRevision = useCallback(() => setBranchRevision((n) => n + 1), []);

  // Track pending tool outputs for addToolOutput
  const pendingToolOutputsRef = useRef<Map<string, ToolOutput>>(new Map());

  // Callers often pass a new options object on every render. Reading it from a
  // ref keeps `sendMessage`, and the `reload` and `editMessage` built on it,
  // stable across renders, so memoized consumers (chat rows) don't re-render.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const invalidateActiveRequest = useCallback(() => {
    requestIdRef.current++;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  // Abort in-flight request on unmount
  useEffect(() => {
    return invalidateActiveRequest;
  }, [invalidateActiveRequest]);

  /**
   * Add tool output to pending tool-call parts.
   * Call from onToolCall to provide results (don't await)
   */
  const addToolOutput = useCallback((output: ToolOutput) => {
    pendingToolOutputsRef.current.set(output.toolCallId, output);

    setMessages((prev) =>
      prev.map((msg) => ({
        ...msg,
        parts: msg.parts.map((part) => {
          const isToolPart = part.type.startsWith("tool-") || part.type === "dynamic-tool";
          if (!isToolPart || !("toolCallId" in part) || part.toolCallId !== output.toolCallId) {
            return part;
          }

          const nextPart = {
            ...part,
            state: output.state ?? (output.errorText ? "output-error" : "output-available"),
          } as ChatMessagePart & { output?: unknown; errorText?: string };
          if (output.output === undefined) delete nextPart.output;
          else nextPart.output = output.output;
          if (output.errorText === undefined) delete nextPart.errorText;
          else nextPart.errorText = output.errorText;
          return nextPart;
        }),
      }))
    );
  }, []);

  /**
   * Send a message and stream assistant updates.
   */
  const sendMessage = useCallback(
    async (
      message: {
        text: string;
        files?: ChatFilePart[];
        model?: string;
        baseMessages?: ChatMessage[];
        userMessageId?: string;
      },
    ) => {
      const options = optionsRef.current;
      const api = options.api ?? DEFAULT_CHAT_API;
      // Abort any in-flight request before starting a new one
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      const requestId = ++requestIdRef.current;

      const userMessage: ChatMessage = {
        id: message.userMessageId ?? generateClientId("msg"),
        role: "user",
        parts: buildUserMessageParts(message.text, message.files),
        createdAt: new Date().toISOString(),
      };

      const base = message.baseMessages ?? messagesRef.current;
      setMessages([...base, userMessage]);
      setIsLoading(true);
      setStatus("submitted");
      setStreamingMessageId(null);
      setError(null);

      let didError = false;
      try {
        const allMessages = [...base, userMessage];
        const requestModel = message.model ?? model;

        const abortController = new AbortController();
        abortControllerRef.current = abortController;

        const response = await fetch(api, {
          method: "POST",
          // CSRF is enforced in every environment, so this POST has to echo the
          // browser-readable token or the server answers 403. The helper also
          // discovers configured and origin-specific cookie names.
          headers: csrfMutationHeaders(api, {
            headers: {
              // The reply is an SSE stream. Saying so lets a draining proxy
              // send the chat to a replica that stays, whatever `api` path the
              // app configured.
              Accept: "text/event-stream",
              "Content-Type": "application/json",
              ...options.headers,
            },
          }),
          credentials: options.credentials,
          body: JSON.stringify({
            // Agent routes reject the system role; instructions belong to the agent.
            messages: allMessages.filter((m) => m.role !== "system"),
            ...(requestModel ? { model: requestModel } : {}),
            ...options.body,
          }),
          signal: abortController.signal,
        });

        if (!response.ok) {
          let message = `API error: ${response.status}`;
          let code: string | undefined;
          let serverGuidance: string[] | undefined;
          try {
            const body = await response.clone().json();
            if (body && typeof body === "object") {
              const errorMessage = (body as { error?: unknown }).error;
              if (typeof errorMessage === "string" && errorMessage.trim()) {
                message = errorMessage;
              }
              const errorCode = (body as { code?: unknown }).code;
              if (typeof errorCode === "string" && errorCode.trim()) {
                code = errorCode.trim();
              }
              const guidance = (body as { guidance?: unknown }).guidance;
              if (
                Array.isArray(guidance) && guidance.length > 0 &&
                guidance.every((line): line is string => typeof line === "string" && !!line.trim())
              ) {
                serverGuidance = guidance;
              }
            }
          } catch {
            // Ignore non-JSON error responses.
          }
          const error = toError(
            createError({
              type: "agent",
              message,
            }),
          );
          // Keep the refusal's own code, as a mid-stream terminal error already
          // does (`createChatStreamError`). A route that refuses before the
          // stream opens is where the actionable failures live, and without the
          // code the UI cannot tell one from a provider outage.
          //
          // A run that found no model credentials is answered with the setup
          // itself: the terminal banner that names it is behind the browser the
          // reader is looking at, so the chat carries it (issue-inbox#5914). The
          // hook composes it because it knows the protocol; the notice only
          // draws the lines it is given.
          //
          // The restart line closes it: `dev` reads .env once at startup
          // (`loadDevProjectEnv`), so a reader who follows the own-key option
          // and sends again hits the same refusal until the server restarts.
          const guidance = code === NO_MODEL_CREDENTIALS_CODE
            ? serverGuidance ??
              [NO_INFERENCE_HEADING, ...inferenceSetupChatLines(), DEV_ENV_RESTART_LINE]
            : undefined;
          if (!code) throw error;
          throw Object.assign(error, guidance ? { code, guidance } : { code });
        }

        if (!isLatestRequest(requestIdRef.current, requestId)) return;
        options.onResponse?.(response);

        if (!response.body) return;

        const fallbackStreamingId = generateClientId("msg");
        let hasAddedStreamingMessage = false;
        const currentMessageIdRef = { current: fallbackStreamingId };
        // Promote the turn to `streaming` and publish the id of the message
        // currently receiving tokens. Idempotent — repeated identical values
        // bail out of re-render, so calling per chunk is cheap.
        const markStreaming = () => {
          if (!isLatestRequest(requestIdRef.current, requestId)) return;
          setStatus("streaming");
          setStreamingMessageId(currentMessageIdRef.current);
        };
        // Mutable local — updated by onData before onMessage/onUpdate use it.
        let serverModel: string | undefined = requestModel;
        setActiveModel((current) =>
          isLatestRequest(requestIdRef.current, requestId) ? undefined : current
        );

        const handleResponse = resolveUseChatStreamHandler(options.transport);

        await handleResponse(response.body, {
          onMessage: (assistantMessage) => {
            if (!isLatestRequest(requestIdRef.current, requestId)) return;
            const withMeta = {
              ...assistantMessage,
              metadata: {
                ...assistantMessage.metadata,
                ...(serverModel !== undefined ? { model: serverModel } : {}),
              },
            };
            // A response delivered as a single complete message (no incremental
            // `onUpdate`) still passes through `streaming` for one commit so
            // consumers see a consistent lifecycle.
            if (!hasAddedStreamingMessage) {
              currentMessageIdRef.current = withMeta.id;
              markStreaming();
            }
            setMessages((prev) => {
              if (!isLatestRequest(requestIdRef.current, requestId)) return prev;
              if (!hasAddedStreamingMessage) return [...prev, withMeta];
              return prev.map((
                m,
              ) => (m.id === currentMessageIdRef.current
                ? {
                  ...withMeta,
                  // Keep the timestamp from when the turn first streamed in.
                  createdAt: m.createdAt ?? withMeta.createdAt,
                  metadata: { ...m.metadata, ...withMeta.metadata },
                }
                : m)
              );
            });
            options.onFinish?.(withMeta);
          },
          onData: (eventData) => {
            if (!isLatestRequest(requestIdRef.current, requestId)) return;
            setData((current: unknown) =>
              isLatestRequest(requestIdRef.current, requestId) ? eventData : current
            );
            // Detect inference mode and resolved model from server metadata
            if (
              eventData &&
              typeof eventData === "object" &&
              "inferenceMode" in eventData
            ) {
              const d = eventData as { inferenceMode: string; model?: string };
              if (d.inferenceMode === "server-local" || d.inferenceMode === "cloud") {
                const nextInferenceMode: InferenceMode = d.inferenceMode;
                setInferenceMode((current) =>
                  isLatestRequest(requestIdRef.current, requestId) ? nextInferenceMode : current
                );
              }
              if (d.model) {
                serverModel = d.model;
                setActiveModel((current) =>
                  isLatestRequest(requestIdRef.current, requestId) ? d.model : current
                );
              }
            }
          },
          onUpdate: (parts, messageId, messageMetadata) => {
            if (!isLatestRequest(requestIdRef.current, requestId)) return;
            const id = messageId ?? fallbackStreamingId;
            const metadata = {
              ...messageMetadata,
              ...(serverModel !== undefined ? { model: serverModel } : {}),
            };

            if (messageId && messageId !== currentMessageIdRef.current) {
              const oldId = currentMessageIdRef.current;
              currentMessageIdRef.current = messageId;

              if (hasAddedStreamingMessage) {
                setMessages((prev) =>
                  isLatestRequest(requestIdRef.current, requestId)
                    ? prev.map((m) =>
                      m.id === oldId
                        ? { ...m, id, parts, metadata: { ...m.metadata, ...metadata } }
                        : m
                    )
                    : prev
                );
                markStreaming();
                return;
              }
            }

            if (!hasAddedStreamingMessage) {
              hasAddedStreamingMessage = true;
              setMessages((
                prev,
              ) =>
                isLatestRequest(requestIdRef.current, requestId)
                  ? [
                    ...prev,
                    {
                      id,
                      role: "assistant",
                      parts,
                      metadata,
                      // Stamp when the turn first appears; `onMessage` preserves it.
                      createdAt: new Date().toISOString(),
                    },
                  ]
                  : prev
              );
              markStreaming();
              return;
            }

            setMessages((prev) =>
              isLatestRequest(requestIdRef.current, requestId)
                ? prev.map((m) =>
                  m.id === currentMessageIdRef.current
                    ? { ...m, parts, metadata: { ...m.metadata, ...metadata } }
                    : m
                )
                : prev
            );
            markStreaming();
          },
          onToolCall: options.onToolCall
            ? (arg) =>
              isLatestRequest(requestIdRef.current, requestId)
                ? options.onToolCall?.(arg)
                : undefined
            : undefined,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        if (!isLatestRequest(requestIdRef.current, requestId)) return;

        const nextError = ensureError(error);
        didError = true;
        setError(nextError);
        options.onError?.(nextError);
      } finally {
        // Only the latest request can clear loading/abort state.
        if (isLatestRequest(requestIdRef.current, requestId)) {
          setIsLoading(false);
          setStatus(didError ? "error" : "ready");
          setStreamingMessageId(null);
          abortControllerRef.current = null;
        }
      }
    },
    [model],
  );

  /**
   * Reload last message
   */
  const reload = useCallback(async () => {
    const currentMessages = messagesRef.current;
    if (currentMessages.length === 0) return;

    const lastUserIndex = currentMessages.findLastIndex((m) => m.role === "user");
    if (lastUserIndex === -1) return;

    const lastUserMessage = currentMessages[lastUserIndex];
    if (!lastUserMessage) return;
    const payload = userMessagePayload(lastUserMessage);
    if (!payload) return;

    const base = currentMessages.slice(0, lastUserIndex);
    await sendMessage({ ...payload, baseMessages: base });
  }, [sendMessage]);

  /**
   * Stop generation
   */
  const stop = useCallback(() => {
    // Abort cannot retract a chunk that was already decoded. Advancing the
    // request id also fences callbacks and state updaters queued by that chunk.
    invalidateActiveRequest();
    const stoppedMessages = messagesRef.current.map((message) =>
      message.id === streamingMessageId
        ? markIncompleteToolPartsAsStopped(message, { includePendingProviderTools: true })
        : message
    );
    messagesRef.current = stoppedMessages;
    setMessages(stoppedMessages);
    setIsLoading(false);
    setStatus("ready");
    setStreamingMessageId(null);
  }, [invalidateActiveRequest, streamingMessageId]);

  /**
   * Reset state that belongs to one conversation while preserving the hook
   * instance. This gives conversation hosts the same isolation as remounting
   * `useChat`, including branch metadata that cannot be inferred from messages.
   */
  const reset = useCallback((nextMessages: ChatMessage[] = []) => {
    invalidateActiveRequest();
    messagesRef.current = nextMessages;
    branchMapRef.current.clear();
    branchKeyByMessageIdRef.current.clear();
    bumpBranchRevision();
    pendingToolOutputsRef.current.clear();
    setMessages(nextMessages);
    setInput("");
    setIsLoading(false);
    setStatus("ready");
    setStreamingMessageId(null);
    setError(null);
    setData(null);
    setModel(options.model);
    setInferenceMode("cloud");
    setActiveModel(undefined);
  }, [invalidateActiveRequest, bumpBranchRevision, options.model]);

  /**
   * Edit a previous user message and resubmit.
   * Saves the current messages from the edit point as a branch so the user
   * can navigate back to it via switchBranch.
   */
  const editMessage = useCallback(
    async (messageId: string, newText: string) => {
      const current = messagesRef.current;
      const idx = current.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      const branchKey = branchKeyByMessageIdRef.current.get(messageId) ?? messageId;
      const tail = current.slice(idx);

      let state = branchMapRef.current.get(branchKey);
      if (state) {
        // Persist the currently visible branch before creating a new edit branch.
        state.baseMessages = current.slice(0, idx);
        state.branches[state.currentIndex] = { messages: tail };
        state.branches.push({ messages: [] }); // placeholder for the new edit branch
        state.currentIndex = state.branches.length - 1;
      } else {
        state = {
          branches: [
            { messages: tail }, // original
            { messages: [] }, // placeholder for the new edit
          ],
          currentIndex: 1,
          baseMessages: current.slice(0, idx),
        };
        branchMapRef.current.set(branchKey, state);
        bumpBranchRevision();
      }

      const newUserMessageId = generateClientId("msg");
      await sendMessage({
        text: newText,
        baseMessages: state.baseMessages,
        userMessageId: newUserMessageId,
      });

      // Update the placeholder with the newly generated branch and sync ID mappings.
      state = branchMapRef.current.get(branchKey);
      if (state) {
        state.branches[state.currentIndex] = {
          messages: messagesRef.current.slice(state.baseMessages.length),
        };
        for (const branch of state.branches) {
          const firstMessageId = branch.messages[0]?.id;
          if (firstMessageId) {
            branchKeyByMessageIdRef.current.set(firstMessageId, branchKey);
          }
        }
        bumpBranchRevision();
      }
    },
    [sendMessage, bumpBranchRevision],
  );

  /**
   * Get branch info for a message.
   */
  const getBranches = useCallback((messageId: string): BranchInfo => {
    const branchKey = resolveBranchKey(
      messageId,
      branchMapRef.current,
      branchKeyByMessageIdRef.current,
    );
    if (!branchKey) return { current: 1, total: 1 };

    const state = branchMapRef.current.get(branchKey);
    if (!state) return { current: 1, total: 1 };
    return { current: state.currentIndex + 1, total: state.branches.length };
    // branchRevision is the invalidation signal; the maps are read from refs.
  }, [branchRevision]);

  /**
   * Switch to a different branch at a given message.
   * branchIndex is 0-based.
   */
  const switchBranch = useCallback((messageId: string, branchIndex: number) => {
    const branchKey = resolveBranchKey(
      messageId,
      branchMapRef.current,
      branchKeyByMessageIdRef.current,
    );
    if (!branchKey) return;

    const state = branchMapRef.current.get(branchKey);
    if (!state || branchIndex < 0 || branchIndex >= state.branches.length) return;

    // Save currently visible tail before switching away.
    const current = messagesRef.current;
    const idx = findBranchUserMessageIndex(
      current,
      branchKey,
      branchKeyByMessageIdRef.current,
    );
    if (idx !== -1) {
      state.branches[state.currentIndex] = { messages: current.slice(idx) };
    }

    state.currentIndex = branchIndex;
    const branch = state.branches[branchIndex];
    if (!branch || branch.messages.length === 0) return;

    const firstMessageId = branch.messages[0]?.id;
    if (firstMessageId) {
      branchKeyByMessageIdRef.current.set(firstMessageId, branchKey);
    }

    // Rebuild from stable prefix captured at edit point.
    setMessages([...state.baseMessages, ...branch.messages]);
    bumpBranchRevision();
  }, [bumpBranchRevision]);

  /**
   * Handle input change
   */
  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setInput(e.target.value);
    },
    [],
  );

  /**
   * Handle form submit
   */
  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (isLoading) return;

      const text = input.trim();
      if (!text) return;

      setInput("");
      await sendMessage({ text });
    },
    [input, isLoading, sendMessage],
  );

  return {
    messages,
    input,
    isLoading,
    status,
    streamingMessageId,
    error,
    model,
    activeModel,
    inferenceMode,
    setInput,
    setModel,
    sendMessage,
    editMessage,
    getBranches,
    switchBranch,
    reload,
    stop,
    reset,
    setMessages,
    addToolOutput,
    data,
    handleInputChange,
    handleSubmit,
  };
}
