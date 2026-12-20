/** Words kept when a child task summary is derived from its prompt. */
const DERIVED_TASK_DESCRIPTION_WORDS = 5;
const MAX_DERIVED_TASK_DESCRIPTION_CODE_UNITS = 80;

/** Label used when neither a description nor a prompt gives a summary. */
export const DEFAULT_CHILD_TASK_DESCRIPTION = "Delegated task";

/** Description given to delegation tools whose task summary is optional. */
export const OPTIONAL_CHILD_TASK_DESCRIPTION_HINT =
  "3-5 word task summary. Optional: defaults to the start of the prompt.";

/**
 * Resolves the short summary of a delegated child task. Models may omit
 * `description`, so a missing or blank value falls back to the prompt's first
 * words, and then to a fixed label.
 */
export function resolveChildTaskDescription(
  input: { description?: string | undefined; prompt: string },
): string {
  const explicit = input.description?.trim();
  if (explicit) {
    return explicit;
  }

  const words = input.prompt.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) {
    return DEFAULT_CHILD_TASK_DESCRIPTION;
  }

  const summary = words.slice(0, DERIVED_TASK_DESCRIPTION_WORDS).join(" ");
  return summary.length > MAX_DERIVED_TASK_DESCRIPTION_CODE_UNITS
    ? `${summary.slice(0, MAX_DERIVED_TASK_DESCRIPTION_CODE_UNITS - 1).trimEnd()}…`
    : summary;
}
