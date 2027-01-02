/**
 * Chat backend on the Veryfront Cloud Conversations and Runs APIs, which own every run.
 *
 * The app's server calls Cloud with one credential for all its users, so Cloud cannot tell them
 * apart. This backend records the owner when it creates a conversation and checks it before
 * every other call. The API has no operation that changes conversation metadata.
 */
import { Conversation, type ConversationDetails } from "#veryfront/conversations";
import { RESOURCE_NOT_FOUND } from "#veryfront/errors/error-registry.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { VeryfrontApiTransport } from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import { createRunsSdk, type RunsInput } from "#veryfront/runs/target/client.ts";
import { sha256Hex } from "./owner.ts";
import type { ChatBackend, ChatCallOptions, ChatRunStatus } from "./types.ts";

type CreateRunBody = RunsInput<"createRun">["body"];
type RunRuntime = NonNullable<Extract<CreateRunBody, { target: unknown }>["execution"]>["runtime"];

const ACTIVE_STATUSES: ChatRunStatus[] = ["pending", "running", "waiting"];
/** Conversation metadata field of the owner. The API filters lists by it. */
const OWNER_FIELD = "app_user_id";

/** Options of {@link createCloudChatBackend}. */
export interface CloudChatBackendOptions {
  /** Veryfront API transport with a credential that reads and writes the project. */
  transport: VeryfrontApiTransport<unknown>;
  /** Project UUID. */
  projectId: string;
  /** Agent that answers, for example `assistant`. */
  agentId: string;
  /**
   * User the conversations belong to, from `chatOwnerOf`. Take it from the verified session of
   * the request, never from its body.
   */
  owner: string;
  /** Where the agent runs. Defaults to the main branch. */
  runtime?: RunRuntime;
}

/** Create a {@link ChatBackend} for one user of the app. */
export function createCloudChatBackend(options: CloudChatBackendOptions): ChatBackend {
  const { transport, projectId, agentId, owner, runtime } = options;
  if (!owner) throw new TypeError("createCloudChatBackend requires an owner");
  const runs = createRunsSdk({ transport });

  // Users share the credential, so the API would match equal keys of different users.
  const ownKey = (key: string) => sha256Hex([owner, key]);

  const isOwn = (details: ConversationDetails) =>
    details.projectId === projectId && details.metadata?.[OWNER_FIELD] === owner;

  const openConversation = async (conversationId: string, callOptions?: ChatCallOptions) => {
    const conversation = await Conversation.get(conversationId, { transport, ...callOptions });
    if (!isOwn(detailsOf(conversation))) throw notFound("Conversation");
    return conversation;
  };

  const getRun: ChatBackend["getRun"] = async (runId, callOptions) => {
    const run = await runs.getRun({ path: { run_id: runId } }, callOptions);
    if (!run.conversation_id) throw notFound("Run");
    await openConversation(run.conversation_id, callOptions);
    return { id: run.id, conversationId: run.conversation_id, status: run.status };
  };

  const findActiveRun = async (conversationId: string, callOptions?: ChatCallOptions) => {
    const page = await runs.listConversationRuns({
      path: { conversation_id: conversationId },
      query: { status: ACTIVE_STATUSES, limit: 1 },
    }, callOptions);
    const run = page.data[0];
    return run ? { id: run.id, conversationId, status: run.status } : null;
  };

  return {
    async createConversation({ idempotencyKey, title }, callOptions) {
      const conversation = await Conversation.create({
        projectReference: projectId,
        idempotencyKey: await ownKey(idempotencyKey),
        title,
        metadata: { [OWNER_FIELD]: owner },
      }, { transport, ...callOptions });
      return detailsOf(conversation);
    },
    async listConversations(params, callOptions) {
      const page = await Conversation.list({
        ...params,
        projectReference: projectId,
        appUserId: owner,
      }, { transport, ...callOptions });
      // Check every row, so an API that does not know the filter cannot expose other users.
      return { data: page.data.map(detailsOf).filter(isOwn), pageInfo: page.pageInfo };
    },
    async getConversation(conversationId, callOptions) {
      return detailsOf(await openConversation(conversationId, callOptions));
    },
    async renameConversation(conversationId, title, callOptions) {
      const conversation = await openConversation(conversationId, callOptions);
      return detailsOf(await conversation.update({ title }, callOptions));
    },
    async deleteConversation(conversationId, callOptions) {
      await (await openConversation(conversationId, callOptions)).delete(callOptions);
    },
    async listMessages(conversationId, params, callOptions) {
      const conversation = await openConversation(conversationId, callOptions);
      return await conversation.listMessages(params, callOptions);
    },
    async sendMessage(conversationId, input, callOptions) {
      const conversation = await openConversation(conversationId, callOptions);
      return await conversation.createMessage(input, callOptions);
    },
    async startRun(conversationId, { idempotencyKey, messageId }, callOptions) {
      await openConversation(conversationId, callOptions);
      const key = await ownKey(idempotencyKey);
      try {
        const created = await runs.createRun({
          headers: { "Idempotency-Key": key },
          body: {
            project_id: projectId,
            conversation_id: conversationId,
            target: { type: "agent", id: agentId },
            // The API reads the history from the conversation. The admission names the message.
            input: { agent_id: agentId },
            config: { agent_admission: { mode: "project", input_message_id: messageId } },
            ...(runtime ? { execution: { runtime } } : {}),
          },
        }, callOptions);
        // A caller that cannot read the run receives a receipt, which names the UUID `run_id`.
        const id = "id" in created ? created.id : created.run_id;
        return { outcome: "started", run: { id, conversationId, status: created.status } };
      } catch (error) {
        // The API refuses a second run with a general validation error, so look for the first.
        if (!hasStatus(error, 400)) throw error;
        const activeRun = await findActiveRun(conversationId, callOptions);
        if (!activeRun) throw error;
        return { outcome: "busy", activeRun };
      }
    },
    getRun,
    async getActiveRun(conversationId, callOptions) {
      await openConversation(conversationId, callOptions);
      return await findActiveRun(conversationId, callOptions);
    },
    async *followRun(runId, { after, signal } = {}) {
      await getRun(runId, { signal });
      yield* runs.streamRunEvents({
        path: { run_id: runId },
        headers: after === undefined ? {} : { "Last-Event-ID": after },
      }, { signal });
    },
    async stopRun(runId, callOptions) {
      const run = await getRun(runId, callOptions);
      try {
        const stopped = await runs.cancelRun({
          path: { run_id: runId },
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }, callOptions);
        return { ...run, status: stopped.status };
      } catch (error) {
        // The API answers 409 when the run finished first. Other conflicts leave it active.
        if (!hasStatus(error, 409)) throw error;
        const current = await getRun(runId, callOptions);
        if (ACTIVE_STATUSES.includes(current.status)) throw error;
        return current;
      }
    },
  };
}

/** The same answer for a missing record and a record of another user. */
function notFound(record: string): VeryfrontError {
  return RESOURCE_NOT_FOUND.create({ detail: `${record} not found` });
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof VeryfrontError && error.status === status;
}

function detailsOf(conversation: Conversation): ConversationDetails {
  if (!conversation.details) throw new TypeError("The conversation was not read from the API");
  return conversation.details;
}
