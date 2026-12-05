import "../test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { parseRunReadMemberV1 } from "./parser.ts";
import type { CanonicalMemberV1 } from "./types.ts";
import controls from "./resources/control-payload-schemas.json" with { type: "json" };

const type = "com.veryfront.run.context.compacted";

const preservedMessageIdsSchema = {
  type: "array",
  items: { type: "string", minLength: 1 },
  maxItems: 1,
  uniqueItems: true,
};

function definitionProperties(name: string): Record<string, unknown> {
  const definitions = controls.$defs as Record<string, { properties?: Record<string, unknown> }>;
  return definitions[name]?.properties ?? {};
}

function compacted(fields: Record<string, unknown>): CanonicalMemberV1 {
  return {
    kind: "canonical",
    event: {
      specversion: "1.0",
      vfversion: "1",
      id: "1",
      source: "https://events.test.invalid/runs/run_test",
      subject: "run_test",
      runid: "run_test",
      runkind: "agent",
      type,
      datacontenttype: "application/json",
      dataschema: "urn:veryfront:events:1:data:run.context.compacted:diagnostic",
      data: {
        type,
        summary: { text: "Earlier turns covered the setup." },
        firstKeptEntryId: "request",
        tokensBefore: 900,
        tokensAfter: 300,
        tokenBudget: 1000,
        reserveTokens: 200,
        reason: "context_window",
        ...fields,
      },
      recordedat: "2026-10-12T00:00:00Z",
    },
    metadata: {
      event_id: 1,
      run_id: "run_test",
      storage: "persisted",
      view: "diagnostic",
      recorded_at: "2026-10-12T00:00:00Z",
      event_class: null,
      is_error: false,
      span_id: null,
      turn_id: null,
      unrecoverable_fields: [],
    },
  } as CanonicalMemberV1;
}

describe("canonical-v1 run context compaction", () => {
  it("accepts the preserved active request the hosted runtime records", async () => {
    const member = compacted({ preservedMessageIds: ["request"] });
    assertEquals(await parseRunReadMemberV1(member), member);
  });
  it("still accepts compaction events without preserved message IDs", async () => {
    const member = compacted({});
    assertEquals(await parseRunReadMemberV1(member), member);
  });
  it("keeps the producer's bounds on preserved message IDs", async () => {
    for (
      const preservedMessageIds of [[""], ["a", "b"], ["a", "a"], "request", [1]]
    ) {
      await assertRejects(
        () => parseRunReadMemberV1(compacted({ preservedMessageIds })),
        TypeError,
      );
    }
  });
  it("declares the same preserved message ID bounds on code run compaction output", () => {
    assertEquals(
      definitionProperties("RunContextCompacted").preservedMessageIds,
      preservedMessageIdsSchema,
    );
    assertEquals(
      definitionProperties("CodeRunContextCompactedOutput").preservedMessageIds,
      preservedMessageIdsSchema,
    );
  });
});
