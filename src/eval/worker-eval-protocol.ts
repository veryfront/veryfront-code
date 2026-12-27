/**
 * JSON protocol between the server and the eval handler of a project worker.
 *
 * The worker evaluates the eval's module, loads its dataset, and runs its
 * metrics and checks. The server calls the eval's target, reads project files
 * and stores the report, with the run's credential.
 *
 * @module eval/worker-eval-protocol
 */

import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  MAX_SCHEMA_VALIDATION_ERRORS,
  type SchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import type { EvalRecord, EvalReport } from "./types.ts";

/** Host service the worker calls once, right before the eval's code starts. */
export const EVAL_STARTED_SERVICE = "eval-started";
/** Host service that runs the eval's agent or tool for one case. */
export const EVAL_TARGET_SERVICE = "eval-target";
/** Host service that cancels one call of the target. */
export const EVAL_TARGET_CANCEL_SERVICE = "eval-target-cancel";
/** Host service that reads a dataset file of the project. */
export const EVAL_READ_FILE_SERVICE = "eval-read-file";
/** Host service that receives each finished case. */
export const EVAL_CASE_FINISHED_SERVICE = "eval-case-finished";

/** Host service that receives one record of the finished eval's report. */
export const EVAL_RECORD_SERVICE = "eval-record";
/** Host service that says whether the last failed model call was refused, and forgets it. */
export const EVAL_MODEL_DENIAL_SERVICE = "eval-model-denial";

export const getWorkerEvalWorkInputSchema = defineSchema((v) => {
  const text = () => v.string().min(1).max(1024);
  return v.discriminatedUnion("op", [
    v.object({ op: v.literal("describe-module") }).strict(),
    v.object({
      op: v.literal("run"),
      exportName: text(),
      id: text(),
      name: v.string(),
      filePath: v.string(),
      repetitions: v.number().int().min(1),
      input: v.unknown(),
      runId: text(),
      baseDir: v.string(),
      recordTimeoutMs: v.number().min(0).optional(),
      /** The server wants to hear of each finished case. */
      reportsProgress: v.boolean(),
    }).strict(),
  ]);
});
export type WorkerEvalWorkInput = InferSchema<ReturnType<typeof getWorkerEvalWorkInputSchema>>;

/** What the server needs to know of an eval before it runs. */
export const getWorkerEvalModuleDescriptionSchema = defineSchema((v) =>
  v.object({
    evals: v.array(
      v.object({
        exportName: v.string().min(1).max(1024),
        targetKind: v.enum(["agent", "tool", "dataset"]),
        id: v.string().max(1024),
        name: v.string(),
        target: v.string().min(1),
        repetitions: v.number().int().min(1),
        environmentContext: v.string().optional(),
        hasMockTools: v.boolean(),
      }).strict(),
    ).max(4096),
  }).strict()
);
export type WorkerEvalModuleDescription = InferSchema<
  ReturnType<typeof getWorkerEvalModuleDescriptionSchema>
>;

export const getWorkerEvalTargetCallSchema = defineSchema((v) =>
  v.object({
    callId: v.string().min(1).max(64),
    example: v.object({ id: v.string() }).passthrough(),
    repetition: v.number().int().min(1),
    input: v.unknown(),
  }).strict()
);
export const getWorkerEvalTargetCancelSchema = defineSchema((v) =>
  v.object({ callId: v.string().min(1).max(64) }).strict()
);
export const getWorkerEvalReadFileSchema = defineSchema((v) =>
  v.object({ path: v.string().min(1).max(4096) }).strict()
);
export const getWorkerEvalCaseFinishedSchema = defineSchema((v) =>
  v.object({
    index: v.number().int().min(0),
    total: v.number().int().min(0),
    repetition: v.number().int().min(1),
  }).strict()
);
export const getWorkerEvalModelDenialSchema = defineSchema((v) =>
  v.object({
    kind: v.enum([
      "billing",
      "spend-limit",
      "project-required",
      "unauthorized",
      "forbidden",
      "egress-blocked",
      "inference-policy",
    ]),
    code: v.string(),
    message: v.string(),
  }).strict().nullable()
);
export type WorkerEvalCaseFinished = InferSchema<
  ReturnType<typeof getWorkerEvalCaseFinishedSchema>
>;

/**
 * What came of an eval: its report, or why it did not start. The worker sends
 * the report's records on their own, ahead of the report, which is then of a
 * size that can cross in one piece.
 */
export type WorkerEvalOutcome =
  | { outcome: "report"; report: EvalReport }
  | { outcome: "invalid-input"; errors: SchemaValidationError[] }
  | { outcome: "schema-uncompilable" };

/** The parts of a report the server itself reads. The rest is stored as it is. */
const getReadReportPartsSchema = defineSchema((v) => {
  const count = () => v.number().int().min(0);
  return v.object({
    kind: v.literal("eval-report"),
    startedAt: v.string(),
    endedAt: v.string(),
    summary: v.object({
      records: count(),
      passed: count(),
      failed: count(),
      metrics: v.array(
        v.object({
          name: v.string(),
          family: v.string(),
          severity: v.enum(["gate", "soft", "budget"]),
          passed: count(),
          failed: count(),
          skipped: count(),
        }).passthrough(),
      ),
    }).passthrough(),
    records: v.array(v.unknown()).max(0),
  }).passthrough();
});

/** The parts of a record the server itself reads. */
const getReadRecordPartsSchema = defineSchema((v) => {
  const results = () =>
    v.array(
      v.object({
        name: v.string(),
        severity: v.enum(["gate", "soft", "budget"]),
        pass: v.boolean().optional(),
        skipped: v.boolean().optional(),
      }).passthrough(),
    ).optional();
  return v.object({
    id: v.string(),
    durationMs: v.number().min(0),
    completed: v.boolean(),
    error: v.string().optional(),
    metrics: results(),
    checks: results(),
  }).passthrough();
});

/** Whether a worker sent a record the server can read. */
export function isWorkerEvalRecord(value: unknown): value is EvalRecord {
  return getReadRecordPartsSchema().safeParse(value).success;
}

function isEvalReport(value: unknown): value is EvalReport {
  return getReadReportPartsSchema().safeParse(value).success;
}

const getWorkerEvalOutcomeSchema = defineSchema((v) =>
  v.discriminatedUnion("outcome", [
    v.object({ outcome: v.literal("report"), report: v.unknown() }).strict(),
    v.object({
      outcome: v.literal("invalid-input"),
      errors: v.array(v.object({ path: v.string(), message: v.string() }).strict())
        .max(MAX_SCHEMA_VALIDATION_ERRORS),
    }).strict(),
    v.object({ outcome: v.literal("schema-uncompilable") }).strict(),
  ])
);

/** The outcome a worker reported, or undefined when it has another shape. */
export function parseWorkerEvalOutcome(value: unknown): WorkerEvalOutcome | undefined {
  const parsed = getWorkerEvalOutcomeSchema().safeParse(value);
  if (!parsed.success) return undefined;
  if (parsed.data.outcome !== "report") return parsed.data;
  const { report } = parsed.data;
  return isEvalReport(report) ? { outcome: "report", report } : undefined;
}
