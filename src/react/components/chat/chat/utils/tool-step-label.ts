/**
 * Plain-words label for a tool call, from its display metadata or name.
 *
 * A deployed chat shows each tool call as one line a reader understands
 * ("Searched knowledge"), not the tool's id and its JSON. The verb table and
 * wording mirror Studio's inferred tool configs, so a call reads the same in
 * Studio and on a deployed page.
 *
 * @module react/components/chat/utils/tool-step-label
 */

import type { ToolDisplay } from "#veryfront/tool/display.ts";

/**
 * Where a tool call is: paused on the user's approval, running, finished,
 * failed, or frozen by a stopped turn.
 */
export type ToolStepPhase = "waiting" | "running" | "done" | "failed" | "stopped";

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
 * name in words with the phase spelled out ("Running lookup order" → "Ran
 * lookup order"), so the words alone say where the call is. A call paused on
 * the user reads "… needs approval" whatever the tool.
 */
export function getToolStepLabel(
  toolName: string,
  phase: ToolStepPhase,
  display?: Readonly<ToolDisplay>,
): string {
  const declared = display?.[phase];
  if (typeof declared === "string" && declared.trim()) return declared;
  const action = getActionName(toolName);
  const verb = TOOL_STEP_VERBS.find((candidate) => action.startsWith(candidate.prefix));
  const resource = verb ? toWords(action.slice(verb.prefix.length)) : "";

  const words = toWords(action) || "tool call";
  const name = capitalize(words);
  if (phase === "waiting") return `${name} needs approval`;

  if (verb && resource) {
    return phase === "stopped" ? verb.stopped : `${verb[phase]} ${resource}`;
  }

  switch (phase) {
    case "running":
      return `Running ${words}`;
    case "done":
      return `Ran ${words}`;
    case "failed":
      return `${name} failed`;
    case "stopped":
      return `${name} stopped`;
  }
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
  if (state === "output-available" || state === "result" || state === "completed") return "done";
  if (state === "output-error" || state === "error" || errorText) return "failed";
  if (state === "output-denied" || state === "stopped") return "stopped";
  // Paused on the user: nothing runs until they answer. Once they have
  // (`approval-responded`), an approved call is about to run and a denied one
  // moves to `output-denied`.
  if (state === "approval-requested") return "waiting";
  return "running";
}

/** A tool call as the combined row reads it. */
export interface ToolStepCall extends ToolStepState {
  toolName: string;
  display?: Readonly<ToolDisplay>;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The one line a run of tool calls collapses into, worded like Studio's
 * combined rows:
 *
 * - waiting: the call paused on the user's approval, then how many have
 *   landed, "Delete records needs approval · 1 of 2";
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

  // A call paused on the user holds the whole run until they answer, so the
  // row says so ahead of anything still running.
  const waitingIndex = phases.indexOf("waiting");
  if (waitingIndex !== -1) {
    const waiting = getToolStepLabel(
      calls[waitingIndex]!.toolName,
      "waiting",
      calls[waitingIndex]!.display,
    );
    return { label: `${waiting} · ${done} of ${calls.length}${failedSuffix}`, phase: "waiting" };
  }

  const runningIndex = phases.lastIndexOf("running");
  if (runningIndex !== -1) {
    const running = getToolStepLabel(
      calls[runningIndex]!.toolName,
      "running",
      calls[runningIndex]!.display,
    );
    return { label: `${running} · ${done} of ${calls.length}${failedSuffix}`, phase: "running" };
  }

  // Each line names only calls in the phase it reports, so a failed or
  // denied call is never announced as done.
  const labelsIn = (phase: ToolStepPhase) => [
    ...new Set(
      calls.filter((_, index) => phases[index] === phase).map((call) =>
        getToolStepLabel(call.toolName, phase, call.display)
      ),
    ),
  ];

  if (done === 0 && failed > 0) {
    return {
      label: `${labelsIn("failed")[0]!} · ${failed}`,
      phase: "failed",
    };
  }
  if (done === 0) {
    return {
      label: `${labelsIn("stopped")[0]!} · ${stopped}`,
      phase: "stopped",
    };
  }

  const sentence = labelsIn("done")
    .map((label, position) => position === 0 ? label : lowerFirst(label))
    .join(", ");
  const stoppedSuffix = stopped > 0 ? ` · ${stopped} stopped` : "";
  return { label: `${sentence} · ${done}${failedSuffix}${stoppedSuffix}`, phase: "done" };
}
