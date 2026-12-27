/**
 * Loads a project's agent, tool and task modules in its project worker, so
 * that the server discovers and runs them without evaluating them itself.
 *
 * @module server/handlers/request/api/project-worker-discovery
 */

import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import type { ProjectWorkKind } from "#veryfront/security/sandbox/worker-types.ts";
import type { HandlerContext } from "../../types.ts";
import {
  PREPARATION_TIMEOUT_MS,
  prepareProjectWork,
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
    try {
      return await describe(await prepareProjectWork(ctx, { kind, scopeId, file }));
    } catch (error) {
      if (isProjectWorkOverload(error)) {
        throw new DiscoveryUnavailableError(error.message, { cause: error });
      }
      throw error;
    }
  };
}

/** The module loader for the discovery of agents and tools. */
export function createProjectWorkerModuleLoader(
  ctx: HandlerContext,
  scopeId: string,
): (file: string) => Promise<unknown> {
  return createProjectModuleLoader(
    ctx,
    { kind: "agent", scopeId },
    (run) =>
      loadWorkerAgentModule((work, options) =>
        run(work, {
          ...options,
          describes: work.op === "describe-module",
          timeoutMs: work.op === "call-tool" ? TOOL_CALL_TIMEOUT_MS : PREPARATION_TIMEOUT_MS,
        })
      ),
  );
}
