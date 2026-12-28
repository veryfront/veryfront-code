/**
 * Browser-safe validation and types for the pinned Runs API contract. Use this
 * entry to check response bodies without loading the SDK transport or runtime.
 *
 * @beta
 * @module
 *
 * @example
 * ```ts
 * import { validateRunsResponse } from "veryfront/runs/contract";
 *
 * const result = validateRunsResponse("Run", await response.json());
 * if (result.ok) console.log(result.value.status);
 * ```
 */
export {
  type RunsResponseIssue,
  type RunsResponseOf,
  type RunsResponseSchemaName,
  type RunsResponseValidation,
  validateRunsResponse,
} from "../target/validate.ts";
export { RUNS_OPERATIONS, type RunsOperationRoute } from "../target/operations.ts";
export type {
  RunsContractComponents,
  RunsContractOperations,
  RunsContractPaths,
} from "../target/index.ts";
