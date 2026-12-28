/** Finds the workflow definition in an export of a project module. */
import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";
import { captureWorkflowDefinition } from "../executor/workflow-definition-snapshot.ts";
import type { WorkflowDefinition } from "../types.ts";

const arrayIsArray = Array.isArray;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

function isWorkflowDefinitionCandidate(value: unknown): value is WorkflowDefinition {
  if (
    typeof value !== "object" || value === null || arrayIsArray(value) ||
    isProxyWithoutHooks(value)
  ) {
    return false;
  }
  try {
    return objectGetOwnPropertyDescriptor(value, "id") !== undefined &&
      objectGetOwnPropertyDescriptor(value, "steps") !== undefined;
  } catch {
    return false;
  }
}

/**
 * Extract workflow definition from a module export
 */
export function extractWorkflowDefinition(value: unknown): WorkflowDefinition | null {
  if (
    typeof value !== "object" || value === null || arrayIsArray(value) ||
    isProxyWithoutHooks(value)
  ) {
    return null;
  }

  let candidate: unknown = value;
  const definitionDescriptor = objectGetOwnPropertyDescriptor(value, "definition");
  if (definitionDescriptor !== undefined) {
    if (!("value" in definitionDescriptor)) {
      throw new TypeError("Workflow wrapper definition must be a data property");
    }
    candidate = definitionDescriptor.value;
  }

  if (!isWorkflowDefinitionCandidate(candidate)) return null;
  return captureWorkflowDefinition(candidate, { allowEmptySteps: true });
}
