import {
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createHostSchemaCapture } from "./schema-capture.ts";

const canonicalRunId = "11111111-2222-4333-8444-555555555555";
const request = {
  kind: "task",
  target: "task:import",
  projectId: "project",
  runId: "run",
  canonicalRunId,
} as const;
const claims = {
  tokenUse: "run_event_writer",
  runId: request.runId,
  projectId: request.projectId,
  projectExecutionAttempt: { canonicalRunId, attemptId: "attempt", workerId: "worker" },
};
const writer = "test." + btoa(JSON.stringify(claims)) + ".signature";
const ack = {
  run_id: canonicalRunId,
  appended_count: 0,
  latest_event_id: 1,
  schema_snapshot_ack: { version: 1, outcome: "stored" },
};

describe("run schema capture", () => {
  const signal = new AbortController().signal;

  it("accepts a replay for the same run without appending events", async () => {
    const capture = createHostSchemaCapture(request, writer, signal, (endpoint, text) => {
      assertEquals(endpoint, "events");
      const body = JSON.parse(text);
      assertEquals(body.events, []);
      assertExists(body.schema_snapshot);
      return Promise.resolve(
        Response.json({ ...ack, schema_snapshot_ack: { version: 1, outcome: "exact_replay" } }),
      );
    });
    assertEquals((await capture({})).state, "captured");
  });

  it("rejects a response for a different run, extra events or an unsupported acknowledgment", async () => {
    for (
      const patch of [{ run_id: "other" }, { appended_count: 1 }, {
        schema_snapshot_ack: { version: 1, outcome: "unknown" },
      }]
    ) {
      const capture = createHostSchemaCapture(
        request,
        writer,
        signal,
        () => Promise.resolve(Response.json({ ...ack, ...patch })),
      );
      await assertRejects(() => capture({}), Error, "acknowledgment is invalid");
    }
  });

  it("refuses a mismatch between the request and its writer before sending", () => {
    assertThrows(
      () =>
        createHostSchemaCapture({ ...request, canonicalRunId: "other" }, writer, signal, undefined),
      Error,
      "authority mismatch",
    );
  });
});
