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
import type { components, operations, paths } from "./runs-api.generated.ts";

/** Schemas of the pinned Runs contract, for example `RunsContractComponents["schemas"]["Run"]`. */
export type RunsContractComponents = components;
/** Operations of the pinned Runs contract, keyed by operation ID. */
export type RunsContractOperations = operations;
/** Paths of the pinned Runs contract, keyed by URL template. */
export type RunsContractPaths = paths;
