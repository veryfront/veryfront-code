/** In-memory stand-in for the API that a deployed app's host saves chats through. */
import { assert } from "#veryfront/testing/assert.ts";
import { encryptApplicationInferenceToken } from "#veryfront/server/handlers/request/api/application-inference-crypto.ts";

type Json = Record<string, unknown>;

interface Message {
  id: string;
  key: string;
  parentId: string | null;
  role: string;
  status: string;
  parts: unknown[];
  created_at: string;
}

interface Chat {
  id: string;
  owner: string;
  key: string;
  title: string | null;
  messages: Message[];
  head: string | null;
}

interface Run {
  id: string;
  chatId: string;
  replyId: string;
  status: string;
  events: { id: string; type: string; payload: Json }[];
}

const ROOT = "/internal/application-agui-inference";
const ACTIVE = ["pending", "running"];
/** Small, so every test also reads more than one page. */
const PAGE = 2;

class Refusal extends Error {
  constructor(readonly status: number, readonly detail = "internal detail") {
    super("refused");
  }
}

/** Follows the API: one owner sees only their chats, and a run's events become its reply. */
export class FakeDeployedChatApi {
  readonly requests: { path: string; body: Json; headers: Headers }[] = [];
  readonly chats: Chat[] = [];
  readonly runs: Run[] = [];
  /** Refuse requests whose path ends with the key. */
  readonly refusals = new Map<string, number>();
  withoutEventToken = false;
  /** Runs before a request is answered. */
  onRequest: (path: string) => void | Promise<void> = () => {};

  /** The transport of the host. Nothing but `fetch` arguments reaches the API. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const body = await request.json() as Json;
    await this.onRequest(pathname);
    request.signal.throwIfAborted();
    this.requests.push({ path: pathname, body, headers: request.headers });
    try {
      for (const [suffix, status] of this.refusals) {
        if (pathname.endsWith(suffix)) throw new Refusal(status);
      }
      return Response.json(this.#answer(pathname, body), {
        status: pathname === `${ROOT}/chats` ? 201 : 200,
      });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return Response.json({ detail: error.detail, status: error.status }, {
        status: error.status,
      });
    }
  };

  #answer(path: string, body: Json): unknown {
    const events = /\/runs\/([^/]+)\/events$/.exec(path);
    if (events) return this.#append(events[1]!, body.events as Json[]);
    assert(path.startsWith(ROOT), path);
    const [kind, id, operation] = path.slice(ROOT.length + 1).split("/");
    if (kind === "admissions") return this.#admit(body);
    if (kind === "runs") return this.#finalize(id!, String(body.status));
    const owner = String(body.app_user_id);
    if (kind === "chat-runs") return this.#chatRun(owner, id!, operation!, body);
    if (!id) return this.#create(owner, body);
    if (id === "list") return this.#list(owner, body);
    const chat = this.#chat(owner, id);
    if (operation === "delete") {
      this.chats.splice(this.chats.indexOf(chat), 1);
      for (const run of this.runs) if (run.chatId === chat.id) this.#end(run, "cancelled");
      return { deleted: true };
    }
    if (operation === "messages") return this.#send(chat, body);
    assert(operation === "read");
    const branch: Message[] = [];
    for (let next = chat.head; next;) {
      const message = chat.messages.find((item) => item.id === next)!;
      branch.push(message);
      next = message.parentId;
    }
    const active = this.#active(chat.id);
    return {
      ...page(branch.map(messageBody), body, (_, index) => String(index + 1), Number),
      chat: chatBody(chat),
      active_run: active ? runBody(active) : null,
    };
  }

  #chat(owner: string, id: string): Chat {
    const chat = this.chats.find((item) => item.id === id && item.owner === owner);
    if (!chat) throw new Refusal(404);
    return chat;
  }

  #active(chatId: string): Run | undefined {
    return this.runs.find((run) => run.chatId === chatId && ACTIVE.includes(run.status));
  }

  #create(owner: string, { idempotency_key, title }: Json) {
    const key = String(idempotency_key);
    let chat = this.chats.find((item) => item.owner === owner && item.key === key);
    if (!chat) {
      chat = {
        id: crypto.randomUUID(),
        owner,
        key,
        title: typeof title === "string" ? title : null,
        messages: [],
        head: null,
      };
      this.chats.unshift(chat);
    }
    return chatBody(chat);
  }

  #list(owner: string, body: Json) {
    const own = this.chats.filter((chat) => chat.owner === owner && chat.messages.length > 0);
    return page(
      own.map(chatBody),
      body,
      ({ id }) => id,
      (cursor) => own.findIndex(({ id }) => id === cursor) + 1,
    );
  }

  #send(chat: Chat, { idempotency_key, parts }: Json) {
    const key = String(idempotency_key);
    const earlier = chat.messages.find((message) => message.key === key);
    if (earlier) return messageBody(earlier);
    if (this.#active(chat.id)) throw new Refusal(409);
    return messageBody(this.#store(chat, {
      key,
      parentId: chat.head,
      role: "user",
      status: "completed",
      parts: parts as unknown[],
    }));
  }

  #store(chat: Chat, fields: Omit<Message, "id" | "created_at">): Message {
    const message = {
      ...fields,
      id: crypto.randomUUID(),
      created_at: "2027-01-01T00:00:00.000Z",
    };
    chat.messages.push(message);
    chat.head = message.id;
    return message;
  }

  #admit(body: Json) {
    const turn = body.chat as { appUserId: string; conversationId: string; messageId: string };
    if (!turn || body.runEventToken !== true) throw new Refusal(400);
    const chat = this.#chat(turn.appUserId, turn.conversationId);
    if (!chat.messages.some(({ id, role }) => id === turn.messageId && role === "user")) {
      throw new Refusal(404);
    }
    const head = chat.messages.find((message) => message.id === chat.head)!;
    const latest = head.id === turn.messageId ||
      (head.role === "assistant" && head.parentId === turn.messageId);
    if (this.#active(chat.id) || !latest) throw new Refusal(409);
    const id = crypto.randomUUID();
    const reply = this.#store(chat, {
      key: id,
      parentId: turn.messageId,
      role: "assistant",
      status: "streaming",
      parts: [],
    });
    this.runs.push({ id, chatId: chat.id, replyId: reply.id, status: "running", events: [] });
    const sealed = {
      publicKey: String(body.inferencePublicKey),
      runId: id,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    return {
      runId: id,
      expiresAt: sealed.expiresAt,
      encryptedInferenceToken: encryptApplicationInferenceToken({
        ...sealed,
        inferenceToken: "synthetic-inference",
      }),
      ...(this.withoutEventToken ? {} : {
        encryptedRunEventToken: encryptApplicationInferenceToken({
          ...sealed,
          inferenceToken: "synthetic-events",
          use: "run_event",
        }),
      }),
    };
  }

  #append(runId: string, events: Json[]) {
    const run = this.#run(runId);
    // The API refuses events of a run that has ended.
    if (!ACTIVE.includes(run.status)) {
      throw new Refusal(400, "Cannot append external events to a terminal run");
    }
    const ids = events.map((payload) => {
      const id = run.events.length + 1;
      run.events.push({ id: String(id), type: String(payload.type), payload });
      return id;
    });
    return {
      run_id: runId,
      latest_event_id: run.events.length,
      latest_external_event_sequence: run.events.length,
      appended_count: events.length,
      acknowledged_event_ids: ids,
    };
  }

  #run(id: string): Run {
    const run = this.runs.find((item) => item.id === id);
    if (!run) throw new Refusal(404);
    return run;
  }

  /** End a run the way another server does. */
  end(id: string, status: string): void {
    this.#end(this.#run(id), status);
  }

  #finalize(id: string, status: string) {
    this.#end(this.#run(id), status);
    return { ok: true };
  }

  #end(run: Run, status: string) {
    if (!ACTIVE.includes(run.status)) return;
    run.status = status;
    const chat = this.chats.find((item) => item.id === run.chatId);
    const reply = chat?.messages.find((message) => message.id === run.replyId);
    if (!reply) return;
    const text = run.events.filter(({ type }) => type === "TEXT_MESSAGE_CONTENT")
      .map(({ payload }) => payload.delta).join("");
    reply.status = status;
    reply.parts = text ? [{ type: "text", text }] : [];
  }

  #chatRun(owner: string, id: string, operation: string, { limit = PAGE, cursor }: Json) {
    const run = this.#run(id);
    this.#chat(owner, run.chatId);
    if (operation === "cancel") {
      this.#end(run, "cancelled");
      return runBody(run);
    }
    const start = Number(cursor ?? 0);
    const data = run.events.slice(start, start + Math.min(Number(limit), PAGE));
    return {
      data,
      run: runBody(run),
      done: !ACTIVE.includes(run.status) && data.length === 0,
    };
  }
}

function page<T>(
  items: T[],
  { limit = PAGE, cursor }: Json,
  cursorOf: (item: T, index: number) => string,
  startOf: (cursor: string) => number,
) {
  const start = cursor === undefined ? 0 : startOf(String(cursor));
  const end = start + Math.min(Number(limit), PAGE);
  const next = end < items.length ? cursorOf(items[end - 1]!, end - 1) : null;
  return {
    data: items.slice(start, end),
    page_info: { self: cursor ?? null, first: null, next, prev: null },
  };
}

function chatBody({ id, title }: Chat) {
  const at = "2027-01-01T00:00:00.000Z";
  return { id, title, created_at: at, updated_at: at };
}

function messageBody({ id, role, status, parts, created_at }: Message) {
  return { id, role, status, parts, created_at };
}

function runBody({ id, chatId, status }: Run) {
  return { id, chat_id: chatId, status };
}
