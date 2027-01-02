/**
 * Loads a project's agent, tool, resource, prompt and task modules in its project worker, so
 * that the server discovers and runs them without evaluating them itself.
 *
 * @module server/handlers/request/api/project-worker-discovery
 */

import { isVeryfrontError, TIMEOUT_ERROR } from "#veryfront/errors";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { isUnreadableSourceError } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import type { ProjectWorkKind } from "#veryfront/security/sandbox/worker-types.ts";
import type { HandlerContext } from "../../types.ts";
import {
  isReportedByProjectWork,
  PREPARATION_TIMEOUT_MS,
  prepareProjectWork,
  requestModuleDescription,
  type RunProjectWork,
} from "./project-work-runner.ts";

/** A tool call may take minutes. Its run's own deadline usually ends it first. */
const TOOL_CALL_TIMEOUT_MS = 30 * 60_000;

/**
 * Whether the same work may succeed on another try. A limit that restarted a shared
 * worker counts, since another request may have used it up.
 */
export function isProjectWorkOverload(error: unknown): error is Error {
  return error instanceof ProjectBuildLimitError ||
    error instanceof WorkerPoolLimitError && error.budgetOutcome !== "overran";
}

/** Whether the work itself used up its time. */
export function isProjectWorkTimeout(error: unknown): boolean {
  return isVeryfrontError(error) && error.slug === TIMEOUT_ERROR.slug ||
    error instanceof WorkerPoolLimitError && error.budgetOutcome === "overran";
}

const undescribedModules = new WeakSet<Error>();

/**
 * Whether a module is missing from a discovery because its source could not be
 * read or its worker gave no usable description. A module that fails on its own
 * is not such a case.
 */
export function isUndescribedModule(error: Error): boolean {
  return undescribedModules.has(error);
}

/**
 * A module loader for discovery. `describe` returns what stands in for the
 * module's exports, from the worker that runs work of `kind` in `scopeId`.
 */
export function createProjectModuleLoader(
  ctx: HandlerContext,
  { kind, scopeId }: { kind: ProjectWorkKind; scopeId: string },
  describe: (run: RunProjectWork) => Promise<unknown>,
): (file: string) => Promise<unknown> {
  return async (file) => {
    let run: RunProjectWork | undefined;
    try {
      run = await prepareProjectWork(ctx, { kind, scopeId, file });
      return await describe(run);
    } catch (error) {
      if (isProjectWorkOverload(error)) {
        throw new DiscoveryUnavailableError(error.message, { cause: error });
      }
      const undescribed = run ? !isReportedByProjectWork(error) : isUnreadableSourceError(error);
      if (undescribed && error instanceof Error) undescribedModules.add(error);
      throw error;
    }
  };
}

/** The module loader for the discovery of agents, tools, resources and prompts. */
export function createProjectWorkerModuleLoader(
  ctx: HandlerContext,
  scopeId: string,
): (file: string) => Promise<unknown> {
  return createProjectModuleLoader(
    ctx,
    { kind: "agent", scopeId },
    (run) =>
      loadWorkerAgentModule((work, options) =>
        work.op === "describe-module" ? requestModuleDescription(run) : run(work, {
          ...options,
          // Each of these owns its module state and background work.
          disposable: work.op === "call-tool" || work.op === "read-resource" ||
            work.op === "render-prompt" || work.op === "call-hook" || work.op === "check-output",
          timeoutMs: work.op === "call-tool" ? TOOL_CALL_TIMEOUT_MS : PREPARATION_TIMEOUT_MS,
        })
      ),
  );
}
