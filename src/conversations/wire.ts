/**
 * Maps SDK inputs to the REST spelling and REST results to the SDK spelling. Message parts
 * and metadata pass through unchanged in both directions.
 */
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import type { ConversationsWireInput } from "./request.ts";
import type {
  ConversationBranchSelection,
  ConversationDetails,
  ConversationMessage,
  ConversationMessagePart,
  ConversationMessageRole,
  ConversationMessageSenderType,
  ConversationMessageStatus,
  ConversationPageInfo,
  ConversationPageOf,
  ConversationParticipant,
  ConversationParticipantRole,
  ConversationParticipantSummary,
  ConversationParticipantType,
  ConversationReadState,
  ConversationStatus,
  CreateConversationInitialMessageInput,
  CreateConversationInput,
  CreateConversationMessageBranchInput,
  CreateConversationMessageInput,
  CreateConversationParticipantInput,
  ListConversationMessagesParams,
  ListConversationsParams,
  UpdateConversationInput,
} from "./types.ts";

type Wire = Record<string, unknown>;

/** The documented values of each closed union. A missing value is a type error. */
const CONVERSATION_STATUSES: Record<ConversationStatus, true> = {
  active: true,
  archived: true,
  deleted: true,
};
const MESSAGE_ROLES: Record<ConversationMessageRole, true> = {
  user: true,
  assistant: true,
  tool: true,
};
const MESSAGE_STATUSES: Record<ConversationMessageStatus, true> = {
  pending: true,
  streaming: true,
  completed: true,
  failed: true,
  cancelled: true,
};
const MESSAGE_SENDER_TYPES: Record<ConversationMessageSenderType, true> = {
  user: true,
  webhook: true,
  service_account: true,
  integration: true,
  agent: true,
  system: true,
};
const PARTICIPANT_TYPES: Record<ConversationParticipantType, true> = {
  user: true,
  agent: true,
};
const PARTICIPANT_ROLES: Record<ConversationParticipantRole, true> = {
  owner: true,
  member: true,
  viewer: true,
};

/** Copy the defined fields of an input into a wire body under their REST names. */
function defined(fields: Record<string, unknown>): Wire {
  const body: Wire = {};
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) body[name] = value;
  }
  return body;
}

/** Reject a success body that does not have the documented shape. The value is not echoed. */
function invalid(field: string, expected: string): never {
  throw API_CLIENT_ERROR.create({
    detail: `The conversations API returned an invalid response: ${field} must be ${expected}`,
    status: 502,
    context: { field },
  });
}

function isObject(value: unknown): value is Wire {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(wire: Wire, field: string): string {
  const value = wire[field];
  if (typeof value !== "string") invalid(field, "a string");
  return value;
}

/** A field that holds one of the documented values of a closed union. */
function oneOf<T extends string>(wire: Wire, field: string, values: Record<T, true>): T {
  const value = wire[field];
  if (typeof value !== "string" || !Object.hasOwn(values, value)) {
    invalid(field, "a documented value");
  }
  return value as T;
}

/** A closed-union field that the API may omit; `fallback` is its documented default. */
function oneOfOr<T extends string>(
  wire: Wire,
  field: string,
  values: Record<T, true>,
  fallback: T,
): T {
  return wire[field] === undefined ? fallback : oneOf(wire, field, values);
}

function num(wire: Wire, field: string): number {
  const value = wire[field];
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(field, "a number");
  return value;
}

/** A string field that the API may omit or send as `null`. */
function optStr(wire: Wire, field: string): string | null {
  const value = wire[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid(field, "a string or null");
  return value;
}

/** A string field that the API always sends, as a string or `null`. */
function nullableStr(wire: Wire, field: string): string | null {
  if (!(field in wire)) invalid(field, "a string or null");
  return optStr(wire, field);
}

/** An object field that the API may omit or send as `null`. */
function optObj(wire: Wire, field: string): Wire | null {
  const value = wire[field];
  if (value === undefined || value === null) return null;
  if (!isObject(value)) invalid(field, "an object or null");
  return value;
}

function objects(value: unknown, field: string): Wire[] {
  if (!Array.isArray(value) || !value.every(isObject)) invalid(field, "an array of objects");
  return value;
}

/** Message parts pass through unchanged; each must carry its string `type` discriminator. */
function parts(value: unknown): ConversationMessagePart[] {
  const items = objects(value, "parts");
  if (!items.every((item) => typeof item.type === "string")) invalid("parts.type", "a string");
  return items as ConversationMessagePart[];
}

function userMessageFields(input: CreateConversationInitialMessageInput): Wire {
  return defined({
    role: "user",
    parts: input.parts,
    composing_user_id: input.composingUserId,
    idempotency_key: input.idempotencyKey,
    metadata: input.metadata,
  });
}

/** Query of `listConversations`. */
export function toListConversationsQuery(
  params: ListConversationsParams,
): ConversationsWireInput["query"] {
  // Older JavaScript clients must not receive an unfiltered page by accident.
  if ("type" in params && params.type !== undefined) {
    throw new TypeError(
      "Conversation.list no longer supports type. Filter by agentId or participantIds.",
    );
  }
  return {
    project_reference: params.projectReference,
    participant_ids: params.participantIds?.length ? params.participantIds.join(",") : undefined,
    agent_id: params.agentId,
    user_id: params.userId,
    app_user_id: params.appUserId,
    search: params.search,
    sort_by: params.sortBy,
    sort_order: params.sortOrder,
    cursor: params.cursor,
    limit: params.limit,
  };
}

/** Query of `listConversationMessages`. */
export function toListMessagesQuery(
  params: ListConversationMessagesParams,
): ConversationsWireInput["query"] {
  return { cursor: params.cursor, limit: params.limit };
}

/** Body of `createConversation`. */
export function toCreateConversationBody(input: CreateConversationInput): Wire {
  // Dropping a child category would create an ordinary conversation instead.
  if ("type" in input && input.type !== undefined && input.type !== "chat") {
    throw new TypeError(
      "Conversation.create no longer supports type. Omit it for chat or use run admission for a child.",
    );
  }
  return defined({
    project_reference: input.projectReference,
    title: input.title,
    metadata: input.metadata,
    idempotency_key: input.idempotencyKey,
    initial_message: input.initialMessage ? userMessageFields(input.initialMessage) : undefined,
  });
}

/** Body of `updateConversation`. */
export function toUpdateConversationBody(input: UpdateConversationInput): Wire {
  return defined({
    title: input.title,
    summary: input.summary,
    status: input.status,
    project_reference: input.projectReference,
  });
}

/** Body of `createConversationMessage`. */
export function toCreateMessageBody(input: CreateConversationMessageInput): Wire {
  return { ...userMessageFields(input), ...defined({ parent_id: input.parentId }) };
}

/** Body of `createConversationMessageBranch`. */
export function toCreateMessageBranchBody(input: CreateConversationMessageBranchInput): Wire {
  return defined({ parts: input.parts, composing_user_id: input.composingUserId });
}

/** Body of `createConversationParticipant`. */
export function toCreateParticipantBody(input: CreateConversationParticipantInput): Wire {
  return defined({ user_id: input.userId, role: input.role });
}

function fromParticipantSummary(wire: Wire): ConversationParticipantSummary {
  return {
    id: str(wire, "id"),
    participantId: optStr(wire, "participant_id"),
    participantType: oneOfOr(wire, "participant_type", PARTICIPANT_TYPES, "user"),
    userId: optStr(wire, "user_id"),
    agentId: optStr(wire, "agent_id"),
    displayName: optStr(wire, "display_name"),
    avatarUrl: optStr(wire, "avatar_url"),
    role: oneOf(wire, "role", PARTICIPANT_ROLES),
  };
}

/** A conversation in the SDK spelling. */
export function fromConversation(wire: Wire): ConversationDetails {
  const participants = wire.participants === undefined
    ? []
    : objects(wire.participants, "participants");
  return {
    id: str(wire, "id"),
    projectId: optStr(wire, "project_id"),
    title: optStr(wire, "title"),
    summary: optStr(wire, "summary"),
    status: oneOf(wire, "status", CONVERSATION_STATUSES),
    currentNode: optStr(wire, "current_node"),
    messageCount: num(wire, "message_count"),
    lastMessageAt: optStr(wire, "last_message_at"),
    metadata: optObj(wire, "metadata"),
    createdBy: optStr(wire, "created_by"),
    archivedAt: optStr(wire, "archived_at"),
    createdAt: str(wire, "created_at"),
    updatedAt: str(wire, "updated_at"),
    participants: participants.map(fromParticipantSummary),
    ...("initial_message_id" in wire
      ? { initialMessageId: optStr(wire, "initial_message_id") }
      : {}),
  };
}

/** A message in the SDK spelling. */
export function fromMessage(wire: Wire): ConversationMessage {
  return {
    id: str(wire, "id"),
    conversationId: str(wire, "conversation_id"),
    parentId: optStr(wire, "parent_id"),
    seq: num(wire, "seq"),
    role: oneOf(wire, "role", MESSAGE_ROLES),
    createdBy: optStr(wire, "created_by"),
    senderType: oneOfOr(wire, "sender_type", MESSAGE_SENDER_TYPES, "user"),
    senderId: optStr(wire, "sender_id"),
    senderDisplayName: optStr(wire, "sender_display_name"),
    parts: parts(wire.parts),
    model: optStr(wire, "model"),
    runUsage: optObj(wire, "run_usage"),
    tokenUsage: optObj(wire, "token_usage"),
    finishReason: optStr(wire, "finish_reason"),
    costCredits: optStr(wire, "cost_credits"),
    status: oneOf(wire, "status", MESSAGE_STATUSES),
    editedAt: optStr(wire, "edited_at"),
    idempotencyKey: optStr(wire, "idempotency_key"),
    metadata: optObj(wire, "metadata"),
    createdAt: str(wire, "created_at"),
    updatedAt: optStr(wire, "updated_at"),
  };
}

/** A participant in the SDK spelling. */
export function fromParticipant(wire: Wire): ConversationParticipant {
  return {
    ...fromParticipantSummary(wire),
    conversationId: str(wire, "conversation_id"),
    lastReadMessageId: optStr(wire, "last_read_message_id"),
    notificationPreference: str(wire, "notification_preference"),
    joinedAt: str(wire, "joined_at"),
  };
}

/** A read state in the SDK spelling. The REST body does not name the conversation. */
export function fromReadState(wire: Wire, conversationId: string): ConversationReadState {
  return {
    conversationId,
    lastReadMessageId: nullableStr(wire, "last_read_message_id"),
    unreadCount: num(wire, "unread_count"),
  };
}

/** A branch selection in the SDK spelling. */
export function fromBranchSelection(wire: Wire): ConversationBranchSelection {
  return { messageId: nullableStr(wire, "message_id") };
}

function fromPageInfo(wire: unknown): ConversationPageInfo {
  if (!isObject(wire)) invalid("page_info", "an object");
  return {
    self: optStr(wire, "self"),
    first: optStr(wire, "first"),
    // A page without `next` would read as the last page, so the cursor must be present.
    next: nullableStr(wire, "next"),
    prev: optStr(wire, "prev"),
  };
}

/**
 * A page in the SDK spelling, with each item mapped by `item`. A body without a `data` array
 * or a `page_info` object is rejected, so it cannot read as an empty list.
 */
export function fromPage<T>(wire: Wire, item: (wire: Wire) => T): ConversationPageOf<T> {
  const data = objects(wire.data, "data");
  return { data: data.map(item), pageInfo: fromPageInfo(wire.page_info) };
}
