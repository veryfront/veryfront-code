/**
 * Source-defined tasks for Veryfront projects.
 *
 * @module task
 *
 * @example Define a task in tasks/sync-data.ts
 * ```ts
 * import type { TaskContext } from "veryfront/task";
 *
 * export default {
 *   name: "Sync external data",
 *   async run(ctx: TaskContext) {
 *     return { synced: 42 };
 *   },
 * };
 * ```
 */
export {
  discoverProjectTaskRuntime,
  findProjectRuntimeTask,
  formatProjectRuntimeDiscoveryErrors,
  isTaskDefinition,
  listProjectRuntimeTasks,
  RetryableError,
  runTask,
} from "./index.ts";
export type {
  ProjectTaskRuntimeDiscovery,
  ProjectTaskRuntimeOptions,
  RunnableTask,
  RunTaskOptions,
  TaskChildRequest,
  TaskContext,
  TaskDefinition,
  TaskRunResult,
} from "./index.ts";
