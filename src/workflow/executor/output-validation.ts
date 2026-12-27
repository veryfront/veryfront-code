import type { WorkflowDefinition } from "../types.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  formatSchemaValidationErrors,
  OutputSchemaValidationError,
  toSchemaValidationErrors,
} from "#veryfront/schemas/validation-errors.ts";

import { mapProjectCall, type ProjectCallOptions, startProjectCall } from "./project-callback.ts";

/** Typed failures a DAG can return while retaining registry slugs where present. */
export type WorkflowExecutionError = (VeryfrontError | OutputSchemaValidationError) & {
  readonly slug?: string;
};

/** Whether an execution failure carries structured run-error metadata. */
export function isWorkflowExecutionError(error: Error): error is WorkflowExecutionError {
  return error instanceof VeryfrontError || error instanceof OutputSchemaValidationError;
}

/**
 * Parse one workflow output or raise the typed validation failure persisted on its run. Returns the
 * parsed output, or a `PendingProjectCall` for it when the schema validates in another process.
 */
export function parseWorkflowOutput(
  workflow: WorkflowDefinition,
  output: unknown,
  options?: ProjectCallOptions,
): unknown {
  const { outputSchema } = workflow;
  if (!outputSchema) return output;
  const call = startProjectCall(outputSchema.safeParse, outputSchema, [output], options);
  return mapProjectCall(call, (result) => {
    if (result.success) return result.data;
    const errors = toSchemaValidationErrors(result.issues ?? []);
    throw new OutputSchemaValidationError(
      `Workflow "${workflow.id}" output failed outputSchema validation: ${
        formatSchemaValidationErrors(errors)
      }`,
      errors,
    );
  });
}
