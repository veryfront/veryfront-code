/**
 * JSON protocol between the server and the task handler of a project worker.
 *
 * The worker evaluates the task's module, checks its input and output, and
 * runs it. The server keeps the run's credential, starts child runs and
 * writes the run's records. Values of the task are parsed JSON, so only the
 * size limits of a work request and of a run's output apply to them.
 *
 * @module task/worker-task-protocol
 */

import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import { MAX_SCHEMA_VALIDATION_ERRORS } from "#veryfront/schemas/validation-errors.ts";
import type { TaskRunResult } from "./runner.ts";

/** Host service that records the task's schemas before it starts. */
export const TASK_SCHEMAS_SERVICE = "task-schemas";
/** Host service the worker calls once, right before the task's code starts. */
export const TASK_STARTED_SERVICE = "task-started";
/** Host service behind `ctx.runChild`. */
export const TASK_CHILD_SERVICE = "task-child";

export const getWorkerTaskSchemasSchema = defineSchema((v) => {
  const document = () => v.union([v.boolean(), v.record(v.string(), getJsonValueSchema())]);
  return v.object({ input: document().nullable(), output: document().nullable() }).strict();
});

export const getWorkerTaskChildSchema = defineSchema((v) =>
  v.object({
    target: v.object({
      type: v.enum(["agent", "workflow", "task"]),
      id: v.string().min(1).max(1024),
    }).strict(),
    input: v.unknown(),
    idempotencyKey: v.string().max(255),
  }).strict()
);

export const getWorkerTaskWorkInputSchema = defineSchema((v) => {
  const text = () => v.string().min(1).max(1024);
  return v.discriminatedUnion("op", [
    v.object({ op: v.literal("describe-module") }).strict(),
    v.object({
      op: v.literal("run"),
      exportName: text(),
      task: v.object({ id: text(), name: v.string() }).strict(),
      config: v.record(v.string(), v.unknown()),
      input: v.unknown(),
      runId: text(),
      projectId: text(),
      environmentId: text().optional(),
      attempt: v.number().int().min(1).optional(),
      debug: v.boolean().optional(),
      /** The server records the task's schemas before the task starts. */
      recordsSchemas: v.boolean(),
    }).strict(),
  ]);
});
export type WorkerTaskWorkInput = InferSchema<ReturnType<typeof getWorkerTaskWorkInputSchema>>;

/** The exports of a module that look like tasks. */
export const getWorkerTaskModuleDescriptionSchema = defineSchema((v) =>
  v.object({
    tasks: v.array(
      v.object({
        exportName: v.string().min(1).max(1024),
        name: v.string().optional(),
        /** Why the export is not a valid task definition. */
        problem: v.string().optional(),
      }).strict(),
    ).max(4096),
  }).strict()
);
export type WorkerTaskModuleDescription = InferSchema<
  ReturnType<typeof getWorkerTaskModuleDescriptionSchema>
>;

const getTaskRunResultSchema = defineSchema((v) => {
  const sha256 = () => v.string().regex(/^[0-9a-f]{64}$/).nullable();
  const errors = () =>
    v.array(v.object({ path: v.string(), message: v.string() }).strict())
      .max(MAX_SCHEMA_VALIDATION_ERRORS);
  return v.object({
    success: v.boolean(),
    result: v.unknown(),
    error: v.string().optional(),
    durationMs: v.number().min(0),
    retryable: v.literal(true).optional(),
    errorCode: v.enum([
      "INPUT_VALIDATION_FAILED",
      "OUTPUT_VALIDATION_FAILED",
      "TASK_FILESYSTEM_READ_ONLY",
      "TASK_EXECUTION_FAILED",
    ]).optional(),
    errorDetail: v.object({
      errors: errors(),
      reason: v.enum(["invalid", "schema_uncompilable"]).optional(),
    }).strict().optional(),
    inputSchemaSha256: sha256().optional(),
    outputSchemaSha256: sha256().optional(),
    schemaViolation: v.object({
      phase: v.enum(["input", "output", "identity"]),
      reason: v.enum(["invalid", "schema_uncompilable", "identity_missing", "identity_mismatch"]),
      schema_sha256: sha256(),
      errors: errors(),
      detected_at: v.string().max(64),
    }).strict().nullable().optional(),
  }).strict();
});

/** The result a worker reported, or undefined when it has another shape. */
export function parseWorkerTaskResult(value: unknown): TaskRunResult | undefined {
  const parsed = getTaskRunResultSchema().safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
