/** Label used for a delegated child task whose call gave no description. */
export const DEFAULT_CHILD_TASK_DESCRIPTION = "Delegated task";

/** Schema description of the optional `description` field on delegation tools. */
export const CHILD_TASK_DESCRIPTION_HINT = "3-5 word task summary";

/**
 * Resolves the short summary of a delegated child task. Models sometimes omit
 * `description`, so a missing or blank value resolves to a fixed label. The
 * prompt is not used: it can hold sensitive text, and the summary is logged and
 * becomes the child conversation title.
 */
export function resolveChildTaskDescription(input: { description?: string }): string {
  return input.description?.trim() || DEFAULT_CHILD_TASK_DESCRIPTION;
}
