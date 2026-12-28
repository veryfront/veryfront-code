import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RUNS_OPERATION_FIXTURES } from "../contract/runs-fixtures.generated.ts";
import { type RunsResponseSchemaName, validateRunsResponse } from "./validate.ts";

const RUN_ID = "11111111-1111-4111-8111-111111111111";

function accepts(name: RunsResponseSchemaName, value: unknown): boolean {
  return validateRunsResponse(name, value).ok;
}

function issuePaths(name: RunsResponseSchemaName, value: unknown): string[] {
  const result = validateRunsResponse(name, value);
  return result.ok ? [] : result.issues.map((issue) => issue.path);
}

/** One canonical CloudEvent with an exact decimal event ID. */
function exactEvent(): Record<string, unknown> {
  return {
    specversion: "1.0",
    id: "9007199254740993",
    source: `/runs/${RUN_ID}`,
    type: "com.veryfront.run.started",
    time: "2026-12-28T03:14:32Z",
    data: {},
  };
}

describe("validateRunsResponse event reads", () => {
  it("accepts the contract's snapshot, summary and event-type examples", () => {
    const snapshot = RUNS_OPERATION_FIXTURES.getRunSnapshot.response.body;
    const summary = RUNS_OPERATION_FIXTURES.getRunEventsSummary.response.body;
    const eventTypes = RUNS_OPERATION_FIXTURES.listRunEventTypes.response.body;
    assertEquals(issuePaths("RunEventSnapshot", snapshot), []);
    assertEquals(issuePaths("RunEventSummary", summary), []);
    assertEquals(issuePaths("ListRunEventTypesResponse", eventTypes), []);
    const result = validateRunsResponse("RunEventSnapshot", snapshot);
    assertEquals(result.ok && result.value.after_event_id, 42);
  });

  it("rejects malformed snapshot envelopes and events", () => {
    const snapshot = RUNS_OPERATION_FIXTURES.getRunSnapshot.response.body;
    for (const malformed of [null, [], {}, { ...snapshot, after_event_id: -1 }]) {
      assertEquals(accepts("RunEventSnapshot", malformed), false);
    }
    assertEquals(issuePaths("RunEventSnapshot", { ...snapshot, events: {} }), ["/events"]);
    const [event] = snapshot.events;
    assertEquals(
      accepts("RunEventSnapshot", { ...snapshot, events: [{ ...event, run_id: "not-a-uuid" }] }),
      false,
    );
  });

  it("rejects malformed event summaries", () => {
    const summary = RUNS_OPERATION_FIXTURES.getRunEventsSummary.response.body;
    for (const malformed of [null, {}, { ...summary, total: -1 }, { ...summary, run_id: 1 }]) {
      assertEquals(accepts("RunEventSummary", malformed), false);
    }
    assertEquals(
      issuePaths("RunEventSummary", { ...summary, last_event_id_exact: "01" }),
      ["/last_event_id_exact"],
    );
  });

  it("rejects event-type catalog entries outside the advertised vocabulary", () => {
    const catalog = RUNS_OPERATION_FIXTURES.listRunEventTypes.response.body;
    const [entry] = catalog.data;
    for (const malformed of [null, {}, { data: {} }]) {
      assertEquals(accepts("ListRunEventTypesResponse", malformed), false);
    }
    assertEquals(
      issuePaths("ListRunEventTypesResponse", { data: [{ ...entry, scope: "unknown" }] }),
      ["/data/0/scope"],
    );
    assertEquals(
      issuePaths("ListRunEventTypesResponse", { data: [{ ...entry, event_class: "log" }] }),
      ["/data/0/event_class"],
    );
  });

  it("checks canonical and exact event reads against their operations", () => {
    const event = exactEvent();
    assertEquals(issuePaths("TargetRunEvent", event), []);
    for (const malformed of [null, [], "event"]) {
      assertEquals(accepts("TargetRunEvent", malformed), false);
    }
    assertEquals(issuePaths("ExactRunEvent", event), []);
    assertEquals(issuePaths("ExactRunEvent", { ...event, id: "0" }), ["/id"]);
    const { id: _id, ...withoutId } = event;
    assertEquals(issuePaths("ExactRunEvent", withoutId), ["/id"]);
    const page = { data: [event], page_info: { next_cursor: null, has_more: false } };
    assertEquals(issuePaths("ExactRunEventsResponse", page), []);
    assertEquals(
      issuePaths("ExactRunEventsResponse", { ...page, data: [{ ...event, id: 42 }] }),
      ["/data/0/id"],
    );
    assertEquals(accepts("ExactRunEventsResponse", { ...page, page_info: { next: null } }), false);
    assertEquals(accepts("ExactRunEventsResponse", { ...page, extra: true }), false);
  });
});
