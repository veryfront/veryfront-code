/**
 * Loads a project's agent, tool, resource, prompt and task modules in its project worker, so
 * that the server discovers and runs them without evaluating them itself.
 *
 * @module server/handlers/request/api/project-worker-discovery
 */

import { isVeryfrontError, TIMEOUT_ERROR } from "#veryfront/errors";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { MCP_FUNCTION_TIMEOUT_MS } from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import { isUnreadableSourceError } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import type { ProjectWorkKind } from "#veryfront/security/sandbox/worker-types.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import type { HandlerContext } from "../../types.ts";
import {
  isReportedByProjectWork,
  PREPARATION_TIMEOUT_MS,
  prepareProjectWork,
  PROJECT_RUN_TIMEOUT_MS,
  type ProjectWorkOptions,
  requestModuleDescription,
  type RunProjectWork,
  toCallerError,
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

/** The time of a worker for functions of MCP servers, with 10 seconds to start and load the module. */
const MCP_FUNCTIONS_RUN_TIMEOUT_MS = MCP_FUNCTION_TIMEOUT_MS + 10_000;
const MAX_RETRY_DELAY_MS = 1_000;

/** Whether no worker took the work, so none of the project's code has run. */
function wasNotAdmitted(error: unknown): boolean {
  return error instanceof WorkerPoolLimitError && error.budgetOutcome === undefined &&
    error.reason !== "shutting_down";
}

/**
 * Run work in a worker of its own. While the server has none, wait for one for up to `waitMs`, also
 * when the queue for workers is full. The work then has `runMs`.
 */
export async function runWhenAdmitted(
  run: RunProjectWork,
  work: unknown,
  options: Omit<ProjectWorkOptions, "timeoutMs" | "runTimeoutMs" | "disposable">,
  { waitMs, runMs }: { waitMs: number; runMs: number },
): Promise<unknown> {
  const deadline = performance.now() + waitMs;
  for (let pause = 100;; pause = Math.min(pause * 2, MAX_RETRY_DELAY_MS)) {
    try {
      return await run(work, {
        ...options,
        disposable: true,
        timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
        runTimeoutMs: Math.max(1, Math.ceil(runMs)),
      });
    } catch (error) {
      if (!wasNotAdmitted(error) || deadline - performance.now() <= pause) throw error;
      await sleep(pause, options.signal);
    }
  }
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

function failForCaller(error: unknown): never {
  throw toCallerError(error);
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
      loadWorkerAgentModule((work, { timeoutMs = PREPARATION_TIMEOUT_MS, ...options } = {}) => {
        if (work.op === "describe-module") return requestModuleDescription(run);
        if (work.op === "resolve-mcp-values") {
          // Late in a listing, there is still time to wait for a worker.
          const runMs = Math.min(MCP_FUNCTIONS_RUN_TIMEOUT_MS, timeoutMs / 2);
          return runWhenAdmitted(run, work, options, { waitMs: timeoutMs - runMs, runMs })
            .catch(failForCaller);
        }
        if (work.op === "decide-approval") {
          return runWhenAdmitted(run, work, options, { waitMs: timeoutMs, runMs: timeoutMs })
            .catch(failForCaller);
        }
        // Middleware keeps its state in the worker that the turns of its agent share.
        const output = work.op === "run-middleware"
          ? run(work, { ...options, kind: "agent-middleware", timeoutMs: PROJECT_RUN_TIMEOUT_MS })
          : run(work, {
            ...options,
            // Each of these owns its module state and background work.
            disposable: work.op === "call-tool" || work.op === "read-resource" ||
              work.op === "render-prompt" || work.op === "call-hook" ||
              work.op === "check-output",
            timeoutMs: work.op === "call-tool" ? TOOL_CALL_TIMEOUT_MS : timeoutMs,
          });
        return output.catch(failForCaller);
      }),
  );
}
