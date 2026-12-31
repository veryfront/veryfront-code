import "#veryfront/schemas/_test-setup.ts";
import { assert, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { EXECUTOR_MAX_FRAME_BYTES } from "../executor/protocol.ts";
import {
  executorPersistenceJson,
  getExecutorPersistenceAckSchema,
  getExecutorPersistenceCapabilityIdsSchema,
} from "./executor-persistence-schema.ts";

describe("executor persistence", () => {
  it("keeps parent events and checkpoint capabilities separate", () => {
    const schema = getExecutorPersistenceCapabilityIdsSchema();
    const ids = {
      publishParentRunEvents: "events",
      toolExposureCheckpoint: "tools",
      providerReplayCheckpoint: "replay",
    };
    assert(schema.safeParse(ids).success);
    for (const duplicate of ["events", "tools"]) {
      assert(!schema.safeParse({ ...ids, providerReplayCheckpoint: duplicate }).success);
    }
    assert(!schema.safeParse({ ...ids, runId: "other" }).success);
  });
  it("requires a positive safe sequence and affirmative acknowledgement", () => {
    const schema = getExecutorPersistenceAckSchema();
    const ack = { acknowledged: true, sequence: Number.MAX_SAFE_INTEGER };
    assert(schema.safeParse(ack).success);
    assert(!schema.safeParse({ ...ack, acknowledged: false }).success);
    for (const sequence of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert(!schema.safeParse({ ...ack, sequence }).success);
    }
  });
  it("rejects unserializable data and payloads that leave no room for framing", () => {
    const framingReserveBytes = 2_048;
    const quoteBytes = 2;
    const largestAdmitted = "é".repeat(
      (EXECUTOR_MAX_FRAME_BYTES - framingReserveBytes - quoteBytes) / 2,
    );
    assert(executorPersistenceJson(largestAdmitted) === largestAdmitted);
    const intoReserve = "é".repeat((EXECUTOR_MAX_FRAME_BYTES - framingReserveBytes) / 2);
    for (const value of [undefined, 1n, intoReserve]) {
      assertThrows(
        () => executorPersistenceJson(value),
        TypeError,
        "Invalid managed persistence data",
      );
    }
  });
});
