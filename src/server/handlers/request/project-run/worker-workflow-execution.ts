/**
 * Finds a workflow of the project and calls its functions in the project worker.
 *
 * The server never loads the workflow's module. It keeps the run: its state, waits, approvals,
 * agents and credential. The worker describes the workflow and answers one call at a time.
 *
 * @module server/handlers/request/project-run/worker-workflow-execution
 */

import { createProjectApiServices } from "#veryfront/agent/hosted/worker-agent-project-services.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import {
  getErrorMessage,
  INVALID_ARGUMENT,
  isVeryfrontError,
  ORCHESTRATION_ERROR,
  PROJECT_WORKER_RESTARTED,
} from "#veryfront/errors";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import {
  getWorkerPool,
  WorkerPoolLimitError,
  type WorkerPoolLimitReason,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { serverLogger } from "#veryfront/utils";
import {
  type DiscoveredWorkflow,
  discoverWorkflowsWith,
  type FoundWorkflow,
  type WorkflowFileExport,
} from "#veryfront/workflow/discovery/workflow-discovery.ts";
import {
  createHostWorkflowDefinition,
  type SendWorkflowCall,
} from "#veryfront/workflow/isolation/host-definition.ts";
import {
  getWorkerWorkflowModuleDescriptionSchema,
  type WorkerWorkflowWorkInput,
} from "#veryfront/workflow/isolation/worker-workflow-protocol.ts";
import type { HandlerContext } from "../../types.ts";
import { getProjectWorkerScope, summarizeDiscoveryFailures } from "../api/project-discovery.ts";
import {
  PREPARATION_TIMEOUT_MS,
  PROJECT_RUN_TIMEOUT_MS,
  type ProjectWorkOptions,
  requestModuleDescription,
  type RunProjectWork,
} from "../api/project-work-runner.ts";
import {
  createProjectModuleLoader,
  isProjectWorkOverload,
} from "../api/project-worker-discovery.ts";
import { createDescribedModuleFinder, type DescribedModules } from "./described-modules.ts";

const logger = serverLogger.component("project-run-execute");

/** How long a check or a new run waits for a busy worker pool. Both can be sent again. */
const MAX_ADMISSION_WAIT_MS = 5 * 60_000;
const ADMISSION_RETRY_MS = 1_000;

/** The pool refuses work for these reasons before any project code sees it. */
const NOT_ADMITTED: ReadonlySet<WorkerPoolLimitReason> = new Set([
  "worker_busy",
  "project_worker_limit",
  "project_concurrency_limit",
  "project_thread_limit",
  "pool_capacity",
  "project_queue_full",
  "pool_queue_full",
  "queue_timeout",
]);

/** A workflow the worker listed, and how to run work in its module. */
interface WorkerWorkflow extends FoundWorkflow {
  run: RunProjectWork;
}

async function discoverWorkerWorkflows(
  ctx: HandlerContext,
): Promise<DescribedModules<WorkerWorkflow>> {
  const load = createProjectModuleLoader(
    ctx,
    { kind: "workflow", scopeId: getProjectWorkerScope(ctx, "workflows") },
    async (run): Promise<WorkflowFileExport<{ id: string; run: RunProjectWork }>[]> => {
      const described = getWorkerWorkflowModuleDescriptionSchema().safeParse(
        await requestModuleDescription(run),
      );
      if (!described.success) {
        throw INVALID_ARGUMENT.create({ detail: "The module's workflows cannot be described" });
      }
      return described.data.workflows.map((item) => ({
        exportName: item.exportName,
        read() {
          if ("problem" in item) throw new TypeError(item.problem);
          return { id: item.id, run };
        },
      }));
    },
  );
  const { workflows, errors } = await discoverWorkflowsWith(
    { projectDir: ctx.projectDir, adapter: ctx.adapter, config: ctx.config, debug: ctx.debug },
    async (path) => await load(path) as WorkflowFileExport<{ id: string; run: RunProjectWork }>[],
  );
  if (errors.length > 0) {
    logger.warn("Some workflow modules could not be described", {
      errors: errors.length,
      failures: summarizeDiscoveryFailures(
        errors.map(({ filePath, error }) => ({ file: filePath, error: new Error(error) })),
        ctx.projectDir,
      ),
    });
  }
  return {
    items: new Map(workflows.map((workflow) => [workflow.id, workflow])),
    incomplete: errors.length > 0,
  };
}

const findListedWorkflow = createDescribedModuleFinder(discoverWorkerWorkflows);

/** Resolves after `ms`, or rejects with the reason of `signal`. */
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const stop = () => reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

function wasNotAdmitted(error: unknown): boolean {
  return error instanceof WorkerPoolLimitError && NOT_ADMITTED.has(error.reason);
}

/** The failure itself, when a module loader reported it as unavailable. */
function causeOf(error: unknown): unknown {
  return error instanceof DiscoveryUnavailableError ? error.cause : error;
}

/** Whether a module could not be prepared or described because the server is busy. */
function wasBusy(error: unknown): boolean {
  const cause = causeOf(error);
  return cause instanceof ProjectBuildLimitError || wasNotAdmitted(cause);
}

/** Whether the worker stopped, maybe for other work in it. */
function wasRestarted(error: unknown): boolean {
  const cause = causeOf(error);
  return isProjectWorkOverload(cause) ||
    (isVeryfrontError(cause) && cause.slug === PROJECT_WORKER_RESTARTED.slug);
}

/**
 * Run `work` until the pool admits it, or fail as it did last once `stopWaiting` ends the wait.
 * Work that may have started is never repeated.
 */
async function untilAdmitted<T>(
  work: () => Promise<T>,
  stopWaiting: AbortSignal,
  isRefusal: (error: unknown) => boolean = wasNotAdmitted,
): Promise<T> {
  while (true) {
    try {
      return await work();
    } catch (error) {
      if (!isRefusal(error)) throw error;
      await sleep(ADMISSION_RETRY_MS, stopWaiting).catch(() => {
        throw error;
      });
    }
  }
}

/** Limits how many calls of one project run at once. The others wait in order. */
class CallSlots {
  #used = 0;
  readonly #waiting = new Set<() => void>();

  get idle(): boolean {
    return this.#used === 0 && this.#waiting.size === 0;
  }

  async take(limit: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#used < limit) {
      this.#used++;
      return;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const stop = () => {
      this.#waiting.delete(resolve);
      reject(signal.reason);
    };
    this.#waiting.add(resolve);
    signal.addEventListener("abort", stop, { once: true });
    try {
      await promise;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  release(): void {
    const [next] = this.#waiting;
    if (next) {
      // The slot goes to the next call as it is.
      this.#waiting.delete(next);
      next();
    } else {
      this.#used--;
    }
  }
}

const callSlots = new Map<string, CallSlots>();

/**
 * Hold one of the project's slots for `work`. A step list can start more calls than the pool
 * queues. Half of the project's share stays free for describing the workflows of other runs.
 */
async function withCallSlot<T>(
  project: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const limit = Math.max(
    1,
    Math.floor(getWorkerPool().getLimits().maxActiveRequestsPerProject / 2),
  );
  let slots = callSlots.get(project);
  if (!slots) {
    slots = new CallSlots();
    callSlots.set(project, slots);
  }
  try {
    await slots.take(limit, signal);
    try {
      return await work();
    } finally {
      slots.release();
    }
  } finally {
    if (slots.idle) callSlots.delete(project);
  }
}

const callsNeverStarted = new WeakSet<Error>();

/** Whether a call failed because the server was busy, so none of its code ran. */
export function wasCallNeverStarted(error: unknown): boolean {
  return error instanceof Error && callsNeverStarted.has(error);
}

/** Sends the calls of one workflow to `run`, within the share of its project. */
export function createWorkflowSend(
  project: string,
  { run, exportName }: Pick<WorkerWorkflow, "run" | "exportName">,
  timeoutSignal: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
): SendWorkflowCall {
  return async (request, { call, signal, toolContext }) => {
    // The end of a run has no time limit, as when the code runs in the server. Any other call
    // without a signal is a check that someone waits for.
    const isCheck = !signal && call !== "completion" && call !== "failure";
    const work: WorkerWorkflowWorkInput = { op: "call", exportName, request };
    const options: ProjectWorkOptions = {
      signal,
      // This time starts once the call does. Waiting for its turn does not count.
      timeoutMs: isCheck ? PREPARATION_TIMEOUT_MS : PROJECT_RUN_TIMEOUT_MS,
      // Only a tool has a credential, for the requests the server sends for it.
      hostServices: createProjectApiServices(toolContext),
      // A run counts as stopped once its code has ended.
      waitForStop: true,
    };
    const stopWaiting = signal ??
      timeoutSignal(isCheck ? MAX_ADMISSION_WAIT_MS : PROJECT_RUN_TIMEOUT_MS);
    let mayHaveStarted = false;
    try {
      return await withCallSlot(project, stopWaiting, () =>
        untilAdmitted(async () => {
          mayHaveStarted = true;
          try {
            return await run(work, options);
          } catch (error) {
            if (wasNotAdmitted(error)) mayHaveStarted = false;
            throw error;
          }
        }, stopWaiting));
    } catch (cause) {
      if (mayHaveStarted || signal?.aborted) throw cause;
      const busy = ORCHESTRATION_ERROR.create({
        detail: "The project is busy, so the call did not start",
        status: 503,
        cause,
      });
      callsNeverStarted.add(busy);
      throw busy;
    }
  };
}

/**
 * The project's workflow with this id, or null when it has none.
 *
 * It is described in the environment of the run, which may differ from the one before. No step
 * has started yet, so a busy server is asked again, and a worker that stopped once more. Throws
 * `DiscoveryUnavailableError` when neither helped. A run that `keepsWaiting` asks a busy server
 * until `signal` is aborted, because it cannot be started again.
 */
export async function findWorkerWorkflow(
  ctx: HandlerContext,
  workflowId: string,
  options: {
    projectId: string;
    signal: AbortSignal;
    keepsWaiting: boolean;
    discover: () => Promise<DiscoveryResult>;
  },
): Promise<DiscoveredWorkflow | null> {
  const { projectId, signal, keepsWaiting, discover } = options;
  const stopWaiting = keepsWaiting
    ? signal
    : AbortSignal.any([signal, AbortSignal.timeout(MAX_ADMISSION_WAIT_MS)]);
  const find = async () => {
    const listed = await findListedWorkflow(ctx, await discover(), workflowId);
    if (!listed) return null;
    const work: WorkerWorkflowWorkInput = { op: "describe", exportName: listed.exportName };
    const definition = await createHostWorkflowDefinition(
      await listed.run(work, { signal, timeoutMs: PREPARATION_TIMEOUT_MS }),
      createWorkflowSend(projectId, listed),
    );
    // The list was made without the environment, which must not change the id.
    if (definition.id !== workflowId) return null;
    const { id, filePath, exportName } = listed;
    return { id, filePath, exportName, definition };
  };
  const findWhenAdmitted = () => untilAdmitted(find, stopWaiting, wasBusy);
  try {
    return await findWhenAdmitted().catch((error) => {
      if (signal.aborted || wasBusy(error) || !wasRestarted(error)) throw error;
      return findWhenAdmitted();
    });
  } catch (error) {
    signal.throwIfAborted();
    if (!wasBusy(error) && !wasRestarted(error)) throw error;
    throw new DiscoveryUnavailableError(getErrorMessage(error), { cause: causeOf(error) });
  }
}
