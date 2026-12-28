/**
 * Refuses a run of the project's own code where no separate process may run it.
 *
 * @module server/handlers/request/project-run/project-process
 */

import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import type { HandlerContext } from "../../types.ts";

/**
 * Throws unless the project's code may run in a project worker for this run: a
 * server that may not run project code itself needs a runner process for it.
 */
export function assertProjectRunHasProcess(
  ctx: HandlerContext,
  surface: "project-run" | "workflow-run" = "project-run",
): void {
  if (resolveProjectExecution(ctx, surface) !== "refuse") return;
  const runs = surface === "workflow-run" ? "workflows" : "tasks and evals";
  throw PROJECT_EXECUTION_UNAVAILABLE.create({
    detail: `This server runs a project's ${runs} only in a runner process. ` +
      "Set WORKER_ISOLATION_PROCESS and WORKER_ISOLATION_PROCESS_LAUNCHER",
  });
}
