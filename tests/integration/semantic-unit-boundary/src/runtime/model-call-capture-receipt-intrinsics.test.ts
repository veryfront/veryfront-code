import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  readModelCallCaptureReceipt,
  readModelCallCaptureWireReceipt,
} from "#veryfront/runtime/model-call-capture-receipt.ts";

// Moved from src/runtime/model-call-capture-receipt.test.ts: this case
// replaces Array.prototype intrinsics.
const receipt = {
  eventId: "9007199254740993",
  projectId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  modelCallId: "33333333-3333-4333-8333-333333333333",
};

const embeddingReceipt = { ...receipt, kind: "embedding", requestSha256: "a".repeat(64) };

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
