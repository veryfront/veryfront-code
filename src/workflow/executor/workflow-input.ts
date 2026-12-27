import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";
import {
  formatSchemaValidationErrors,
  toSchemaValidationErrors,
} from "#veryfront/schemas/validation-errors.ts";
import type { WorkflowDefinition } from "../types.ts";
import { mapProjectCall, type ProjectCallOptions, startProjectCall } from "./project-callback.ts";

/**
 * Parse submitted input against the declared inputSchema. Invalid input fails
 * before building or executing steps, with INPUT_VALIDATION_FAILED and the validation
 * errors in `context.errors`. Returns the parsed input, or a `PendingProjectCall` for it when
 * the schema validates in another process.
 */
export function parseWorkflowInput(
  workflow: WorkflowDefinition,
  input: unknown,
  options?: ProjectCallOptions,
): unknown {
  const { inputSchema } = workflow;
  if (!inputSchema) return input;
  const call = startProjectCall(inputSchema.safeParse, inputSchema, [input], options);
  return mapProjectCall(call, (result) => {
    if (result.success) return result.data;
    const errors = toSchemaValidationErrors(result.issues ?? []);
    throw INPUT_VALIDATION_FAILED.create({
      detail: `Workflow "${workflow.id}" input failed inputSchema validation: ${
        formatSchemaValidationErrors(errors)
      }`,
      context: { errors },
    });
  });
}
