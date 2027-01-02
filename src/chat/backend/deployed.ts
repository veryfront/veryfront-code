/**
 * Saved chats of a deployed app. The app's host calls Veryfront for one user of the app, and the
 * API itself finds only the chats of that user in the environment that serves the app.
 */
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import type { InferSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas";
import { sleep } from "#veryfront/utils/sleep.ts";
import type { ChatRun, DurableChatBackend, SavedChat, SavedChatMessage } from "./types.ts";

/**
 * Send `fields` to one chat operation of the API for the user. Resolves with the JSON answer and
 * rejects with a `VeryfrontError` that has the status of a refusal.
 */
export type CallApplicationChats = (
  path: string,
  fields: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

const MIN_POLL_MS = 250;
const MAX_POLL_MS = 1_000;

const chatSchema = lazySchema(defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    title: v.string().nullable(),
    created_at: v.string(),
    updated_at: v.string(),
  })
));
const runSchema = lazySchema(defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    chat_id: v.string().uuid(),
    status: v.enum(
      ["pending", "running", "waiting_for_tool", "completed", "failed", "cancelled"] as const,
    ),
  })
));
const messageSchema = lazySchema(defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    role: v.enum(["user", "assistant", "tool"] as const),
    status: v.enum(["pending", "streaming", "completed", "failed", "cancelled"] as const),
    parts: v.array(v.object({ type: v.string() }).passthrough()),
    created_at: v.string(),
  })
));
const pageSchema = lazySchema(defineSchema((v) =>
  v.object({
    data: v.array(v.unknown()),
    page_info: v.object({ next: v.string().nullable() }),
  })
));
const chatStateSchema = lazySchema(
  defineSchema((v) => v.object({ chat: v.unknown(), active_run: v.unknown() })),
);
const eventPageSchema = lazySchema(defineSchema((v) =>
  v.object({
    data: v.array(v.object({
      id: v.string().min(1),
      type: v.string().min(1),
      payload: v.record(v.string(), v.unknown()),
    })),
    run: v.unknown(),
    done: v.boolean(),
  })
));

/** Read an answer of the API. The error does not repeat the answer. */
function parse<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw API_CLIENT_ERROR.create({
    detail: "The saved chats API returned an invalid response",
    status: 502,
  });
}

function toChat(value: unknown): SavedChat {
  const chat = parse(chatSchema, value);
  return {
    id: chat.id,
    title: chat.title,
    createdAt: chat.created_at,
    updatedAt: chat.updated_at,
  };
}

function toRun(value: unknown): ChatRun {
  const { id, chat_id: conversationId, status } = parse(runSchema, value);
  return { id, conversationId, status: status === "waiting_for_tool" ? "waiting" : status };
}

/** Create the saved chats of one user from the calls that `call` makes for that user. */
export function createDeployedChatBackend(call: CallApplicationChats): DurableChatBackend {
  const readChat = async (
    conversationId: string,
    page: { limit: number; cursor?: string },
    signal?: AbortSignal,
  ) => await call(`/chats/${encodeURIComponent(conversationId)}/read`, page, signal);

  const readEvents = async (
    runId: string,
    page: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ) =>
    parse(
      eventPageSchema,
      await call(`/chat-runs/${encodeURIComponent(runId)}/events`, page, signal),
    );

  return {
    async createConversation({ idempotencyKey, title }, options) {
      return toChat(
        await call("/chats", {
          idempotency_key: idempotencyKey,
          ...(title === undefined ? {} : { title }),
        }, options?.signal),
      );
    },
    async listConversations({ limit, cursor } = {}, options) {
      const page = parse(
        pageSchema,
        await call("/chats/list", {
          ...(limit === undefined ? {} : { limit }),
          ...(cursor === undefined ? {} : { cursor }),
        }, options?.signal),
      );
      return { data: page.data.map(toChat), pageInfo: { next: page.page_info.next } };
    },
    async getConversation(conversationId, options) {
      const state = await readChat(conversationId, { limit: 1 }, options?.signal);
      return toChat(parse(chatStateSchema, state).chat);
    },
    async deleteConversation(conversationId, options) {
      await call(`/chats/${encodeURIComponent(conversationId)}/delete`, {}, options?.signal);
    },
    async readMessages(conversationId, options) {
      const newestFirst: InferSchema<typeof messageSchema>[] = [];
      let cursor: string | undefined;
      do {
        const page = parse(
          pageSchema,
          await readChat(conversationId, {
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          }, options?.signal),
        );
        newestFirst.push(...page.data.map((item) => parse(messageSchema, item)));
        cursor = page.page_info.next ?? undefined;
      } while (cursor);
      // The API sends one branch, so each message continues the one before it.
      return newestFirst.map((message, index): SavedChatMessage => ({
        id: message.id,
        parentId: newestFirst[index + 1]?.id ?? null,
        role: message.role,
        parts: message.parts,
        status: message.status,
        createdAt: message.created_at,
      })).reverse();
    },
    async sendMessage(conversationId, { idempotencyKey, parts }, options) {
      const message = await call(`/chats/${encodeURIComponent(conversationId)}/messages`, {
        idempotency_key: idempotencyKey,
        parts,
      }, options?.signal);
      return { id: parse(messageSchema, message).id };
    },
    async getRun(runId, options) {
      return toRun((await readEvents(runId, { limit: 1 }, options?.signal)).run);
    },
    async getActiveRun(conversationId, options) {
      const state = await readChat(conversationId, { limit: 1 }, options?.signal);
      const activeRun = parse(chatStateSchema, state).active_run;
      return activeRun === null ? null : toRun(activeRun);
    },
    async *followRun(runId, { after, signal } = {}) {
      let cursor = after;
      let wait = MIN_POLL_MS;
      while (true) {
        const page = await readEvents(runId, cursor === undefined ? {} : { cursor }, signal);
        for (const { id, type, payload } of page.data) {
          cursor = id;
          yield {
            id,
            event: {
              event_id: Number(id),
              event_type: type,
              payload: { ...payload, type },
              is_error: type === "RUN_ERROR",
              created_at: null,
            },
          };
        }
        if (page.done) return;
        // A full page can have more behind it, so only an empty one waits.
        if (page.data.length > 0) {
          wait = MIN_POLL_MS;
          continue;
        }
        await sleep(wait, signal);
        wait = Math.min(wait * 2, MAX_POLL_MS);
      }
    },
    async stopRun(runId, options) {
      return toRun(
        await call(`/chat-runs/${encodeURIComponent(runId)}/cancel`, {}, options?.signal),
      );
    },
  };
}
