/**
 * Runs a task of the project in its project worker.
 *
 * The server never loads the task's module. The worker checks the task's
 * input, runs it and checks its output. Child runs, platform requests and the
 * run's records stay here, with the run's credential.
 *
 * @module server/handlers/request/project-run/worker-task-execution
 */

import { createAgentHostService } from "#veryfront/agent/hosted/worker-agent-host-service.ts";
import { createProjectApiServices } from "#veryfront/agent/hosted/worker-agent-project-services.ts";
import { createProjectDiscoveryConfig, type DiscoveryResult } from "#veryfront/discovery";
import { discoverItemsWith } from "#veryfront/discovery/discovery-engine.ts";
import { taskHandler } from "#veryfront/discovery/handlers/task-handler.ts";
import { type DiscoveryHandler, DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import {
  getErrorMessage,
  INVALID_ARGUMENT,
  isVeryfrontError,
  PROJECT_WORKER_RESTARTED,
} from "#veryfront/errors";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import type { TaskExecutionLifecycle } from "#veryfront/task/run-definition.ts";
import { TASK_EXECUTION_FAILED_CODE, type TaskRunResult } from "#veryfront/task/runner.ts";
import {
  getWorkerTaskChildSchema,
  getWorkerTaskModuleDescriptionSchema,
  getWorkerTaskSchemasSchema,
  parseWorkerTaskResult,
  TASK_CHILD_SERVICE,
  TASK_SCHEMAS_SERVICE,
  TASK_STARTED_SERVICE,
  type WorkerTaskModuleDescription,
  type WorkerTaskWorkInput,
} from "#veryfront/task/worker-task-protocol.ts";
import { serverLogger } from "#veryfront/utils";
import type { HandlerContext } from "../../types.ts";
import {
  getProjectWorkerScope,
  PRODUCTION_DISCOVERY_ERROR_RETRY_MS,
  shouldCacheCompletedDiscovery,
  summarizeDiscoveryFailures,
} from "../api/project-discovery.ts";
import { PREPARATION_TIMEOUT_MS, type RunProjectWork } from "../api/project-work-runner.ts";
import {
  createProjectModuleLoader,
  isProjectWorkOverload,
} from "../api/project-worker-discovery.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import type { executeDiscoveredTaskRun } from "./task-execution.ts";
import { getProjectRunObservationAbortReason } from "./observation-request.ts";
import type { HostSchemaCapture } from "./schema-capture.ts";

const logger = serverLogger.component("project-run-execute");

/** The run's own deadline ends a task. This only bounds a task that has none. */
const TASK_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

/** A task the worker described, and how to run work in its module. */
class WorkerTask {
  constructor(
    readonly description: WorkerTaskModuleDescription["tasks"][number],
    readonly run: RunProjectWork,
  ) {}
}

interface DiscoveredTasks {
  tasks: ReadonlyMap<string, WorkerTask>;
  /** Set when a module failed: describe the modules again from then on. */
  retryAt?: number;
}

/** Tasks per discovery, which already stands for one state of the project's source. */
const discoveredTasks = new WeakMap<DiscoveryResult, Promise<DiscoveredTasks>>();

/** Describe the module, apart from the workers that tasks run in. */
async function requestDescription(run: RunProjectWork): Promise<unknown> {
  const describe = () =>
    run({ op: "describe-module" }, { timeoutMs: PREPARATION_TIMEOUT_MS, describes: true });
  try {
    return await describe();
  } catch (error) {
    if (!isVeryfrontError(error) || error.slug !== PROJECT_WORKER_RESTARTED.slug) throw error;
    // Another module may have stopped the worker that describes them. One that stops it itself does so again.
    return await describe();
  }
}

async function describeTaskModule(run: RunProjectWork): Promise<Record<string, WorkerTask>> {
  const described = getWorkerTaskModuleDescriptionSchema().safeParse(
    await requestDescription(run),
  );
  if (!described.success) {
    throw INVALID_ARGUMENT.create({ detail: "The module's tasks cannot be described" });
  }
  const exports: Record<string, WorkerTask> = Object.create(null);
  for (const task of described.data.tasks) exports[task.exportName] = new WorkerTask(task, run);
  return exports;
}

async function discoverWorkerTasks(ctx: HandlerContext): Promise<DiscoveredTasks> {
  const tasks = new Map<string, WorkerTask>();
  const handler: DiscoveryHandler<WorkerTask> = {
    typeName: "task",
    validate: (value): value is WorkerTask => value instanceof WorkerTask,
    prepare: (task) => {
      if (task.description.problem !== undefined) throw new TypeError(task.description.problem);
      return task;
    },
    getId: (_task, file, dir) => taskHandler.getId({}, file, dir),
    register: (_id, task) => task,
    getResultMap: () => tasks,
  };
  const { baseDir, taskDirs } = createProjectDiscoveryConfig({
    projectDir: ctx.projectDir,
    config: ctx.config,
    fsAdapter: ctx.adapter.fs,
  });
  const errors = await discoverItemsWith(handler, {
    baseDir,
    dirs: taskDirs,
    fsAdapter: ctx.adapter.fs,
    loadModule: createProjectModuleLoader(
      ctx,
      { kind: "task", scopeId: getProjectWorkerScope(ctx, "tasks") },
      describeTaskModule,
    ),
  });
  if (errors.length > 0) {
    logger.warn("Some task modules could not be described", {
      errors: errors.length,
      failures: summarizeDiscoveryFailures(errors, ctx.projectDir),
    });
    // A release keeps its defects, so it does not pay for them on every run.
    const keepMs = shouldCacheCompletedDiscovery(ctx) ? PRODUCTION_DISCOVERY_ERROR_RETRY_MS : 0;
    return { tasks, retryAt: Date.now() + keepMs };
  }
  return { tasks };
}

async function findWorkerTask(
  ctx: HandlerContext,
  discovery: DiscoveryResult,
  taskId: string,
): Promise<WorkerTask | undefined> {
  // Runs that start together share one discovery: nothing is awaited between
  // finding no current entry and setting one.
  const existing = discoveredTasks.get(discovery);
  if (existing) {
    const { tasks, retryAt } = await existing;
    if (retryAt === undefined || Date.now() < retryAt) return tasks.get(taskId);
    if (discoveredTasks.get(discovery) !== existing) {
      return await findWorkerTask(ctx, discovery, taskId);
    }
  }
  const discovered = discoverWorkerTasks(ctx);
  discoveredTasks.set(discovery, discovered);
  try {
    return (await discovered).tasks.get(taskId);
  } catch (error) {
    if (discoveredTasks.get(discovery) === discovered) discoveredTasks.delete(discovery);
    throw error;
  }
}

export interface WorkerTaskRunOptions {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  signal: AbortSignal;
  /** The current discovery, which stands for one state of the project's source. */
  discover: () => Promise<DiscoveryResult>;
  taskId: string;
  control?: { throwIfExpired(): void };
  runChild: Parameters<typeof executeDiscoveredTaskRun>[0]["runChild"];
  authToken?: string;
  onExecutionOwned?: () => void;
  captureSchemas?: HostSchemaCapture;
  lifecycle?: TaskExecutionLifecycle;
}

/** How far the task got, as this server knows it. */
interface TaskProgress {
  /** The worker was told that the task's code may start. */
  entered: boolean;
  /** Records the start of the task. */
  start?: Promise<void>;
}

/** Create them in the run's async context, which they answer in. */
function createTaskHostServices(
  options: WorkerTaskRunOptions,
  progress: TaskProgress,
): WorkerHostServices {
  const { request, ctx, signal, runChild, captureSchemas, lifecycle } = options;
  return {
    ...createProjectApiServices({
      authToken: options.authToken,
      projectId: request.projectId,
      projectSlug: ctx.projectSlug,
    }),
    ...(captureSchemas
      ? {
        [TASK_SCHEMAS_SERVICE]: createAgentHostService(async (input) => {
          const schemas = getWorkerTaskSchemasSchema().safeParse(input);
          if (!schemas.success) throw INVALID_ARGUMENT.create({ detail: "Invalid task schemas" });
          await captureSchemas({
            inputSchema: schemas.data.input,
            outputSchema: schemas.data.output,
          }, signal);
          return null;
        }),
      }
      : {}),
    [TASK_STARTED_SERVICE]: createAgentHostService(async () => {
      if (progress.entered) throw INVALID_ARGUMENT.create({ detail: "The task already started" });
      signal.throwIfAborted();
      progress.entered = true;
      options.onExecutionOwned?.();
      progress.start = lifecycle?.started();
      await progress.start;
      return null;
    }),
    [TASK_CHILD_SERVICE]: createAgentHostService(async (input, callSignal) => {
      const child = getWorkerTaskChildSchema().safeParse(input);
      if (!child.success) throw INVALID_ARGUMENT.create({ detail: "Invalid task child request" });
      return await runChild(child.data, callSignal);
    }),
  };
}

/** A failure of the worker rather than of the task's own code. */
function describeWorkerFailure(
  error: unknown,
  progress: TaskProgress,
  durationMs: number,
): TaskRunResult {
  const failure = { success: false, error: getErrorMessage(error), durationMs };
  // The task may have had effects by now, so nothing here asks for another attempt.
  if (progress.entered) return { ...failure, errorCode: TASK_EXECUTION_FAILED_CODE };
  const cause = error instanceof DiscoveryUnavailableError ? error.cause : error;
  if (!isProjectWorkOverload(cause)) throw error;
  return { ...failure, error: getErrorMessage(cause), retryable: true };
}

/** Run the task in the project worker, or return undefined when the project has no such task. */
export async function executeWorkerTaskRun(
  options: WorkerTaskRunOptions,
): Promise<TaskRunResult | undefined> {
  const { request, ctx, signal, taskId, lifecycle } = options;
  const start = performance.now();
  const progress: TaskProgress = { entered: false };
  let result: TaskRunResult;
  try {
    const task = await findWorkerTask(ctx, await options.discover(), taskId);
    if (!task) return undefined;
    options.control?.throwIfExpired();
    const { exportName, name } = task.description;
    const environmentId = request.runtimeTargetEnvironmentId === undefined
      ? ctx.environmentId
      : request.runtimeTargetEnvironmentId ?? undefined;
    const work: WorkerTaskWorkInput = {
      op: "run",
      exportName,
      task: { id: taskId, name: name?.trim() ? name : taskId },
      config: request.config ?? {},
      input: request.input,
      runId: request.runId,
      projectId: request.projectId,
      environmentId,
      attempt: request.attempt,
      debug: ctx.debug,
      recordsSchemas: options.captureSchemas !== undefined,
    };
    const output = await task.run(work, {
      signal,
      timeoutMs: TASK_TIMEOUT_MS,
      hostServices: createTaskHostServices(options, progress),
      // Whoever cancelled the run is told that its code has stopped.
      waitForStop: true,
    });
    const parsed = parseWorkerTaskResult(output);
    if (!parsed) throw INVALID_ARGUMENT.create({ detail: "The task returned an invalid result" });
    result = parsed;
  } catch (error) {
    if (signal.aborted) throw getProjectRunObservationAbortReason(signal);
    result = describeWorkerFailure(error, progress, Math.round(performance.now() - start));
  }
  // The worker may be lost while its start is still being recorded.
  const recorded = await progress.start?.then(() => true, () => false);
  // An abort is not settlement evidence and terminal runs reject new observations.
  if (!recorded || signal.aborted) return result;
  try {
    await lifecycle?.finished(result.success);
    return result;
  } catch (error) {
    if (signal.aborted) throw getProjectRunObservationAbortReason(signal);
    const { result: _result, retryable: _retryable, ...run } = result;
    return {
      ...run,
      success: false,
      error: getErrorMessage(error),
      errorCode: TASK_EXECUTION_FAILED_CODE,
    };
  }
}
