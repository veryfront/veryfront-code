import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { createCloudChatBackend } from "./cloud.ts";
import { FakeCloudChatApi } from "./cloud-api.test-helpers.ts";
import { chatBackendConformance } from "./conformance.test-helpers.ts";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ENVIRONMENT_ID = "55555555-5555-4555-8555-555555555555";

function backend(api: FakeCloudChatApi, owner = "ada") {
  return createCloudChatBackend({
    transport: api.transport(owner),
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

chatBackendConformance("Cloud", () => {
  const api = new FakeCloudChatApi();
  return {
    owner: backend(api),
    otherOwner: backend(api, "grace"),
    emit: (runId) => api.emit(runId),
    finish: (runId, status) => api.finish(runId, status),
  };
});

describe("createCloudChatBackend", () => {
  it("starts the configured agent on the stored message", async () => {
    const api = new FakeCloudChatApi();
    const { chat, conversationId, messageId } = await withMessage(api);
    await chat.startRun(conversationId, { idempotencyKey: "r", messageId });
    const request = api.requests.at(-1)!;
    assertEquals(request.headers.get("Idempotency-Key"), "r");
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
