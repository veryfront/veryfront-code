/** The guarantees of `ChatBackend`, as one suite that every backend runs. */
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { ConversationPageOf } from "#veryfront/conversations";
import type { RunStreamFrame } from "#veryfront/runs/target/client.ts";
import type { ChatBackend } from "./types.ts";

/** A fresh system under test, with two owners and control over its agent. */
export interface ChatBackendHarness {
  owner: ChatBackend;
  otherOwner: ChatBackend;
  /** Make the agent of a run store one event. */
  emit(runId: string): void | Promise<void>;
  /** End a run the way its agent does. */
  finish(runId: string, status: "completed" | "failed"): void | Promise<void>;
}

const PARTS = [{ type: "text", text: "Hello" }];
const MISSING_ID = "99999999-9999-4999-8999-999999999999";

async function assertStatus(call: () => Promise<unknown>, statuses: number[]): Promise<void> {
  const error = await assertRejects(call);
  assert(error instanceof VeryfrontError);
  assert(statuses.includes(error.status), `unexpected status ${error.status}`);
}

async function readAll(events: AsyncIterable<RunStreamFrame>): Promise<(string | null)[]> {
  const ids: (string | null)[] = [];
  for await (const event of events) ids.push(event.id);
  return ids;
}

async function startedRun(chat: ChatBackend) {
  const conversation = await chat.createConversation({ idempotencyKey: "conversation" });
  const message = await chat.sendMessage(conversation.id, {
    idempotencyKey: "message",
    parts: PARTS,
  });
  const result = await chat.startRun(conversation.id, {
    idempotencyKey: "run",
    messageId: message.id,
  });
  assert(result.outcome === "started");
  return { conversation, message, run: result.run };
}

/** Register the conformance suite for one backend. */
export function chatBackendConformance(name: string, create: () => ChatBackendHarness): void {
  describe(`${name} chat backend conformance`, () => {
    it("creates, lists, renames and deletes a conversation", async () => {
      const { owner } = create();
      const created = await owner.createConversation({ idempotencyKey: "a", title: "First" });
      await owner.sendMessage(created.id, { idempotencyKey: "m", parts: PARTS });
      assertEquals((await owner.getConversation(created.id)).title, "First");
      assertEquals((await owner.renameConversation(created.id, "Second")).title, "Second");
      assertEquals((await owner.listConversations()).data.map((item) => item.title), ["Second"]);
      await owner.deleteConversation(created.id);
      assertEquals((await owner.listConversations()).data, []);
      await assertStatus(() => owner.getConversation(created.id), [404]);
    });

    it("pages conversations and messages without gaps or repeats", async () => {
      const { owner } = create();
      const conversationIds: string[] = [];
      for (const key of ["a", "b", "c"]) {
        const { id } = await owner.createConversation({ idempotencyKey: key });
        await owner.sendMessage(id, { idempotencyKey: "m", parts: PARTS });
        conversationIds.push(id);
      }
      const firstId = conversationIds[0]!;
      const messageIds: string[] = [];
      for (const key of ["m", "n", "o"]) {
        const input = { idempotencyKey: key, parts: PARTS };
        messageIds.push((await owner.sendMessage(firstId, input)).id);
      }
      const collect = async (
        read: (cursor?: string) => Promise<ConversationPageOf<{ id: string }>>,
      ) => {
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await read(cursor);
          assert(page.data.length <= 2);
          ids.push(...page.data.map((item) => item.id));
          cursor = page.pageInfo.next ?? undefined;
        } while (cursor);
        return ids.toSorted();
      };
      assertEquals(
        await collect((cursor) => owner.listConversations({ cursor, limit: 2 })),
        conversationIds.toSorted(),
      );
      assertEquals(
        await collect((cursor) => owner.listMessages(firstId, { cursor, limit: 2 })),
        messageIds.toSorted(),
      );
    });

    it("returns the same records when a call is retried", async () => {
      const { owner } = create();
      const { conversation, message, run } = await startedRun(owner);
      const again = await startedRun(owner);
      assertEquals(again.conversation.id, conversation.id);
      assertEquals(again.message.id, message.id);
      assertEquals(again.run.id, run.id);
      assertEquals((await owner.listMessages(conversation.id)).data.length, 1);
    });

    it("rejects an idempotency key reused with other input", async () => {
      const { owner } = create();
      const { conversation } = await startedRun(owner);
      const parts = [{ type: "text", text: "Something else" }];
      await assertStatus(
        () => owner.sendMessage(conversation.id, { idempotencyKey: "message", parts }),
        [409],
      );
    });

    it("allows one active run in a conversation", async () => {
      const harness = create();
      const { owner } = harness;
      const { conversation, run } = await startedRun(owner);
      const next = await owner.sendMessage(conversation.id, { idempotencyKey: "2", parts: PARTS });
      const refused = await owner.startRun(conversation.id, {
        idempotencyKey: "run-2",
        messageId: next.id,
      });
      assert(refused.outcome === "busy");
      assertEquals(refused.activeRun.id, run.id);
      assertEquals((await owner.getActiveRun(conversation.id))?.id, run.id);

      await harness.finish(run.id, "completed");
      assertEquals(await owner.getActiveRun(conversation.id), null);
      const started = await owner.startRun(conversation.id, {
        idempotencyKey: "run-3",
        messageId: next.id,
      });
      assertEquals(started.outcome, "started");
    });

    it("rejects a run on a message that does not exist", async () => {
      const { owner } = create();
      const { id } = await owner.createConversation({ idempotencyKey: "a" });
      const input = { idempotencyKey: "r", messageId: MISSING_ID };
      await assertStatus(() => owner.startRun(id, input), [400, 404]);
    });

    it("replays events after a position without gaps or repeats", async () => {
      const harness = create();
      const { run } = await startedRun(harness.owner);
      for (let count = 0; count < 3; count++) await harness.emit(run.id);
      await harness.finish(run.id, "completed");
      const all = await readAll(harness.owner.followRun(run.id));
      assert(all.length >= 4);
      assertEquals(new Set(all).size, all.length);
      for (const [index, id] of all.entries()) {
        assert(id !== null);
        const rest = await readAll(harness.owner.followRun(run.id, { after: id }));
        assertEquals(rest, all.slice(index + 1));
      }
    });

    it("keeps a run going when its follower leaves, and lets it follow again", async () => {
      const harness = create();
      const { owner } = harness;
      const { run } = await startedRun(owner);
      await harness.emit(run.id);
      let last: string | null = null;
      for await (const event of owner.followRun(run.id)) {
        last = event.id;
        break;
      }
      assert(last !== null);
      assert(!["completed", "failed", "cancelled"].includes((await owner.getRun(run.id)).status));

      const rest = readAll(owner.followRun(run.id, { after: last }));
      await harness.emit(run.id);
      await harness.finish(run.id, "completed");
      const received = await rest;
      const all = await readAll(owner.followRun(run.id));
      assertEquals([last, ...received], all);
      assertEquals((await owner.getRun(run.id)).status, "completed");
    });

    it("stops a run once, and keeps the result of a finished run", async () => {
      const harness = create();
      const { owner } = harness;
      const { conversation, message, run } = await startedRun(owner);
      assertEquals((await owner.stopRun(run.id)).id, run.id);
      assertEquals((await owner.getRun(run.id)).status, "cancelled");
      assertEquals((await owner.stopRun(run.id)).status, "cancelled");

      for (const status of ["completed", "failed"] as const) {
        const next = await owner.startRun(conversation.id, {
          idempotencyKey: status,
          messageId: message.id,
        });
        assert(next.outcome === "started");
        await harness.finish(next.run.id, status);
        assertEquals((await owner.stopRun(next.run.id)).status, status);
        assertEquals((await owner.getRun(next.run.id)).status, status);
      }
    });

    it("keeps equal idempotency keys of two owners apart", async () => {
      const { owner, otherOwner } = create();
      const first = await startedRun(owner);
      const second = await startedRun(otherOwner);
      assert(first.conversation.id !== second.conversation.id);
      assert(first.run.id !== second.run.id);
      const own = await otherOwner.listConversations();
      assertEquals(own.data.map((item) => item.id), [second.conversation.id]);
    });

    it("keeps the records of an owner from another owner", async () => {
      const { owner, otherOwner } = create();
      const { conversation, message, run } = await startedRun(owner);
      const id = conversation.id;
      const calls: (() => Promise<unknown>)[] = [
        () => otherOwner.getConversation(id),
        () => otherOwner.renameConversation(id, "Taken"),
        () => otherOwner.deleteConversation(id),
        () => otherOwner.listMessages(id),
        () => otherOwner.sendMessage(id, { idempotencyKey: "x", parts: PARTS }),
        () => otherOwner.startRun(id, { idempotencyKey: "x", messageId: message.id }),
        () => otherOwner.getActiveRun(id),
        () => otherOwner.getRun(run.id),
        () => otherOwner.stopRun(run.id),
        () => readAll(otherOwner.followRun(run.id)),
      ];
      for (const call of calls) await assertStatus(call, [403, 404]);
      assertEquals((await otherOwner.listConversations()).data, []);
      assertEquals((await owner.getConversation(id)).title, conversation.title);
      assertEquals((await owner.getActiveRun(id))?.id, run.id);
    });
  });
}
