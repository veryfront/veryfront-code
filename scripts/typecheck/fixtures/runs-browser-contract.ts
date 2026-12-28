import {
  RUNS_OPERATIONS,
  type RunsContractComponents,
  type RunsResponseOf,
  validateRunsResponse,
} from "veryfront/runs/contract";

export function readRun(body: unknown): RunsContractComponents["schemas"]["Run"] {
  const result = validateRunsResponse("Run", body);
  if (!result.ok) throw new Error("Invalid run response");
  const run: RunsResponseOf<"Run"> = result.value;
  return run;
}

export const route: { method: "GET"; path: "/runs/{run_id}" } = RUNS_OPERATIONS.getRun;
// @ts-expect-error Only generated response schema names are accepted.
validateRunsResponse("UnknownResponse", {});
