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
export function getToolStepLabel(toolName: string, phase: ToolStepPhase): string {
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
