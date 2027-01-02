import { INTEGRATION_TOOL_CALL_REFUSED } from "#veryfront/errors/integration-tool-call-refused.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import type { ToolExecutionContext } from "./types.ts";

// Captured at module load: steps run after project modules load in this realm, and a
// replaced global must neither drop the marker nor stop a tool step from starting.
const reflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const reflectDeleteProperty = Reflect.deleteProperty;
const objectHasOwn = Object.hasOwn;

/**
 * Slug of the refusal an integration call in a workflow tool step reports once it was
 * sent and did not return a result. After a step timeout only this error may replace
 * the executor's timeout: the call may have run, so the retry policy must not replay it.
 */
export const WORKFLOW_TOOL_CALL_REFUSED_SLUG = INTEGRATION_TOOL_CALL_REFUSED.slug;

/**
 * Marks a tool context that the workflow step executor built for a `tool()` step.
 * The key is a module-private symbol: project code, application runtime context and
 * serialized state cannot name it, so only the executor can set the marker.
 */
const WORKFLOW_TOOL_STEP_CONTEXT = Symbol("veryfront.workflow-tool-step-context");

/**
 * Mark a context as a workflow tool step's. The marker is enumerable, so a tool
 * that copies its context before calling an integration keeps it.
 */
export function markWorkflowToolStepContext(context: ToolExecutionContext): ToolExecutionContext {
  return defineOwnDataProperty(context, WORKFLOW_TOOL_STEP_CONTEXT, true, {
    enumerable: true,
    configurable: true,
    writable: false,
  });
}

/** Whether the workflow step executor marked this context, read as an own data property. */
export function isWorkflowToolStepContext(context: ToolExecutionContext): boolean {
  const descriptor = reflectGetOwnPropertyDescriptor(context, WORKFLOW_TOOL_STEP_CONTEXT);
  return descriptor !== undefined && objectHasOwn(descriptor, "value") &&
    descriptor.value === true;
}

/**
 * Remove the marker from a context another runtime owns. An agent's tool context is
 * never a workflow tool step's, even when it was copied from one.
 */
export function clearWorkflowToolStepContext(context: ToolExecutionContext): void {
  reflectDeleteProperty(context, WORKFLOW_TOOL_STEP_CONTEXT);
}
