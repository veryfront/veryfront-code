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
export { isTaskDefinition, RetryableError } from "./index.ts";
export type { TaskChildRequest, TaskContext, TaskDefinition } from "./index.ts";
