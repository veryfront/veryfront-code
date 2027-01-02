/**
 * An in-memory copy of the Conversations and Runs API behavior that the Cloud chat backend
 * depends on. It proves the mapping, not the deployed API.
 */
import type {
  TransportRequestInit,
  VeryfrontApiTransport,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import type { RunsOutput } from "#veryfront/runs/target/client.ts";

type Json = Record<string, unknown>;
type WireRun = RunsOutput<"getRun">;
type Status = WireRun["status"];

interface StoredConversation {
  owner: string;
  wire: Json & { id: string };
  messages: (Json & { id: string })[];
}
interface StoredRun {
  owner: string;
  wire: WireRun;
  events: { event_type: string; payload: Json }[];
}

const AT = "2027-01-01T00:00:00.000Z";
const TERMINAL: Status[] = ["completed", "failed", "cancelled"];

class ApiProblem extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function page(items: { id: string }[], query: URLSearchParams): Json {
  const from = query.get("cursor");
  const start = from ? items.findIndex((item) => item.id === from) + 1 : 0;
  const data = items.slice(start, start + Number(query.get("limit") ?? 20));
  const next = start + data.length < items.length ? data.at(-1)!.id : null;
  return { data, page_info: { self: from, first: null, next, prev: null } };
}

/** The fake API. `transport(credential)` authenticates with that project credential. */
export class FakeCloudChatApi {
  readonly requests: { method: string; path: string; body: Json; headers: Headers }[] = [];
  /** Answer run creation with a receipt, as for a caller that cannot read runs. */
  receiptsOnly = false;
  /** Answer lists like an API version without the `app_user_id` filter. */
  ignoreOwnerFilter = false;
  /** Refuse to cancel an active run, as for a run with too many active descendants. */
  cancelConflict = false;
  readonly #conversations = new Map<string, StoredConversation>();
  readonly #runs = new Map<string, StoredRun>();
  /** Outcome per caller and key. The API also stores refusals. */
  readonly #keys = new Map<string, { input: string; result: unknown }>();
  #changed = Promise.withResolvers<void>();

  transport(owner: string): VeryfrontApiTransport<unknown> {
    return {
      request: (path: string, init: TransportRequestInit = {}) => {
        const url = new URL(path, "https://api.example.test");
        let response: Response;
        try {
          response = this.#handle(owner, url, init);
        } catch (error) {
          if (!(error instanceof ApiProblem)) throw error;
          const { status, code } = error;
          response = Response.json({ type: "about:blank", title: code, status, code }, { status });
        }
        return init.onResponse!(response, init, url.href, init.signal);
      },
    };
  }

  emit(runId: string, type = "RUN_LOG_CAPTURED", payload: Json = {}): void {
    this.#append(runId, type, payload);
  }

  /** Store the agent's reply to the last message, as a run does. */
  reply(conversationId: string, parts: Json[], status = "completed"): void {
    const conversation = this.#conversations.get(conversationId)!;
    const message = this.#message(conversation, { parts });
    Object.assign(message, { role: "assistant", sender_type: "agent", status });
  }

  finish(runId: string, status: "completed" | "failed" | "cancelled"): void {
    this.#run(runId).wire.status = status;
    this.#append(runId, status === "completed" ? "RUN_FINISHED" : "RUN_ERROR", {});
  }

  #append(runId: string, event_type: string, payload: Json): void {
    this.#run(runId).events.push({ event_type, payload: { type: event_type, ...payload } });
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }

  #run(runId: string, owner?: string): StoredRun {
    const run = this.#runs.get(runId);
    if (!run) throw new ApiProblem(404, "RUN_NOT_FOUND");
    if (owner !== undefined && run.owner !== owner) throw new ApiProblem(403, "RUN_FORBIDDEN");
    return run;
  }

  #conversation(id: string, owner: string): StoredConversation {
    const conversation = this.#conversations.get(id);
    if (conversation?.owner !== owner) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
    return conversation;
  }

  #once<T>(key: unknown, input: unknown, act: () => T): T {
    if (typeof key !== "string") return act();
    const serialized = JSON.stringify(input);
    const earlier = this.#keys.get(key);
    if (earlier && earlier.input !== serialized) {
      throw new ApiProblem(409, "IDEMPOTENCY_KEY_REUSED");
    }
    if (earlier?.result instanceof ApiProblem) throw earlier.result;
    if (earlier) return earlier.result as T;
    let result: unknown;
    try {
      const value = act();
      result = value;
      return value;
    } catch (error) {
      result = error;
      throw error;
    } finally {
      this.#keys.set(key, { input: serialized, result });
    }
  }

  #handle(owner: string, url: URL, init: TransportRequestInit): Response {
    const method = init.method ?? "GET";
    const body: Json = typeof init.body === "string" ? JSON.parse(init.body) : {};
    const headers = new Headers(init.headers);
    this.requests.push({ method, path: url.pathname + url.search, body, headers });
    const [resource, id = "", action] = url.pathname.slice(1).split("/");
    const query = url.searchParams;
    const route = [`${method} ${resource}`, id && "id", action].filter(Boolean).join("/");
    switch (route) {
      case "POST conversations":
        return Response.json(
          this.#once(
            body.idempotency_key && `${owner}:${body.idempotency_key as string}`,
            body,
            () => this.#create(owner, body),
          ),
        );
      case "GET conversations": {
        // The API leaves conversations without messages out of lists.
        const own = [...this.#conversations.values()].filter((item) =>
          item.owner === owner && item.messages.length > 0 &&
          (this.ignoreOwnerFilter || !query.has("app_user_id") ||
            (item.wire.metadata as Json | null)?.app_user_id === query.get("app_user_id"))
        );
        return Response.json(page(own.toReversed().map((item) => item.wire), query));
      }
      case "GET conversations/id":
        return Response.json(this.#conversation(id, owner).wire);
      case "PATCH conversations/id":
        return Response.json(Object.assign(this.#conversation(id, owner).wire, body));
      case "DELETE conversations/id":
        this.#conversation(id, owner);
        this.#conversations.delete(id);
        return new Response(null, { status: 204 });
      case "GET conversations/id/messages":
        return Response.json(page(this.#conversation(id, owner).messages, query));
      case "POST conversations/id/messages": {
        const conversation = this.#conversation(id, owner);
        const key = body.idempotency_key as string;
        return Response.json(
          this.#once(`${id}:${key}`, body, () => this.#message(conversation, body)),
        );
      }
      case "GET conversations/id/runs": {
        this.#conversation(id, owner);
        const statuses = query.getAll("status");
        const runs = [...this.#runs.values()].map((run) => run.wire).filter((run) =>
          run.conversation_id === id && (!statuses.length || statuses.includes(run.status))
        );
        return Response.json(page(runs, query));
      }
      case "POST runs": {
        const run = this.#once(
          `${owner}:${headers.get("Idempotency-Key")}`,
          body,
          () => this.#start(owner, body),
        );
        const receipt = { run_id: run.id, status: run.status };
        return Response.json(this.receiptsOnly ? receipt : run, { status: 202 });
      }
      case "GET runs/id":
        return Response.json(this.#run(id, owner).wire);
      case "POST runs/id/cancel": {
        const { wire } = this.#run(id, owner);
        if (this.cancelConflict) throw new ApiProblem(409, "RUN_CANCELLATION_SUBTREE_TOO_LARGE");
        if (wire.status === "completed" || wire.status === "failed") {
          throw new ApiProblem(409, "RUN_TERMINAL_CONFLICT");
        }
        if (wire.status !== "cancelled") this.finish(id, "cancelled");
        return Response.json(wire, { status: 202 });
      }
      case "GET runs/id/stream":
        return this.#stream(this.#run(id, owner), Number(headers.get("Last-Event-ID") ?? 0));
    }
    throw new Error(`The fake API does not serve ${method} ${url.pathname}`);
  }

  #create(owner: string, body: Json): Json {
    const id = crypto.randomUUID();
    const wire = {
      id,
      project_id: body.project_reference,
      title: body.title ?? null,
      summary: null,
      status: "active",
      current_node: null,
      message_count: 0,
      last_message_at: null,
      metadata: body.metadata ?? null,
      created_by: owner,
      archived_at: null,
      created_at: AT,
      updated_at: AT,
      participants: [],
    };
    this.#conversations.set(id, { owner, wire, messages: [] });
    return wire;
  }

  #message(conversation: StoredConversation, body: Json): Json {
    const message = {
      id: crypto.randomUUID(),
      conversation_id: conversation.wire.id,
      parent_id: conversation.messages.at(-1)?.id ?? null,
      seq: conversation.messages.length + 1,
      role: "user",
      created_by: conversation.owner,
      sender_type: "user",
      sender_id: conversation.owner,
      sender_display_name: null,
      parts: body.parts,
      model: null,
      run_usage: null,
      token_usage: null,
      finish_reason: null,
      cost_credits: null,
      status: "completed",
      edited_at: null,
      idempotency_key: body.idempotency_key,
      metadata: null,
      created_at: AT,
      updated_at: null,
    };
    conversation.messages.push(message);
    return message;
  }

  #start(owner: string, body: Json): WireRun {
    const conversation = this.#conversation(body.conversation_id as string, owner);
    const active = [...this.#runs.values()].some(({ wire }) =>
      wire.conversation_id === conversation.wire.id && !TERMINAL.includes(wire.status)
    );
    if (active) throw new ApiProblem(400, "VALIDATION_FAILED");
    const admission = (body.config as { agent_admission: Json }).agent_admission;
    if (!conversation.messages.some((message) => message.id === admission.input_message_id)) {
      throw new ApiProblem(400, "VALIDATION_FAILED");
    }
    const id = crypto.randomUUID();
    const wire: WireRun = {
      id,
      run_id: id,
      project_id: body.project_id as string,
      conversation_id: conversation.wire.id,
      target: body.target as WireRun["target"],
      status: "running",
      input: body.input,
      output: null,
      created_at: AT,
      updated_at: AT,
    };
    this.#runs.set(id, { owner, wire, events: [] });
    this.#append(id, "RUN_STARTED", {});
    return wire;
  }

  #stream(run: StoredRun, after: number): Response {
    let position = after;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        while (position >= run.events.length) {
          if (TERMINAL.includes(run.wire.status)) return controller.close();
          await this.#changed.promise;
        }
        const event_id = position + 1;
        const event = { ...run.events[position++]!, event_id, is_error: false, created_at: AT };
        controller.enqueue(encoder.encode(
          `id: ${event_id}\nevent: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`,
        ));
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }
}
