import config from "../../../deno.json" with { type: "json" };
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RUNS_OPERATIONS, type RunsContractComponents, validateRunsResponse } from "./index.ts";
import { RUNS_OPERATION_FIXTURES } from "./runs-fixtures.generated.ts";

describe("Runs browser contract entry", () => {
  it("publishes a separate contract entry without changing the SDK entry", () => {
    const { exports } = config;
    assertEquals(exports["./runs/contract"], "./src/runs/contract/index.ts");
    assertEquals(exports["./runs/target"], "./src/runs/target/index.ts");
  });
  it("exports generated validation and operation metadata", () => {
    const run: RunsContractComponents["schemas"]["Run"] =
      RUNS_OPERATION_FIXTURES.getRun.response.body;
    assertEquals(validateRunsResponse("Run", run).ok, true);
    assertEquals(validateRunsResponse("Run", { ...run, status: 42 }).ok, false);
    assertEquals(RUNS_OPERATIONS.getRun, { method: "GET", path: "/runs/{run_id}" });
  });
  it("validates event snapshot, summary and event-type reads", () => {
    const snapshot: RunsContractComponents["schemas"]["RunEventSnapshot"] =
      RUNS_OPERATION_FIXTURES.getRunSnapshot.response.body;
    assertEquals(validateRunsResponse("RunEventSnapshot", snapshot).ok, true);
    assertEquals(validateRunsResponse("RunEventSnapshot", { events: [] }).ok, false);
    const summary = RUNS_OPERATION_FIXTURES.getRunEventsSummary.response.body;
    assertEquals(validateRunsResponse("RunEventSummary", summary).ok, true);
    assertEquals(validateRunsResponse("RunEventSummary", { ...summary, total: "0" }).ok, false);
    const catalog = RUNS_OPERATION_FIXTURES.listRunEventTypes.response.body;
    assertEquals(validateRunsResponse("ListRunEventTypesResponse", catalog).ok, true);
    assertEquals(validateRunsResponse("ListRunEventTypesResponse", { data: [{}] }).ok, false);
  });
});
