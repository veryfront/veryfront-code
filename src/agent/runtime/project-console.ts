/**
 * Writes what a project's own code prints during an agent run to the project's logs.
 *
 * Each tool call and each callback of the agent has a capture of its own, so the
 * lines of runs and tools that are active at the same time never mix. The agent
 * loop around them is not captured.
 *
 * @module agent/runtime/project-console
 */

import {
  type ConsoleCaptureFields,
  getConsoleCaptureFields,
  runWithoutConsoleCapture,
} from "#veryfront/routing/api/route-console.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { runProjectCode } from "#veryfront/routing/api/project-console.ts";

const activeRunId = createPrivateAsyncLocalStorage<string>();

/**
 * Attribute what the project's code prints in the agent turn `fn` to this run. Without an id,
 * it stays with the run around it.
 *
 * A tool or callback of another agent can start the turn. The turn's own output is not
 * what that code printed, so its capture stops here. A route's capture continues.
 */
export function runWithConsoleRun<T>(runId: unknown, fn: () => T): T {
  const turn = getConsoleCaptureFields() ? () => runWithoutConsoleCapture(fn) : fn;
  return typeof runId === "string" && runId !== "" ? activeRunId.run(runId, turn) : turn();
}

/**
 * Run a callback from the agent's configuration, or the code of the tool `toolName`.
 * The line holds only what the code printed, never the call's input.
 */
export function runProjectAgentCode<T>(fn: () => T, toolName?: string): T {
  const runId = activeRunId.getStore();
  const fields: ConsoleCaptureFields = {
    ...(runId === undefined ? {} : { run_id: runId }),
    ...(toolName === undefined ? {} : { tool_name: toolName }),
  };
  return runProjectCode(fn, fields);
}
