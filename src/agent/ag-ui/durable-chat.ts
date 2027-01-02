/**
 * Saved chats of a chat route (`createAgUiHandler(..., { durable: true })`).
 *
 * The backend stores every conversation, so the route takes only the new user message from a
 * request. A reply belongs to the server: it continues when the browser leaves, and the
 * browser can follow it again or stop it.
 */
import type { ChatBackend } from "#veryfront/chat/backend/types.ts";
import { chatOwnerOf, sha256Hex } from "#veryfront/chat/backend/owner.ts";
import { isUuid } from "#veryfront/chat/conversation.ts";
import type { ConversationMessage } from "#veryfront/conversations";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { RunStreamFrame } from "#veryfront/runs/target/client.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import { agentLogger } from "#veryfront/utils";
import type { AgUiRequest } from "./host-support.ts";
import { isFailedReply, toChatParts, toStoredUserParts } from "./durable-chat-messages.ts";
import { type ChatVisitor, resolveChatVisitor } from "./chat-visitor.ts";
import { getConnectedLocalRuntime } from "./connected-local-runtime.ts";
import { NATIVE_RUN_EVENTS } from "./native-run-events.ts";
import { formatStandardAgUiEvent } from "./standard-event.ts";

/** Backend operations of the route. The route starts runs on its own agent runtime. */
export type DurableChatBackend = Omit<ChatBackend, "startRun">;

/** Stored message that a run answers. */
export interface StoredChatInput {
  conversationId: string;
  messageId: string;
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

/** Conversations with a send in progress on this server. */
const sending = new Set<string>();

/**
 * Open the saved chats of a request, or answer why there are none. `routeContext` is what
 * Veryfront passes to a route. It carries the verified user, which a request cannot claim.
 */
export async function openDurableChat(
  request: Request,
  routeContext: unknown,
): Promise<DurableChat | Response> {
  const runtime = getConnectedLocalRuntime();
  if (!runtime) {
    return refuse(
      501,
      "DURABLE_CHAT_UNAVAILABLE",
      "Durable chat needs `veryfront dev` with a linked project. Run veryfront login and link " +
        "the project, or remove `durable` from createAgUiHandler.",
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
    : await resolveChatVisitor(request, runtime.signChatVisitor);
  const backend = runtime.createChatBackend(visitor.owner);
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
      const response = await answer(() => sendMessage(backend, input, start));
      // Only a send creates chats. A page that also reads at the same time keeps one visitor.
      if (visitor.setCookie) response.headers.append("Set-Cookie", visitor.setCookie);
      return response;
    },
    manage: (input, agentId) =>
      answer(() => manageChats(backend, input, agentId, (runId) => runtime.stopRun(runId))),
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

    const idempotencyKey = await sha256Hex([message.id]);
    const earlier = await readMessages(backend, conversationId);
    const repeated = earlier.find((item) => item.idempotencyKey === idempotencyKey);
    if (
      repeated && earlier.some((item) => item.parentId === repeated.id && !isFailedReply(item))
    ) {
      return refuse(409, "MESSAGE_ALREADY_ANSWERED", "This message already has a reply.", {
        threadId: conversationId,
      });
    }
    const stored = await backend.sendMessage(conversationId, {
      idempotencyKey,
      parts,
    });
    const response = await start({
      ...request,
      threadId: conversationId,
      messages: branchOf(stored, earlier),
    }, { conversationId, messageId: stored.id });
    return keepRunning(response);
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

async function readMessages(
  backend: DurableChatBackend,
  conversationId: string,
): Promise<ConversationMessage[]> {
  const messages: ConversationMessage[] = [];
  let cursor: string | undefined;
  do {
    const page = await backend.listMessages(conversationId, { limit: 100, cursor });
    messages.push(...page.data);
    cursor = page.pageInfo.next ?? undefined;
  } while (cursor);
  return messages;
}

/** The stored messages from the start of the chat to `last`, oldest first. */
function branchOf(
  last: ConversationMessage,
  earlier: ConversationMessage[],
): AgUiRequest["messages"] {
  const byId = new Map(earlier.map((message) => [message.id, message]));
  const branch: AgUiRequest["messages"] = [];
  for (
    let message: ConversationMessage | undefined = last;
    message;
    message = message.parentId ? byId.get(message.parentId) : undefined
  ) {
    byId.delete(message.id);
    branch.push({ id: message.id, role: message.role, parts: toChatParts(message) });
  }
  return branch.reverse();
}

/** Read a reply to its end even when the browser stops reading it. */
function keepRunning(response: Response): Response {
  const source = response.body;
  if (!source) return response;
  let connected = true;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        try {
          for await (const chunk of source) if (connected) controller.enqueue(chunk);
          if (connected) controller.close();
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
      const messages = await readMessages(backend, threadId);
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
  const after = request.headers.get("Last-Event-ID") ?? undefined;
  const disconnected = new AbortController();
  const frames = backend.followRun(runId, {
    after,
    signal: AbortSignal.any([request.signal, disconnected.signal]),
  })[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (after !== undefined) return;
      controller.enqueue(formatStandardAgUiEvent("RunStarted", { ...run, agentId }, run));
    },
    async pull(controller) {
      while (true) {
        const next = await frames.next();
        if (next.done) return controller.close();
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

function refuseBackendError(error: VeryfrontError): Response {
  if (isNotFound(error)) return refuse(404, "NOT_FOUND", "Chat not found");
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
