/**
 * Saved chats of a chat route (`createAgUiHandler(..., { durable: true })`).
 *
 * The backend stores every conversation, so the route takes only the new user message from a
 * request. A reply belongs to the server: it continues when the browser leaves, and the
 * browser can follow it again or stop it.
 */
import type {
  ChatBackend,
  ChatRunStatus,
  DurableChatBackend,
  SavedChatMessage,
} from "#veryfront/chat/backend/types.ts";
import { chatOwnerOf, sha256Hex } from "#veryfront/chat/backend/owner.ts";
import { isUuid } from "#veryfront/chat/conversation.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { RunStreamFrame } from "#veryfront/runs/target/client.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import { agentLogger } from "#veryfront/utils";
import {
  getApplicationChats,
  type PrivateApplicationInferenceRuntime,
} from "../runtime/application-inference-admission.ts";
import type { AgUiRequest } from "./host-support.ts";
import { isFailedReply, toChatParts, toStoredUserParts } from "./durable-chat-messages.ts";
import { type ChatVisitor, resolveChatVisitor } from "./chat-visitor.ts";
import { getConnectedLocalRuntime } from "./connected-local-runtime.ts";
import { NATIVE_RUN_EVENTS } from "./native-run-events.ts";
import { formatStandardAgUiEvent } from "./standard-event.ts";

/** Stored message that a run answers. */
export interface StoredChatInput {
  conversationId: string;
  messageId: string;
  /** Admit the run of a deployed app. Absent on a linked dev server, which admits its own. */
  admitReply?: (agentId: string) => Promise<PrivateApplicationInferenceRuntime>;
}

/** The saved chats of the person who sent a request. */
export interface DurableChat {
  /** Store the new user message and let `start` answer it. */
  send(
    request: AgUiRequest,
    start: (request: AgUiRequest, stored: StoredChatInput) => Promise<Response>,
  ): Promise<Response>;
  /** Answer a GET or DELETE of the route, which runs the agent `agentId`. */
  manage(request: Request, agentId: string): Promise<Response>;
}

const EVENT_ID = /^(0|[1-9]\d{0,15})$/;

/** Conversations with a send in progress on this server. */
const sending = new Set<string>();
/** How to stop each reply that this deployed server is producing, by run ID. */
const replies = new Map<string, () => Promise<void>>();

/** Where this server saves chats. */
interface ChatHost {
  openBackend(owner: string): DurableChatBackend;
  /** Stop a run that this process produces. Another process notices the stop by itself. */
  stopRun(runId: string): Promise<void>;
  admitReply?(
    owner: string,
    conversationId: string,
    messageId: string,
    agentId: string,
  ): Promise<PrivateApplicationInferenceRuntime>;
  /** Whether browsers always reach the app over HTTPS. */
  secure: boolean;
}

function findChatHost(): ChatHost | undefined {
  const runtime = getConnectedLocalRuntime();
  if (runtime) {
    return {
      openBackend: (owner) => withReadMessages(runtime.createChatBackend(owner)),
      stopRun: (runId) => runtime.stopRun(runId),
      secure: false,
    };
  }
  const chats = getApplicationChats();
  if (!chats) return undefined;
  return {
    openBackend: (owner) => chats.createChatBackend(owner),
    async stopRun(runId) {
      await replies.get(runId)?.();
    },
    async admitReply(appUserId, conversationId, messageId, agentId) {
      const reply = await chats.admitReply(agentId, { appUserId, conversationId, messageId });
      replies.set(reply.runId, async () => {
        reply.finish("cancelled");
        await reply.finished;
      });
      void reply.finished?.then(() => replies.delete(reply.runId));
      return reply;
    },
    secure: true,
  };
}

/** Read the pages of a backend that lists messages oldest first. */
function withReadMessages(backend: Omit<ChatBackend, "startRun">): DurableChatBackend {
  return {
    ...backend,
    async readMessages(conversationId, options) {
      const messages: SavedChatMessage[] = [];
      let cursor: string | undefined;
      do {
        const page = await backend.listMessages(conversationId, { limit: 100, cursor }, options);
        messages.push(...page.data);
        cursor = page.pageInfo.next ?? undefined;
      } while (cursor);
      return messages;
    },
  };
}

/**
 * Open the saved chats of a request, or answer why there are none. `routeContext` is what
 * Veryfront passes to a route. It carries the verified user, which a request cannot claim.
 */
export async function openDurableChat(
  request: Request,
  routeContext: unknown,
): Promise<DurableChat | Response> {
  const host = findChatHost();
  if (!host) {
    return refuse(
      501,
      "DURABLE_CHAT_UNAVAILABLE",
      "Durable chat needs a production deployment on Veryfront Cloud, or `veryfront dev` with a " +
        "linked project. Name the agent by its ID in createAgUiHandler, or remove `durable`.",
    );
  }
  const identity = readIdentity(routeContext);
  if (identity === undefined) {
    // Without the context, a signed-in user would look like an anonymous visitor.
    return refuse(
      500,
      "DURABLE_CHAT_CONTEXT_MISSING",
      "Durable chat needs the route context. Export the handler itself, or call it with both " +
        "arguments of your route.",
    );
  }
  const visitor: ChatVisitor = identity
    ? { owner: await chatOwnerOf(identity) }
    : await resolveChatVisitor(request, host.secure || new URL(request.url).protocol === "https:");
  const backend = host.openBackend(visitor.owner);
  const answer = async (operation: () => Promise<Response>) => {
    let response: Response;
    try {
      response = await operation();
    } catch (error) {
      if (!(error instanceof VeryfrontError)) throw error;
      response = refuseBackendError(error);
    }
    response.headers.set("Cache-Control", "no-store");
    return response;
  };
  return {
    async send(input, start) {
      const response = await answer(() =>
        sendMessage(backend, input, start, host.admitReply?.bind(null, visitor.owner))
      );
      // Only a send creates chats. A page that also reads at the same time keeps one visitor.
      if (visitor.setCookie) response.headers.append("Set-Cookie", visitor.setCookie);
      return response;
    },
    manage: (input, agentId) =>
      answer(() => manageChats(backend, input, agentId, (runId) => host.stopRun(runId))),
  };
}

/** The user, `null` for a visitor, or `undefined` when the context does not say. */
function readIdentity(context: unknown): ApplicationIdentity | null | undefined {
  if (typeof context !== "object" || context === null || !("identity" in context)) return undefined;
  return context.identity as ApplicationIdentity | null | undefined;
}

async function sendMessage(
  backend: DurableChatBackend,
  request: AgUiRequest,
  start: (request: AgUiRequest, stored: StoredChatInput) => Promise<Response>,
  admitReply?: (
    conversationId: string,
    messageId: string,
    agentId: string,
  ) => Promise<PrivateApplicationInferenceRuntime>,
): Promise<Response> {
  const message = request.messages.at(-1);
  if (message?.role !== "user") {
    return refuse(400, "INVALID_MESSAGE", "The last message must be a new user message.");
  }
  if (request.tools.length > 0) {
    return refuse(400, "TOOLS_NOT_SUPPORTED", "Saved chats do not support tools from the browser.");
  }
  const parts = toStoredUserParts(message.parts);
  if (!parts) {
    return refuse(400, "INVALID_MESSAGE", "A saved message can contain only text and files.");
  }
  if (!request.threadId && request.messages.length > 1) {
    // A client that continues a chat without naming it would lose its history.
    return refuse(400, "THREAD_ID_REQUIRED", "Send the `threadId` of the chat to continue it.");
  }
  const conversationId = await openConversation(backend, request.threadId);
  if (sending.has(conversationId)) return refuseBusy(conversationId);
  sending.add(conversationId);
  try {
    const activeRun = await backend.getActiveRun(conversationId);
    if (activeRun) return refuseBusy(conversationId, activeRun.id);

    // A repeated message keeps its record, and its replies say whether to answer it again.
    const stored = await backend.sendMessage(conversationId, {
      idempotencyKey: await sha256Hex([message.id]),
      parts,
    });
    const messages = await backend.readMessages(conversationId);
    if (messages.some((item) => item.parentId === stored.id && !isFailedReply(item))) {
      return refuse(409, "MESSAGE_ALREADY_ANSWERED", "This message already has a reply.", {
        threadId: conversationId,
      });
    }
    const branch = branchOf(stored.id, messages);
    if (branch.length === 0) return refuseConflict();
    let reply: PrivateApplicationInferenceRuntime | undefined;
    const response = await start(
      { ...request, threadId: conversationId, messages: branch },
      {
        conversationId,
        messageId: stored.id,
        ...(admitReply
          ? {
            admitReply: async (agentId) =>
              reply = await admitReply(conversationId, stored.id, agentId),
          }
          : {}),
      },
    );
    return keepRunning(response, conversationId, reply);
  } finally {
    sending.delete(conversationId);
  }
}

/** The chat named by the client: a stored conversation, or one created under the client's ID. */
async function openConversation(
  backend: DurableChatBackend,
  threadId: string | undefined,
): Promise<string> {
  if (threadId && isUuid(threadId)) {
    try {
      return (await backend.getConversation(threadId)).id;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  const idempotencyKey = threadId ?? crypto.randomUUID();
  return (await backend.createConversation({ idempotencyKey })).id;
}

/** The stored messages from the start of the chat to the message `lastId`, oldest first. */
function branchOf(lastId: string, messages: SavedChatMessage[]): AgUiRequest["messages"] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const branch: AgUiRequest["messages"] = [];
  for (
    let message = byId.get(lastId);
    message;
    message = message.parentId ? byId.get(message.parentId) : undefined
  ) {
    byId.delete(message.id);
    branch.push({ id: message.id, role: message.role, parts: toChatParts(message) });
  }
  return branch.reverse();
}

/**
 * Read a reply to its end even when the browser stops reading it. Stopping the `reply` of a
 * deployed app first stores the part that the agent wrote.
 */
function keepRunning(
  response: Response,
  threadId: string,
  reply: PrivateApplicationInferenceRuntime | undefined,
): Response {
  const source = response.body?.getReader();
  if (!source) return response;
  let connected = true;
  let stopped = false;
  let ended = false;
  if (reply && replies.has(reply.runId)) {
    replies.set(reply.runId, async () => {
      // A reply that has ended keeps its ending. It is only being stored.
      if (!ended) {
        stopped = true;
        await source.cancel();
      }
      await reply.finished;
    });
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        try {
          while (true) {
            const { value, done } = await source.read();
            if (done) break;
            ended ||= isClosingEvent(value);
            if (connected) controller.enqueue(value);
          }
          if (stopped) await reply?.finished;
          if (!connected) return;
          if (stopped && reply) {
            controller.enqueue(closingEvent("cancelled", { threadId, runId: reply.runId })!);
          }
          controller.close();
        } catch (error) {
          if (connected) controller.error(error);
          else agentLogger.warn("A reply failed after its browser left", { error });
        }
      })();
    },
    cancel() {
      connected = false;
    },
  });
  return new Response(body, response);
}

/**
 * - `GET ?threadId=` loads a chat, and `GET` lists the chats.
 * - `GET ?runId=` follows a reply from `Last-Event-ID`, or from its start.
 * - `DELETE ?runId=` stops a reply, and `DELETE ?threadId=` deletes a chat.
 */
async function manageChats(
  backend: DurableChatBackend,
  request: Request,
  agentId: string,
  stopLocalRun: (runId: string) => Promise<void>,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const threadId = query.get("threadId");
  const runId = query.get("runId");
  if ([threadId, runId].some((id) => id !== null && !isUuid(id))) {
    return refuse(404, "NOT_FOUND", "Chat not found");
  }

  const stopRun = async (id: string) => {
    // This checks the owner, so the runtime stops only runs of the caller.
    const run = await backend.getRun(id);
    await stopLocalRun(id);
    return await backend.stopRun(run.id);
  };

  if (request.method === "GET") {
    if (runId) return await followRun(backend, runId, agentId, request);
    if (threadId) {
      const chat = await backend.getConversation(threadId);
      const activeRun = await backend.getActiveRun(threadId);
      const messages = await backend.readMessages(threadId);
      return Response.json({
        ...summaryOf(chat),
        // Other stored fields can name the developer whose credential the server uses.
        messages: messages.map((message) => ({
          id: message.id,
          parentId: message.parentId,
          role: message.role,
          parts: toChatParts(message),
          status: message.status,
          createdAt: message.createdAt,
        })),
        activeRunId: activeRun?.id ?? null,
      });
    }
    const limit = Number(query.get("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return refuse(400, "INVALID_LIMIT", "`limit` must be a whole number from 1 to 100.");
    }
    const page = await backend.listConversations({
      limit,
      cursor: query.get("cursor") ?? undefined,
    });
    return Response.json({ chats: page.data.map(summaryOf), nextCursor: page.pageInfo.next });
  }

  if (runId) {
    const run = await stopRun(runId);
    return Response.json({ runId: run.id, status: run.status });
  }
  if (threadId) {
    const activeRun = await backend.getActiveRun(threadId);
    if (activeRun) await stopRun(activeRun.id);
    await backend.deleteConversation(threadId);
    return new Response(null, { status: 204 });
  }
  return refuse(400, "ID_REQUIRED", "Send a `threadId` or a `runId`.");
}

function summaryOf(
  chat: { id: string; title: string | null; createdAt: string; updatedAt: string },
) {
  return {
    threadId: chat.id,
    title: chat.title,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
  };
}

/**
 * Wire names of the stored events a browser may replay. Every other event stays on the server,
 * such as the runtime records, which can hold the context of a model call.
 */
const REPLAYED_EVENTS: ReadonlyMap<string, string> = new Map([
  ["STEP_STARTED", "StepStarted"],
  ["STEP_FINISHED", "StepFinished"],
  ["TEXT_MESSAGE_START", "TextMessageStart"],
  ["TEXT_MESSAGE_CONTENT", "TextMessageContent"],
  ["TEXT_MESSAGE_END", "TextMessageEnd"],
  ["REASONING_MESSAGE_START", "ReasoningMessageStart"],
  ["REASONING_MESSAGE_CONTENT", "ReasoningMessageContent"],
  ["REASONING_MESSAGE_END", "ReasoningMessageEnd"],
  ["TOOL_CALL_START", "ToolCallStart"],
  ["TOOL_CALL_ARGS", "ToolCallArgs"],
  ["TOOL_CALL_END", "ToolCallEnd"],
  ["TOOL_CALL_RESULT", "ToolCallResult"],
  ...NATIVE_RUN_EVENTS
    .filter((event) => event.storedType !== "RUNTIME_EVENT_RECORDED")
    .map((event): [string, string] => [event.storedType, event.wireName]),
]);

async function followRun(
  backend: DurableChatBackend,
  runId: string,
  agentId: string,
  request: Request,
): Promise<Response> {
  const run = { threadId: (await backend.getRun(runId)).conversationId, runId };
  const lastEventId = request.headers.get("Last-Event-ID");
  const after = lastEventId && EVENT_ID.test(lastEventId) ? lastEventId : undefined;
  const disconnected = new AbortController();
  const frames = backend.followRun(runId, {
    after,
    signal: AbortSignal.any([request.signal, disconnected.signal]),
  })[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  let ended = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (after !== undefined) return;
      controller.enqueue(formatStandardAgUiEvent("RunStarted", { ...run, agentId }, run));
    },
    async pull(controller) {
      while (true) {
        const next = await frames.next();
        if (next.done) {
          // A run can end before its closing event is stored.
          const last = ended ? undefined : closingEvent((await backend.getRun(runId)).status, run);
          if (last) controller.enqueue(last);
          return controller.close();
        }
        const { type } = next.value.event.payload;
        ended ||= type === "RUN_FINISHED" || type === "RUN_ERROR";
        const event = toBrowserEvent(next.value, run);
        if (!event) continue;
        if (next.value.id !== null) controller.enqueue(encoder.encode(`id: ${next.value.id}\n`));
        controller.enqueue(event);
        return;
      }
    },
    cancel() {
      disconnected.abort();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

/** Whether one event of the stream tells a browser that its run ended. */
function isClosingEvent(frame: Uint8Array): boolean {
  return /^event: Run(Finished|Error)\n/.test(new TextDecoder().decode(frame.subarray(0, 24)));
}

/** The event that tells a browser how a run ended, or `undefined` while it is active. */
function closingEvent(
  status: ChatRunStatus,
  run: { threadId: string; runId: string },
): Uint8Array | undefined {
  if (status === "completed") {
    return formatStandardAgUiEvent("RunFinished", { ...run, metadata: {} }, run);
  }
  if (status !== "failed" && status !== "cancelled") return undefined;
  const code = status === "cancelled" ? { code: "CANCELLED" } : {};
  return formatStandardAgUiEvent("RunError", { message: "Agent run failed", ...code }, run);
}

function toBrowserEvent(
  { event: { payload } }: RunStreamFrame,
  run: { threadId: string; runId: string },
): Uint8Array | undefined {
  if (payload.type === "RUN_FINISHED") {
    const metadata = payload.metadata as { finishReason?: unknown } | undefined;
    const finishReason = metadata?.finishReason;
    return formatStandardAgUiEvent("RunFinished", {
      ...run,
      metadata: typeof finishReason === "string" ? { finishReason } : {},
    }, run);
  }
  if (payload.type === "RUN_ERROR") {
    const code = typeof payload.code === "string" ? { code: payload.code } : {};
    return formatStandardAgUiEvent("RunError", { message: "Agent run failed", ...code }, run);
  }
  const name = REPLAYED_EVENTS.get(payload.type);
  if (!name) return undefined;
  try {
    return formatStandardAgUiEvent(name, { ...defaultsOf(name, payload), ...payload }, run);
  } catch (error) {
    // The API removes the content of a private event and keeps its type.
    agentLogger.debug("A stored event without its content was not replayed", { name, error });
    return undefined;
  }
}

/** Stored text events can omit fields that a live event has. */
function defaultsOf(name: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (name.startsWith("TextMessage")) return { contentId: payload.messageId, role: "assistant" };
  return name === "ReasoningMessageStart" ? { role: "reasoning" } : {};
}

function refuseBusy(threadId: string, runId?: string): Response {
  return refuse(409, "CHAT_BUSY", "This chat is still answering the previous message.", {
    threadId,
    ...(runId ? { runId } : {}),
  });
}

function refuseConflict(): Response {
  return refuse(409, "CHAT_CHANGED", "This chat changed meanwhile. Load it again.");
}

function refuseBackendError(error: VeryfrontError): Response {
  if (isNotFound(error)) return refuse(404, "NOT_FOUND", "Chat not found");
  if (error.status === 409) return refuseConflict();
  if (error.status === 400 || error.status === 413) {
    return refuse(error.status, "INVALID_MESSAGE", "The message could not be saved.");
  }
  // The detail can name the project or its credential.
  agentLogger.warn("The saved chats could not be used", { status: error.status, slug: error.slug });
  return refuse(502, "DURABLE_CHAT_FAILED", "The saved chats are not available right now.");
}

function isNotFound(error: unknown): boolean {
  return error instanceof VeryfrontError && (error.status === 404 || error.status === 403);
}

function refuse(
  status: number,
  code: string,
  error: string,
  fields: Record<string, string> = {},
): Response {
  return Response.json({ error, code, ...fields }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}
