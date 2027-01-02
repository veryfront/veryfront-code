import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { Conversation } from "#veryfront/conversations";
import { createCloudChatBackend } from "./cloud.ts";
import { FakeCloudChatApi } from "./cloud-api.test-helpers.ts";
import { chatBackendConformance } from "./conformance.test-helpers.ts";
import { chatOwnerOf } from "./owner.ts";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ENVIRONMENT_ID = "55555555-5555-4555-8555-555555555555";

// Every user shares the project credential, as on the app's server.
function backend(api: FakeCloudChatApi, owner = "ada") {
  return createCloudChatBackend({
    transport: api.transport("project-credential"),
    owner,
    projectId: PROJECT_ID,
    agentId: "assistant",
    runtime: { type: "environment", id: ENVIRONMENT_ID },
  });
}

async function withMessage(api: FakeCloudChatApi) {
  const chat = backend(api);
  const { id } = await chat.createConversation({ idempotencyKey: "c" });
  const parts = [{ type: "text", text: "Hello" }];
  const message = await chat.sendMessage(id, { idempotencyKey: "m", parts });
  return { chat, conversationId: id, messageId: message.id };
}

function harness(api: FakeCloudChatApi) {
  return {
    owner: backend(api),
    otherOwner: backend(api, "grace"),
    emit: (runId: string) => api.emit(runId),
    finish: (runId: string, status: "completed" | "failed") => api.finish(runId, status),
  };
}

chatBackendConformance("Cloud", () => harness(new FakeCloudChatApi()));

chatBackendConformance("Cloud without the owner filter", () => {
  const api = new FakeCloudChatApi();
  api.ignoreOwnerFilter = true;
  return harness(api);
});

describe("chatOwnerOf", () => {
  it("tells users apart without naming them", async () => {
    const ada = await chatOwnerOf({ issuer: "https://idp.example.com", subject: "ada" });
    assertMatch(ada, /^[0-9a-f]{64}$/);
    assertEquals(ada, await chatOwnerOf({ issuer: "https://idp.example.com", subject: "ada" }));
    const others = [
      { issuer: "https://idp.example.com", subject: "grace" },
      { issuer: "https://other.example.com", subject: "ada" },
      { issuer: "https://idp.example.comada", subject: "" },
    ];
    for (const other of others) assert(await chatOwnerOf(other) !== ada);
  });
});

describe("createCloudChatBackend", () => {
  it("requires an owner", () => {
    assertThrows(() => backend(new FakeCloudChatApi(), ""), TypeError);
  });

  it("only reads when the record belongs to another user", async () => {
    const api = new FakeCloudChatApi();
    const { chat, conversationId, messageId } = await withMessage(api);
    const result = await chat.startRun(conversationId, { idempotencyKey: "r", messageId });
    assert(result.outcome === "started");
    const sent = api.requests.length;
    const other = backend(api, "grace");
    const parts = [{ type: "text", text: "Hello" }];
    await assertRejects(() => other.deleteConversation(conversationId));
    await assertRejects(() => other.renameConversation(conversationId, "Taken"));
    await assertRejects(() => other.sendMessage(conversationId, { idempotencyKey: "m", parts }));
    await assertRejects(() => other.startRun(conversationId, { idempotencyKey: "r", messageId }));
    await assertRejects(() => other.stopRun(result.run.id));
    assertEquals(api.requests.slice(sent).filter(({ method }) => method !== "GET"), []);
  });

  it("hides conversations that the app did not create for a user", async () => {
    const api = new FakeCloudChatApi();
    const { id } = await Conversation.create(
      { projectReference: PROJECT_ID, title: "From Studio" },
      { transport: api.transport("project-credential") },
    );
    await assertRejects(() => backend(api).getConversation(id));
  });

  it("starts the configured agent on the stored message", async () => {
    const api = new FakeCloudChatApi();
    const { chat, conversationId, messageId } = await withMessage(api);
    await chat.startRun(conversationId, { idempotencyKey: "r", messageId });
    const request = api.requests.at(-1)!;
    assertMatch(request.headers.get("Idempotency-Key") ?? "", /^[0-9a-f]{64}$/);
    assertEquals(request.body, {
      project_id: PROJECT_ID,
      conversation_id: conversationId,
      target: { type: "agent", id: "assistant" },
      input: { agent_id: "assistant" },
      config: { agent_admission: { mode: "project", input_message_id: messageId } },
      execution: { runtime: { type: "environment", id: ENVIRONMENT_ID } },
    });
  });

  it("accepts the receipt of a caller that cannot read runs", async () => {
    const api = new FakeCloudChatApi();
    api.receiptsOnly = true;
    const { chat, conversationId, messageId } = await withMessage(api);
    const result = await chat.startRun(conversationId, { idempotencyKey: "r", messageId });
    assert(result.outcome === "started");
    assertEquals(result.run, { id: result.run.id, conversationId, status: "running" });
    assertEquals((await chat.getRun(result.run.id)).id, result.run.id);
  });

  it("does not call a validation error busy when no run is active", async () => {
    const api = new FakeCloudChatApi();
    const { chat, conversationId } = await withMessage(api);
    const error = await assertRejects(
      () => chat.startRun(conversationId, { idempotencyKey: "r", messageId: PROJECT_ID }),
    );
    assert(error instanceof VeryfrontError);
    assertEquals(error.status, 400);
  });

  it("passes a stop conflict on while the run is still active", async () => {
    const api = new FakeCloudChatApi();
    const { chat, conversationId, messageId } = await withMessage(api);
    const result = await chat.startRun(conversationId, { idempotencyKey: "r", messageId });
    assert(result.outcome === "started");
    api.cancelConflict = true;
    const error = await assertRejects(() => chat.stopRun(result.run.id));
    assert(error instanceof VeryfrontError);
    assertEquals(error.status, 409);
  });
});
