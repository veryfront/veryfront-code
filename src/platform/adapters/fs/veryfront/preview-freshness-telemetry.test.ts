import { assertEquals, assertExists, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { previewPokeId, recordPreviewFreshness } from "./preview-freshness-telemetry.ts";

describe("Preview freshness correlation", () => {
  function at(records: Record<string, unknown>[], index: number): Record<string, unknown> {
    const record = records[index];
    assertExists(record);
    return record;
  }

  it("uses one digest for the same broadcast and separates subsequent pushes", () => {
    const first = previewPokeId("poke", { timestamp: 1, changedPaths: ["private.tsx"] });
    assertEquals(first, previewPokeId("poke", { changedPaths: ["private.tsx"], timestamp: 1 }));
    assertNotEquals(first, previewPokeId("poke", { timestamp: 2, changedPaths: ["private.tsx"] }));
    assertEquals(/^[0-9a-f]{64}$/.test(first), true);
  });

  it("joins default-branch receipts to responses and isolates other sources", () => {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (entry.context?.previewFreshnessEvent) records.push(entry.context);
    });
    try {
      recordPreviewFreshness("poke_received", "project", null);
      recordPreviewFreshness("response_served", "project", "main");
      recordPreviewFreshness("response_served", "project", "other");
      recordPreviewFreshness("response_served", "another", "main");
      assertEquals(at(records, 0).sourceId, at(records, 1).sourceId);
      assertEquals(at(records, 0).replicaId, at(records, 1).replicaId);
      assertNotEquals(at(records, 0).sourceId, at(records, 2).sourceId);
      assertNotEquals(at(records, 0).sourceId, at(records, 3).sourceId);
    } finally {
      unsubscribe();
    }
  });
});
