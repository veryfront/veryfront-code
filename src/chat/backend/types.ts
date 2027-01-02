/**
 * The contract between a chat route and the system that stores its conversations and runs its
 * agent. A backend owns both, so a run continues when the browser disconnects.
 *
 * Records use the shapes of the conversations and runs clients. `chatBackendConformance` in
 * `conformance.test-helpers.ts` checks the guarantees below.
 */
import type {
  ConversationDetails,
  ConversationMessage,
  ConversationMessagePart,
  ConversationMetadata,
  ConversationPageOf,
} from "#veryfront/conversations";
import type { RunStreamFrame } from "#veryfront/runs/target/client.ts";

/** State of a run. `completed`, `failed` and `cancelled` are final. */
export type ChatRunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

/** One execution of the agent in a conversation. */
export interface ChatRun {
  id: string;
  conversationId: string;
  status: ChatRunStatus;
}

/** Input of {@link ChatBackend.createConversation}. */
export interface CreateChatConversationInput {
  /** A retry with the same key and input returns the same conversation. */
  idempotencyKey: string;
  title?: string;
}

/** Input of {@link ChatBackend.sendMessage}. */
export interface SendChatMessageInput {
  /** A retry with the same key and input returns the same message. */
  idempotencyKey: string;
  parts: ConversationMessagePart[];
  metadata?: ConversationMetadata;
}

/** Input of {@link ChatBackend.startRun}. */
export interface StartChatRunInput {
  /**
   * A retry with the same key and input returns the same run. A refused start can use up its
   * key, so start again with a new key after `busy`.
   */
  idempotencyKey: string;
  /** Stored user message that the run answers. */
  messageId: string;
}

/** Result of {@link ChatBackend.startRun}. A conversation has at most one active run. */
export type StartChatRunResult =
  | { outcome: "started"; run: ChatRun }
  | { outcome: "busy"; activeRun: ChatRun };

/** Paging of the list methods. */
export interface ChatPageParams {
  /** Opaque cursor from `pageInfo.next`. */
  cursor?: string;
  /** Page size, 1 to 100. */
  limit?: number;
}

/** Options of one backend call. */
export interface ChatCallOptions {
  /** Cancels this request. It never stops a run. */
  signal?: AbortSignal;
}

/** Options of {@link ChatBackend.followRun}. */
export interface FollowChatRunOptions extends ChatCallOptions {
  /** `id` of the last received event. Omit it to read from the first event. */
  after?: string;
}

/**
 * Conversations and runs of one owner, such as a signed-in user. Create a backend for each
 * owner. Access to a record of
 * another owner rejects with status 403 or 404, and lists leave it out.
 *
 * Failed calls reject with a `VeryfrontError`. Reusing an idempotency key with other input
 * rejects with status 409.
 */
export interface ChatBackend {
  createConversation(
    input: CreateChatConversationInput,
    options?: ChatCallOptions,
  ): Promise<ConversationDetails>;
  /** List conversations, latest first. Conversations without messages can be missing. */
  listConversations(
    params?: ChatPageParams,
    options?: ChatCallOptions,
  ): Promise<ConversationPageOf<ConversationDetails>>;
  getConversation(conversationId: string, options?: ChatCallOptions): Promise<ConversationDetails>;
  renameConversation(
    conversationId: string,
    title: string,
    options?: ChatCallOptions,
  ): Promise<ConversationDetails>;
  deleteConversation(conversationId: string, options?: ChatCallOptions): Promise<void>;
  listMessages(
    conversationId: string,
    params?: ChatPageParams,
    options?: ChatCallOptions,
  ): Promise<ConversationPageOf<ConversationMessage>>;

  /** Store a user message. It does not start a run. */
  sendMessage(
    conversationId: string,
    input: SendChatMessageInput,
    options?: ChatCallOptions,
  ): Promise<ConversationMessage>;
  /** Start the agent on a stored message. Resolves when the run is accepted, not finished. */
  startRun(
    conversationId: string,
    input: StartChatRunInput,
    options?: ChatCallOptions,
  ): Promise<StartChatRunResult>;
  getRun(runId: string, options?: ChatCallOptions): Promise<ChatRun>;
  /** The pending, running or waiting run of a conversation, for example after a page reload. */
  getActiveRun(conversationId: string, options?: ChatCallOptions): Promise<ChatRun | null>;
  /**
   * Replay the stored events of a run in order, then follow new ones. An event whose `id` is
   * `null` is live only and is not replayed.
   *
   * Iteration ends when the run finishes or the connection closes. Read the run to tell them
   * apart, and resume with `after`.
   */
  followRun(runId: string, options?: FollowChatRunOptions): AsyncIterable<RunStreamFrame>;
  /**
   * Ask a run to stop. Resolves with the run, unchanged when it had already finished. Only this
   * method stops a run: a closed `followRun` does not.
   */
  stopRun(runId: string, options?: ChatCallOptions): Promise<ChatRun>;
}

/** What the chat route reads of a stored conversation. */
export type SavedChat = Pick<ConversationDetails, "id" | "title" | "createdAt" | "updatedAt">;

/** What the chat route reads of a stored message. */
export type SavedChatMessage = Pick<
  ConversationMessage,
  "id" | "parentId" | "role" | "parts" | "status" | "createdAt"
>;

/**
 * The part of {@link ChatBackend} that a chat route uses. The route starts runs on its own agent
 * runtime.
 */
export interface DurableChatBackend
  extends
    Pick<ChatBackend, "deleteConversation" | "getRun" | "getActiveRun" | "followRun" | "stopRun"> {
  createConversation(
    input: CreateChatConversationInput,
    options?: ChatCallOptions,
  ): Promise<SavedChat>;
  listConversations(
    params?: ChatPageParams,
    options?: ChatCallOptions,
  ): Promise<{ data: SavedChat[]; pageInfo: { next: string | null } }>;
  getConversation(conversationId: string, options?: ChatCallOptions): Promise<SavedChat>;
  /** Every message of the conversation, oldest first. */
  readMessages(conversationId: string, options?: ChatCallOptions): Promise<SavedChatMessage[]>;
  sendMessage(
    conversationId: string,
    input: SendChatMessageInput,
    options?: ChatCallOptions,
  ): Promise<Pick<ConversationMessage, "id">>;
}
