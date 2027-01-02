/** Chat backend on the Veryfront Cloud Conversations and Runs APIs, which own every run. */
import { Conversation, type ConversationDetails } from "#veryfront/conversations";
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { VeryfrontApiTransport } from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import { createRunsSdk, type RunsInput } from "#veryfront/runs/target/client.ts";
import type { ChatBackend, ChatRun, ChatRunStatus } from "./types.ts";

type CreateRunBody = RunsInput<"createRun">["body"];
type RunRuntime = NonNullable<Extract<CreateRunBody, { target: unknown }>["execution"]>["runtime"];

const ACTIVE_STATUSES: ChatRunStatus[] = ["pending", "running", "waiting"];

/** Options of {@link createCloudChatBackend}. */
export interface CloudChatBackendOptions {
  /**
   * Veryfront API transport. Its credential is the owner of the conversations. A project-wide
   * credential reads every conversation of the project, so never use one for separate users.
   */
  transport: VeryfrontApiTransport<unknown>;
  /** Project UUID. */
  projectId: string;
  /** Agent that answers, for example `assistant`. */
  agentId: string;
  /** Where the agent runs. Defaults to the main branch. */
  runtime?: RunRuntime;
}

/** Create a {@link ChatBackend} for the owner of the transport's credential. */
export function createCloudChatBackend(options: CloudChatBackendOptions): ChatBackend {
  const { transport, projectId, agentId, runtime } = options;
  const runs = createRunsSdk({ transport });
  const attach = (conversationId: string) => Conversation.attach(conversationId, { transport });

  const getRun: ChatBackend["getRun"] = async (runId, callOptions) =>
    toChatRun(await runs.getRun({ path: { run_id: runId } }, callOptions));

  const getActiveRun: ChatBackend["getActiveRun"] = async (conversationId, callOptions) => {
    const page = await runs.listConversationRuns({
      path: { conversation_id: conversationId },
      query: { status: ACTIVE_STATUSES, limit: 1 },
    }, callOptions);
    const run = page.data[0];
    return run ? toChatRun(run) : null;
  };

  return {
    async createConversation({ idempotencyKey, title }, callOptions) {
      return detailsOf(
        await Conversation.create({ projectReference: projectId, idempotencyKey, title }, {
          transport,
          ...callOptions,
        }),
      );
    },
    async listConversations(params, callOptions) {
      const page = await Conversation.list({ ...params, projectReference: projectId }, {
        transport,
        ...callOptions,
      });
      return { data: page.data.map(detailsOf), pageInfo: page.pageInfo };
    },
    async getConversation(conversationId, callOptions) {
      return detailsOf(await Conversation.get(conversationId, { transport, ...callOptions }));
    },
    async renameConversation(conversationId, title, callOptions) {
      return detailsOf(await attach(conversationId).update({ title }, callOptions));
    },
    async deleteConversation(conversationId, callOptions) {
      await attach(conversationId).delete(callOptions);
    },
    async listMessages(conversationId, params, callOptions) {
      return await attach(conversationId).listMessages(params, callOptions);
    },
    async sendMessage(conversationId, input, callOptions) {
      return await attach(conversationId).createMessage(input, callOptions);
    },
    async startRun(conversationId, { idempotencyKey, messageId }, callOptions) {
      try {
        const created = await runs.createRun({
          headers: { "Idempotency-Key": idempotencyKey },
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
        const activeRun = await getActiveRun(conversationId, callOptions);
        if (!activeRun) throw error;
        return { outcome: "busy", activeRun };
      }
    },
    getRun,
    getActiveRun,
    followRun(runId, { after, signal } = {}) {
      return runs.streamRunEvents({
        path: { run_id: runId },
        headers: after === undefined ? {} : { "Last-Event-ID": after },
      }, { signal });
    },
    async stopRun(runId, callOptions) {
      try {
        return toChatRun(
          await runs.cancelRun({
            path: { run_id: runId },
            headers: { "Idempotency-Key": crypto.randomUUID() },
          }, callOptions),
        );
      } catch (error) {
        // The API answers 409 when the run finished first. Other conflicts leave it active.
        if (!hasStatus(error, 409)) throw error;
        const run = await getRun(runId, callOptions);
        if (ACTIVE_STATUSES.includes(run.status)) throw error;
        return run;
      }
    },
  };
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof VeryfrontError && error.status === status;
}

function detailsOf(conversation: Conversation): ConversationDetails {
  if (!conversation.details) throw new TypeError("The conversation was not read from the API");
  return conversation.details;
}

function toChatRun(
  run: { id: string; conversation_id?: string; status: ChatRunStatus },
): ChatRun {
  if (!run.conversation_id) {
    throw API_CLIENT_ERROR.create({
      detail: "The runs API returned a run without a conversation",
      status: 502,
    });
  }
  return { id: run.id, conversationId: run.conversation_id, status: run.status };
}
