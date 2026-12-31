import {
  RUNS_OPERATIONS,
  type RunsContractComponents,
  type RunsResponseOf,
  validateRunsResponse,
} from "veryfront/runs/contract";

export function readRun(
  body: unknown,
): RunsContractComponents["schemas"]["Run"] {
  const result = validateRunsResponse("Run", body);
  if (!result.ok) throw new Error("Invalid run response");
  const run: RunsResponseOf<"Run"> = result.value;
  return run;
}

export function readAdmission(
  body: unknown,
): RunsContractComponents["schemas"]["CreateRunResult"] {
  const result = validateRunsResponse("CreateRunResult", body);
  if (!result.ok) throw new Error("Invalid run admission response");
  const admission: RunsResponseOf<"CreateRunResult"> = result.value;
  if ("id" in admission) {
    const created: RunsResponseOf<"CreatedRun"> = admission;
    return created;
  }
  const receipt: RunsResponseOf<"RunCreationReceipt"> = admission;
  return receipt;
}

export const route: { method: "GET"; path: "/runs/{run_id}" } =
  RUNS_OPERATIONS.getRun;

type AssertFalse<T extends false> = T;
export type RejectUnknownResponse = AssertFalse<
  "UnknownResponse" extends Parameters<typeof validateRunsResponse>[0] ? true : false
>;
