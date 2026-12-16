/**
 * Plain-words label for a tool call, read from the tool's name.
 *
 * A deployed chat shows each tool call as one line a reader understands
 * ("Searched knowledge"), not the tool's id and its JSON. The verb table and
 * wording mirror Studio's inferred tool configs, so a call reads the same in
 * Studio and on a deployed page.
 *
 * @module react/components/chat/utils/tool-step-label
 */

/** Where a tool call is: running, finished, failed, or frozen by a stopped turn. */
export type ToolStepPhase = "running" | "done" | "failed" | "stopped";

interface ToolStepVerb {
  prefix: string;
  running: string;
  done: string;
  failed: string;
  stopped: string;
}

const TOOL_STEP_VERBS: readonly ToolStepVerb[] = [
  {
    prefix: "load_",
    running: "Loading",
    done: "Loaded",
    failed: "Error loading",
    stopped: "Loading stopped",
  },
  {
    prefix: "list_",
    running: "Listing",
    done: "Listed",
    failed: "Error listing",
    stopped: "Listing stopped",
  },
  {
    prefix: "search_",
    running: "Searching",
    done: "Searched",
    failed: "Error searching",
    stopped: "Search stopped",
  },
  {
    prefix: "get_",
    running: "Reading",
    done: "Read",
    failed: "Error reading",
    stopped: "Reading stopped",
  },
  {
    prefix: "create_",
    running: "Creating",
    done: "Created",
    failed: "Error creating",
    stopped: "Create stopped",
  },
  {
    prefix: "update_",
    running: "Updating",
    done: "Updated",
    failed: "Error updating",
    stopped: "Update stopped",
  },
  {
    prefix: "upsert_",
    running: "Saving",
    done: "Saved",
    failed: "Error saving",
    stopped: "Save stopped",
  },
  {
    prefix: "move_",
    running: "Moving",
    done: "Moved",
    failed: "Error moving",
    stopped: "Move stopped",
  },
  {
    prefix: "delete_",
    running: "Deleting",
    done: "Deleted",
    failed: "Error deleting",
    stopped: "Delete stopped",
  },
];

/** `veryfront__search_knowledge` → `search_knowledge`; `gmail__get_email` → `get_email`. */
function getActionName(toolName: string): string {
  const separator = toolName.lastIndexOf("__");
  return separator === -1 ? toolName : toolName.slice(separator + 2);
}

function toWords(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The line a tool call shows in a given phase. Known verbs read as a sentence
 * ("Searching knowledge" → "Searched knowledge"); any other tool shows its
 * name in words ("Lookup order"), and "… failed" when it fails.
 */
export function getToolStepLabel(toolName: string, phase: ToolStepPhase): string {
  const action = getActionName(toolName);
  const verb = TOOL_STEP_VERBS.find((candidate) => action.startsWith(candidate.prefix));
  const resource = verb ? toWords(action.slice(verb.prefix.length)) : "";

  if (verb && resource) {
    return phase === "stopped" ? verb.stopped : `${verb[phase]} ${resource}`;
  }

  const name = capitalize(toWords(action)) || "Tool call";
  return phase === "failed" ? `${name} failed` : name;
}

/** The tool-call states a phase is read from (wire states, legacy states, and the frozen `stopped`). */
interface ToolStepState {
  state: string;
  errorText?: string;
}

/**
 * The phase of a tool call. `stopped` is the presentation-only state a child
 * card gives a still-running call once its turn was interrupted.
 */
export function getToolStepPhase({ state, errorText }: ToolStepState): ToolStepPhase {
  if (state === "output-available" || state === "result") return "done";
  if (state === "output-error" || state === "error" || errorText) return "failed";
  if (state === "output-denied" || state === "stopped") return "stopped";
  return "running";
}

/** A tool call as the combined row reads it. */
export interface ToolStepCall extends ToolStepState {
  toolName: string;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The one line a run of tool calls collapses into, worded like Studio's
 * combined rows:
 *
 * - running: the call in progress, then how many have landed,
 *   "Searching knowledge · 1 of 3";
 * - finished: each tool's done line as a sentence, then the count,
 *   "Searched knowledge, read file · 3", and any failures, ", 1 failed";
 * - nothing landed: the failure, "Error searching knowledge · 2", or the stop.
 */
export function getToolGroupStep(
  calls: readonly ToolStepCall[],
): { label: string; phase: ToolStepPhase } {
  const phases = calls.map(getToolStepPhase);
  const count = (phase: ToolStepPhase) => phases.filter((p) => p === phase).length;
  const done = count("done");
  const failed = count("failed");
  const stopped = count("stopped");
  const failedSuffix = failed > 0 ? `, ${failed} failed` : "";

  const runningIndex = phases.lastIndexOf("running");
  if (runningIndex !== -1) {
    const running = getToolStepLabel(calls[runningIndex]!.toolName, "running");
    return { label: `${running} · ${done} of ${calls.length}${failedSuffix}`, phase: "running" };
  }

  // Each line names only calls in the phase it reports, so a failed or
  // denied call is never announced as done.
  const namesIn = (phase: ToolStepPhase) => [
    ...new Set(calls.filter((_, index) => phases[index] === phase).map((call) => call.toolName)),
  ];

  if (done === 0 && failed > 0) {
    return {
      label: `${getToolStepLabel(namesIn("failed")[0]!, "failed")} · ${failed}`,
      phase: "failed",
    };
  }
  if (done === 0) {
    return {
      label: `${getToolStepLabel(namesIn("stopped")[0]!, "stopped")} · ${stopped}`,
      phase: "stopped",
    };
  }

  const kinds = namesIn("done");
  const sentence = kinds
    .map((name, position) => {
      const label = getToolStepLabel(name, "done");
      return position === 0 ? label : lowerFirst(label);
    })
    .join(", ");
  const stoppedSuffix = stopped > 0 ? ` · ${stopped} stopped` : "";
  return { label: `${sentence} · ${done}${failedSuffix}${stoppedSuffix}`, phase: "done" };
}
