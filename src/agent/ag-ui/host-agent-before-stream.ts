/**
 * Carry the outcome of a route's `beforeStream` from its project API worker to
 * the host that runs the agent.
 *
 * `beforeStream` runs before the agent does, so the worker runs it and hands
 * over what it returned: messages and context, as data. The host checks that
 * data again, because project code controls everything a worker sends.
 *
 * `trusted: true` is accepted from the worker. It makes a system message of
 * the project's own text, and the agent it reaches is the same project's,
 * whose system prompt the project writes as well. Messages of the chat client
 * gain nothing: the host still drops system messages from the request body.
 * Text that is not marked as trusted is wrapped as retrieved content by the
 * host, as on a route that runs there.
 *
 * Apart from system messages and the length of a text, a message can hold only
 * what the host also accepts in a request body.
 *
 * @module agent/ag-ui/host-agent-before-stream
 */

import { defineSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { getToolCallPartSchema } from "../schemas/agent.schema.ts";
import type { Message } from "../types.ts";
import type { AgUiBeforeStreamResult } from "../service/before-stream.ts";
import { MAX_WORKER_BODY_BYTES } from "#veryfront/security/sandbox/worker-types.ts";

const MAX_MESSAGES_PER_LIST = 1_000;
const encoder = new TextEncoder();

const getMessagePartSchema = defineSchema((v) =>
  v.union([
    v.object({ type: v.literal("text"), text: v.string() }),
    v.object({
      type: v.literal("tool-result"),
      toolCallId: v.string(),
      toolName: v.string(),
      result: v.unknown(),
      providerExecuted: v.boolean().optional(),
    }),
    getToolCallPartSchema().refine(
      (part) => part.type !== "tool-result",
      { message: "Expected a tool call, not a result" },
    ),
    v.object({
      type: v.literal("image"),
      url: v.string().min(1),
      mediaType: v.string().min(1),
    }),
    v.object({
      type: v.literal("file"),
      url: v.string().min(1),
      mediaType: v.string().min(1),
    }),
  ])
);

const getMessageListSchema = defineSchema((v) =>
  v.array(v.object({
    id: v.string().min(1).optional(),
    role: v.enum(["user", "assistant", "system", "tool"]),
    // Explicit hook results require named calls. Existing request histories can
    // include older tool parts with empty names or ids.
    parts: v.array(
      getMessagePartSchema().refine(
        (part) =>
          !("toolCallId" in part) || (part.toolCallId.length > 0 && part.toolName.length > 0),
        { message: "Expected a named tool call with an id" },
      ),
    ),
    timestamp: v.number().int().nonnegative().optional(),
    metadata: v.record(v.string(), v.unknown()).optional(),
    trusted: v.boolean().optional(),
  })).max(MAX_MESSAGES_PER_LIST).optional()
);

const getHostAgentBeforeStreamSchema = defineSchema((v) =>
  v.object({
    /** The ids `beforeStream` saw. The host uses them where the request names none. */
    threadId: v.string().min(1).max(256),
    runId: v.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
    // Edits retain normalized request ids and dates before 1970. Apply the same
    // worker allowlist as explicit replacements. The wider agent Message schema
    // also accepts private reasoning parts and upload references.
    // A turn can expand into thousands of tool results. Bound edits by bytes below.
    editedMessages: v.array(v.object({
      id: v.string().min(1),
      role: v.enum(["user", "assistant", "system", "tool"] as const),
      parts: v.array(getMessagePartSchema()),
      timestamp: v.number().int().optional(),
      metadata: v.record(v.string(), v.unknown()).optional(),
    })).optional(),
    prepend: getMessageListSchema(),
    append: getMessageListSchema(),
    replaceMessages: getMessageListSchema(),
    context: v.record(v.string(), v.unknown()).optional(),
  })
);

/** What a route's `beforeStream` decided in the worker, for the host's run. */
export type HostAgentBeforeStream = InferSchema<
  ReturnType<typeof getHostAgentBeforeStreamSchema>
>;

/** The ids of a run that a worker already showed to `beforeStream`. */
export type HostAgentRunIds = Pick<HostAgentBeforeStream, "threadId" | "runId">;

/** Read a `beforeStream` outcome as plain data, or `undefined` when it is anything else. */
export function parseHostAgentBeforeStream(value: unknown): HostAgentBeforeStream | undefined {
  const parsed = getHostAgentBeforeStreamSchema().safeParse(value);
  if (!parsed.success) return undefined;
  const { prepend, append, replaceMessages, editedMessages } = parsed.data;
  try {
    const messages = JSON.stringify([prepend, append, replaceMessages, editedMessages]);
    if (encoder.encode(messages).byteLength > MAX_WORKER_BODY_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return parsed.data;
}

/** In the worker: make the outcome of `beforeStream` ready to hand over. */
export function createHostAgentBeforeStream(
  ids: HostAgentRunIds,
  result: AgUiBeforeStreamResult | undefined,
  editedMessages?: Message[],
): HostAgentBeforeStream | undefined {
  try {
    return parseHostAgentBeforeStream(structuredClone({
      ...ids,
      editedMessages,
      prepend: result?.prepend,
      append: result?.append,
      replaceMessages: result?.replaceMessages,
      context: result?.context,
    }));
  } catch {
    return undefined;
  }
}
