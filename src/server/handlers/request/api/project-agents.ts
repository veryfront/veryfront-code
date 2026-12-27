/**
 * What a request may use of the agents, tools and prompts that a project's own
 * process described. A description that is missing or unusable answers 503: the
 * server neither leaves the item out silently nor loads its module itself.
 *
 * @module server/handlers/request/api/project-agents
 */

import type { DiscoveryResult } from "#veryfront/discovery";
import { getFailedModuleType } from "#veryfront/discovery/failed-module.ts";
import {
  createErrorResponse,
  getErrorMessage,
  isVeryfrontError,
  PROJECT_EXECUTION_UNAVAILABLE,
} from "#veryfront/errors";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import type { HandlerHelpers } from "#veryfront/security";
import {
  isAgentIsolationEnabled,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { serverLogger } from "#veryfront/utils";
import type { HandlerContext } from "../../types.ts";
import { buildProjectExecutionUnavailableResponse } from "../../utils/project-execution-unavailable.ts";
import { ensureProjectDiscovery } from "./project-discovery.ts";
import {
  isProjectWorkOverload,
  isProjectWorkTimeout,
  isUndescribedModule,
} from "./project-worker-discovery.ts";
import { isReportedByProjectWork } from "./project-work-runner.ts";

const logger = serverLogger.component("project-agents");

/** The kinds of project module an answer is built from. */
type DescribedKind = "agent" | "prompt" | "tool";

function unavailable(detail: string, cause?: unknown): Error {
  return PROJECT_EXECUTION_UNAVAILABLE.create({ detail, cause });
}

/**
 * Discover the project's agents and tools for a request that lists or calls
 * them. While the project's process loads them, a failure to do so is
 * `project-execution-unavailable`, or the overload that says when to try again.
 * Otherwise this is `discover` itself.
 */
export async function discoverProjectAgents(
  ctx: HandlerContext,
  discover: (ctx: HandlerContext) => Promise<DiscoveryResult>,
): Promise<DiscoveryResult> {
  if (!isAgentIsolationEnabled()) return await discover(ctx);
  if (resolveProjectExecution(ctx, "agent") === "refuse") {
    throw unavailable(
      "This server loads a project's agents and tools only in a runner process. " +
        "Set WORKER_ISOLATION_PROCESS and WORKER_ISOLATION_PROCESS_LAUNCHER",
    );
  }
  try {
    return await discover(ctx);
  } catch (error) {
    if (isProjectWorkOverload(error)) throw error;
    logger.warn("The project's agents and tools could not be described", {
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      error: getErrorMessage(error),
    });
    throw unavailable("The project's agents and tools could not be loaded. Try again", error);
  }
}

/** Refuse an answer that needs a module of one of `kinds` the process could not describe. */
export function assertModulesDescribed(
  discovery: DiscoveryResult,
  kinds: readonly DescribedKind[],
): void {
  if (!isAgentIsolationEnabled()) return;
  const missing = discovery.errors.some((failed) =>
    isUndescribedModule(failed.error) && kinds.some((kind) => kind === getFailedModuleType(failed))
  );
  if (missing) {
    throw unavailable("The project's process could not describe one of the project's modules");
  }
}

/** Refuse to list a project's agents when any of them may be missing from the list. */
export function assertAgentsListable(discovery: DiscoveryResult): void {
  if (!isAgentIsolationEnabled()) return;
  assertModulesDescribed(discovery, ["agent", "prompt"]);
  // An empty list would say that the project has no agents.
  if (
    discovery.agents.size === 0 &&
    discovery.errors.some((failed) => getFailedModuleType(failed) === "agent")
  ) {
    throw unavailable("None of the project's agents could be loaded");
  }
}

/**
 * Check a tool's input in the project's process, before the tool runs. The tool
 * has done nothing yet, so a process that was lost here leaves a call to repeat.
 */
export async function checkToolInputInWorker(
  check: (input: unknown, signal?: AbortSignal) => Promise<boolean>,
  input: unknown,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return await check(input, signal);
  } catch (error) {
    // An input whose check runs out of time does so on every try.
    if (isReportedByProjectWork(error) || isProjectWorkTimeout(error)) return false;
    if (isProjectWorkOverload(error)) throw error;
    throw unavailable("The project's process could not check the tool's input. Try again", error);
  }
}

/** The answer to a public request that project code could not run for, else undefined. */
export function answerProjectUnavailable(
  helpers: Pick<HandlerHelpers, "createResponseBuilder">,
  req: Request,
  ctx: HandlerContext,
  error: unknown,
  instance: string,
): Response | undefined {
  const detail = readProjectExecutionUnavailable(error);
  if (detail !== undefined) {
    return buildProjectExecutionUnavailableResponse(helpers, req, ctx, { detail, instance });
  }
  if (!isProjectWorkOverload(error) || !isVeryfrontError(error)) return undefined;
  const problem = createErrorResponse(error);
  if (error instanceof WorkerPoolLimitError && error.retryAfterSeconds !== undefined) {
    problem.headers.set("retry-after", String(error.retryAfterSeconds));
  }
  return helpers
    .createResponseBuilder(ctx)
    .withCORS(req, ctx.securityConfig?.cors)
    .withSecurity(ctx.securityConfig ?? undefined, req)
    .withCache("no-store")
    .withHeaders(problem.headers)
    .build(problem.body, problem.status);
}

/**
 * Register the project's agents for an API route that handed its request to one.
 * Returns the reason when this server cannot.
 */
export async function prepareAgentHandoff(
  ctx: HandlerContext,
  { startsAgent }: { startsAgent: boolean },
): Promise<string | undefined> {
  if (resolveProjectExecution(ctx, "agent") !== "runner") {
    return "This runtime does not run a project's agents for an API route";
  }
  if (!startsAgent) return undefined;
  try {
    const discovery = await discoverProjectAgents(ctx, ensureProjectDiscovery);
    assertAgentsListable(discovery);
    // An agent would run without a tool that is missing here.
    assertModulesDescribed(discovery, ["tool"]);
    return undefined;
  } catch (error) {
    const reason = readProjectExecutionUnavailable(error);
    if (reason === undefined) throw error;
    return reason;
  }
}

/** The reason to answer a request with when project code could not run for it, else undefined. */
export function readProjectExecutionUnavailable(error: unknown): string | undefined {
  if (!isVeryfrontError(error) || error.slug !== PROJECT_EXECUTION_UNAVAILABLE.slug) {
    return undefined;
  }
  return error.detail ?? error.message;
}
