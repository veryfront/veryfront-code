import config from "../../../deno.json" with { type: "json" };
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  RUNS_OPERATIONS,
  type RunsContractComponents,
  type RunsResponseOf,
  validateRunsResponse,
} from "./index.ts";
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
  it("preserves both run admission results and validates their components", () => {
    const created: RunsResponseOf<"CreateRunResult"> =
      RUNS_OPERATION_FIXTURES.createRun.response.body;
    assert("id" in created);
    const receipt: RunsContractComponents["schemas"]["RunCreationReceipt"] = {
      run_id: created.id,
      status: created.status,
    };
    for (const body of [created, receipt]) {
      assertEquals(validateRunsResponse("CreateRunResult", body), { ok: true, value: { ...body } });
    }
    assertEquals(validateRunsResponse("CreatedRun", created).ok, true);
    assertEquals(validateRunsResponse("CreatedRun", receipt).ok, false);
    assertEquals(validateRunsResponse("RunCreationReceipt", receipt).ok, true);
    assertEquals(validateRunsResponse("RunCreationReceipt", created).ok, false);
  });

  it("rejects incomplete runs, invalid targets and malformed receipts", () => {
    const created = RUNS_OPERATION_FIXTURES.createRun.response.body;
    assert("id" in created);
    const { id, run_id, trigger, ...rest } = created;
    for (
      const body of [
        { ...rest, run_id, trigger },
        { ...rest, id, trigger },
        { ...rest, id, run_id },
        { ...created, target: { ...created.target, id: null } },
        { ...created, status: "unknown" },
        { status: "pending" },
        { run_id: "invalid", status: "pending" },
        { run_id: id, status: "unknown" },
        { run_id: id, status: "pending", input: null },
      ]
    ) {
      assertEquals(validateRunsResponse("CreateRunResult", body).ok, false);
    }
  });

  it("allows omitted failure details only on a redacted failed admission", () => {
    const created = RUNS_OPERATION_FIXTURES.createRun.response.body;
    assert("id" in created);
    const failed = { ...created, status: "failed", finished_at: created.updated_at };
    assertEquals(validateRunsResponse("CreateRunResult", failed).ok, false);
    const redacted = { ...failed, content_redacted: true };
    assertEquals(validateRunsResponse("CreateRunResult", redacted).ok, true);
  });

  it("validates run deletion acknowledgements", () => {
    const deleted = RUNS_OPERATION_FIXTURES.deleteRun.response.body;
    assertEquals(validateRunsResponse("OkResponse", deleted).ok, true);
    assertEquals(validateRunsResponse("OkResponse", { ok: false }).ok, false);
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
