import type { ToolExecutionContext } from "./types.ts";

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
  Object.defineProperty(context, WORKFLOW_TOOL_STEP_CONTEXT, {
    value: true,
    enumerable: true,
    configurable: true,
    writable: false,
  });
  return context;
}

/** Whether the workflow step executor marked this context, read as an own data property. */
export function isWorkflowToolStepContext(context: ToolExecutionContext): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(context, WORKFLOW_TOOL_STEP_CONTEXT);
  return descriptor !== undefined && "value" in descriptor && descriptor.value === true;
}

/**
 * Remove the marker from a context another runtime owns. An agent's tool context is
 * never a workflow tool step's, even when it was copied from one.
 */
export function clearWorkflowToolStepContext(context: ToolExecutionContext): void {
  Reflect.deleteProperty(context, WORKFLOW_TOOL_STEP_CONTEXT);
}
