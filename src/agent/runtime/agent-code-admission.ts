/**
 * Whether this realm may load the code that runs agents.
 *
 * A project worker that only renders pages starts without the agent, model and
 * skill modules. It says so here before it loads a project module, and those
 * modules then refuse to load (see `agent-code-required.ts`): everything the
 * worker shares with project code is in place before that code runs.
 *
 * @module agent/runtime/agent-code-admission
 */

import { NOT_SUPPORTED } from "#veryfront/errors";

let leftOut = false;

/** Refuse agent code in this realm from now on. The project worker script calls this once. */
export function leaveOutAgentCode(): void {
  leftOut = true;
}

/** Throws in a realm that left agent code out. */
export function requireAgentCode(): void {
  if (!leftOut) return;
  throw NOT_SUPPORTED.create({
    detail:
      "Framework modules that load agents, models or skills are not available while a page renders",
  });
}
