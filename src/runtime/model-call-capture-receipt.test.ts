import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getCurrentVeryfrontCloudModelCallCapture,
  runWithVeryfrontCloudModelCallCapture,
} from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  getModelCallCaptureReceiptSchema,
  getModelCallCaptureWireReceiptSchema,
  readModelCallCaptureReceipt,
  readModelCallCaptureWireReceipt,
} from "./model-call-capture-receipt.ts";

const receipt = {
  eventId: "9007199254740993",
  projectId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  modelCallId: "33333333-3333-4333-8333-333333333333",
};

describe("model call capture receipt", () => {
  it("preserves exact occurrence identity without converting it to a number", () => {
    assertEquals(getModelCallCaptureReceiptSchema().parse(receipt), receipt);
  });

  it("rejects absent binding fields, cursor substitutes, and additional authority claims", () => {
    for (
      const value of [
        { ...receipt, eventId: 9007199254740992 },
        { ...receipt, eventId: "" },
        { ...receipt, modelCallId: "caller-selected" },
        { ...receipt, modelCallId: "11111111-1111-0111-0111-111111111111" },
        { ...receipt, projectId: undefined },
        { ...receipt, runId: undefined },
        { ...receipt, latestEventId: 9 },
        { ...receipt, canReadInput: true },
      ]
    ) {
      assertThrows(() => getModelCallCaptureReceiptSchema().parse(value));
      assertEquals(readModelCallCaptureReceipt(value), undefined);
    }
  });
});

const embeddingReceipt = { ...receipt, kind: "embedding", requestSha256: "a".repeat(64) };

describe("embedding model call capture receipt", () => {
  it("retains its kind and exact request hash through both parsers", () => {
    assertEquals(getModelCallCaptureReceiptSchema().parse(embeddingReceipt), embeddingReceipt);
    assertEquals(
      getModelCallCaptureWireReceiptSchema().parse({
        event_id: receipt.eventId,
        project_id: receipt.projectId,
        run_id: receipt.runId,
        model_call_id: receipt.modelCallId,
        kind: "embedding",
        request_sha256: embeddingReceipt.requestSha256,
      }),
      embeddingReceipt,
    );
  });

  it("rejects incomplete, cross-kind and unknown authority fields", () => {
    for (
      const value of [
        { ...embeddingReceipt, kind: "chat" },
        { ...embeddingReceipt, kind: undefined },
        { ...embeddingReceipt, requestSha256: undefined },
        { ...embeddingReceipt, requestSha256: "A".repeat(64) },
        { ...embeddingReceipt, requestSha256: "a".repeat(63) },
        { ...embeddingReceipt, extra: true },
      ]
    ) {
      assertThrows(() => getModelCallCaptureReceiptSchema().parse(value));
      assertEquals(readModelCallCaptureReceipt(value), undefined);
    }
    const wire = {
      event_id: receipt.eventId,
      project_id: receipt.projectId,
      run_id: receipt.runId,
      model_call_id: receipt.modelCallId,
    };
    for (
      const value of [
        { ...wire, request_sha256: "a".repeat(64) },
        { ...wire, kind: "embedding" },
        { ...wire, kind: "chat", request_sha256: "a".repeat(64) },
        { ...wire, kind: "embedding", request_sha256: "A".repeat(64) },
        { ...wire, extra: true },
      ]
    ) assertThrows(() => getModelCallCaptureWireReceiptSchema().parse(value));
  });
});

it("copies and freezes the embedding request binding in the private capture scope", () => {
  const original = getModelCallCaptureReceiptSchema().parse(embeddingReceipt);
  runWithVeryfrontCloudModelCallCapture({ receipt: original, assertActive() {} }, () => {
    if (!("kind" in original)) throw new Error("Expected embedding receipt");
    original.requestSha256 = "b".repeat(64);
    const stored = getCurrentVeryfrontCloudModelCallCapture();
    assertEquals(stored, embeddingReceipt);
    assertEquals(Object.isFrozen(stored), true);
  });
  assertEquals(getCurrentVeryfrontCloudModelCallCapture(), undefined);
});

it("host wire parser preserves bindings while array intrinsics are replaced", () => {
  const originalIterator = Array.prototype[Symbol.iterator];
  const originalMap = Array.prototype.map;
  const wire = {
    event_id: receipt.eventId,
    project_id: receipt.projectId,
    run_id: receipt.runId,
    model_call_id: receipt.modelCallId,
    kind: "embedding",
    request_sha256: "a".repeat(64),
  };
  let parsed: unknown;
  try {
    Array.prototype[Symbol.iterator] = function () {
      return originalIterator.call([]);
    };
    Array.prototype.map = () => [];
    parsed = readModelCallCaptureWireReceipt(wire);
    const internal = readModelCallCaptureReceipt(embeddingReceipt);
    if (
      internal === undefined || !("kind" in internal) || internal.requestSha256 !== "a".repeat(64)
    ) {
      throw new Error("Internal receipt reader lost embedding request binding");
    }
  } finally {
    Array.prototype[Symbol.iterator] = originalIterator;
    Array.prototype.map = originalMap;
  }
  assertEquals(parsed, embeddingReceipt);
  assertEquals(readModelCallCaptureWireReceipt({ ...wire, extra: true }), undefined);
  let getterCalls = 0;
  Object.defineProperty(wire, "request_sha256", {
    enumerable: true,
    get() {
      getterCalls++;
      return "a".repeat(64);
    },
  });
  assertEquals(readModelCallCaptureWireReceipt(wire), undefined);
  assertEquals(getterCalls, 0);
});
