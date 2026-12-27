/**
 * `node:worker_threads` as imports see it while the module load guard is on.
 *
 * Replacing `Worker` on the built-in's default export reaches `require()` and
 * default imports, but not the named export. The guard resolves imports of the
 * built-in here instead, so the named export is the guarded class too.
 *
 * @module security/guarded-worker-threads
 */
import workerThreads from "node:worker_threads";

export * from "node:worker_threads";
export { default } from "node:worker_threads";
export const Worker = workerThreads.Worker;
