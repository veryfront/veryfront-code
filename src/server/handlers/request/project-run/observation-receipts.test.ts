import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import type { AgentRunModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { validateProjectRunObservationReceipt } from "./observation-receipts.ts";

const owner = {
  projectId: "aaaa0000-0000-4000-8000-000000000001",
  canonicalRunId: "bbbb0000-0000-4000-8000-000000000002",
};
const modelCallId = "cccc0000-0000-4000-8000-000000000003";
const capture = {
  project_id: owner.projectId.toUpperCase(),
  run_id: owner.canonicalRunId.toUpperCase(),
  event_id: "event-1",
  model_call_id: modelCallId.toUpperCase(),
};

describe("project run observation receipts", () => {
  it("indexes a frozen capture by normalized model call ID and returns the original receipt", () => {
    const receipts = createPrivateMap<string, AgentRunModelCallCaptureReceipt>();
    const body = {
      run_id: owner.canonicalRunId,
      model_call_captures: [capture],
      latest_event_id: 7,
    };
    const result = validateProjectRunObservationReceipt(owner, "events", [], body, receipts);
    assertEquals(result === body, true);
    assertEquals(receipts.get(modelCallId)?.eventId, "event-1");
    assertEquals(Object.isFrozen(receipts.get(modelCallId)), true);
  });

  it("rejects malformed, misdirected and wrong-project receipts", () => {
    for (
      const body of [
        [],
        { run_id: "other" },
        { run_id: owner.canonicalRunId, model_call_captures: {} },
        {
          run_id: owner.canonicalRunId,
          model_call_captures: [{ ...capture, project_id: modelCallId }],
        },
      ]
    ) {
      const receipts = createPrivateMap<string, AgentRunModelCallCaptureReceipt>();
      assertThrows(
        () => validateProjectRunObservationReceipt(owner, "events", [], body, receipts),
        DurableRunEventPersistenceError,
      );
      assertEquals(receipts.get(modelCallId), undefined);
    }
  });

  it("requires the embedding endpoint and the matching request digest", () => {
    const model = "text-embedding-3-small";
    const embedding = buildEmbeddingCallDescriptor(
      "openai",
      model,
      JSON.stringify({ model, input: ["document"] }),
    );
    const verify = (endpoint: "events" | "embedding-contexts", request_sha256: string) =>
      validateProjectRunObservationReceipt(
        owner,
        endpoint,
        [{ modelCallId, embedding }],
        {
          run_id: owner.canonicalRunId,
          model_call_captures: [{ ...capture, kind: "embedding", request_sha256 }],
        },
        createPrivateMap<string, AgentRunModelCallCaptureReceipt>(),
      );
    assertThrows(() => verify("events", embedding.requestSha256), DurableRunEventPersistenceError);
    assertThrows(
      () => verify("embedding-contexts", "0".repeat(64)),
      DurableRunEventPersistenceError,
    );
    assertEquals(
      verify("embedding-contexts", embedding.requestSha256).run_id,
      owner.canonicalRunId,
    );
  });
});
