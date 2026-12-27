/**
 * Finds and runs the evals of a project in its project worker.
 *
 * The server never loads an eval's module. Discovery works with stand-ins the
 * worker described, so it names evals and refuses duplicates as usual. The
 * worker runs the dataset, metrics and checks. Every call of the eval's agent
 * or tool stays here, with the run's credential.
 *
 * @module server/handlers/request/project-run/worker-eval-execution
 */

import { createAgentHostService } from "#veryfront/agent/hosted/worker-agent-host-service.ts";
import { createProjectApiServices } from "#veryfront/agent/hosted/worker-agent-project-services.ts";
import { withHostAgentModelService } from "#veryfront/agent/hosted/worker-model-host.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { getErrorMessage, INVALID_ARGUMENT } from "#veryfront/errors";
import { assertProjectRelativeDatasetPath } from "#veryfront/eval/datasets.ts";
import type { EvalModuleLoader } from "#veryfront/eval/discovery.ts";
import {
  classifyEvalModelAccessDenial,
  createModelAccessDenialReport,
} from "#veryfront/eval/model-access.ts";
import {
  emitEvalRuntimeMetrics,
  type EvalRecordTiming,
  readEvalRecordTiming,
} from "#veryfront/eval/runner.ts";
import type {
  EvalDefinition,
  EvalExample,
  EvalProgressEvent,
  EvalRecord,
  EvalReport,
  RunEvalOptions,
} from "#veryfront/eval/types.ts";
import {
  EVAL_CASE_FINISHED_SERVICE,
  EVAL_READ_FILE_SERVICE,
  EVAL_RECORD_SERVICE,
  EVAL_STARTED_SERVICE,
  EVAL_TARGET_CANCEL_SERVICE,
  EVAL_TARGET_SERVICE,
  getWorkerEvalCaseFinishedSchema,
  getWorkerEvalModuleDescriptionSchema,
  getWorkerEvalReadFileSchema,
  getWorkerEvalTargetCallSchema,
  getWorkerEvalTargetCancelSchema,
  isWorkerEvalRecord,
  parseWorkerEvalOutcome,
  type WorkerEvalModuleDescription,
  type WorkerEvalOutcome,
  type WorkerEvalWorkInput,
} from "#veryfront/eval/worker-eval-protocol.ts";
import { captureSnapshotTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { join } from "#veryfront/platform/compat/path/index.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { HandlerContext } from "../../types.ts";
import { getProjectWorkerScope } from "../api/project-discovery.ts";
import {
  PROJECT_RUN_TIMEOUT_MS,
  requestModuleDescription,
  type RunProjectWork,
} from "../api/project-work-runner.ts";
import {
  createProjectModuleLoader,
  isProjectWorkOverload,
} from "../api/project-worker-discovery.ts";

/** Calls of the target one run may have open, or cancelled ahead of their start. */
const MAX_TARGET_CALLS = 64;
/** Distinct models the judges of one eval may use. */
const MAX_JUDGE_MODELS = 64;
/** Memory the records of one report may take in the server, which keeps them as JSON text. */
const MAX_REPORT_RECORDS_LENGTH = 32 * 1024 * 1024;

/** How to run the eval a stand-in was described from. Copies of a stand-in keep it. */
const WORKER_EVAL = Symbol("worker-eval");
interface WorkerEval {
  exportName: string;
  run: RunProjectWork;
}
type EvalStandIn = EvalDefinition & { [WORKER_EVAL]?: WorkerEval };

/** The eval could not start for lack of capacity. The same run may succeed later. */
export class WorkerEvalUnavailableError extends Error {}

function runsInWorker(): never {
  throw new Error("This part of an eval runs in the project worker");
}

function createEvalStandIn(
  { exportName, hasMockTools, ...description }: WorkerEvalModuleDescription["evals"][number],
  run: RunProjectWork,
): EvalStandIn {
  return {
    kind: "eval",
    ...description,
    dataset: { kind: "inline", load: runsInWorker },
    metrics: [],
    tags: [],
    metadata: {},
    // The adapter only reads that there are some, and refuses them.
    ...(hasMockTools ? { mockTools: {} } : {}),
    [WORKER_EVAL]: { exportName, run },
  };
}

/** Loads eval modules for discovery in the project worker. */
export function createWorkerEvalLoader(ctx: HandlerContext): {
  moduleLoader: EvalModuleLoader;
  /** Throws when a module was not described for lack of capacity, which discovery only lists. */
  assertDescribed(): void;
} {
  let unavailable: DiscoveryUnavailableError | undefined;
  const load = createProjectModuleLoader(
    ctx,
    { kind: "eval", scopeId: getProjectWorkerScope(ctx, "evals") },
    async (run) => {
      const described = getWorkerEvalModuleDescriptionSchema().safeParse(
        await requestModuleDescription(run),
      );
      if (!described.success) {
        throw INVALID_ARGUMENT.create({ detail: "The module's evals cannot be described" });
      }
      const exports: Record<string, EvalStandIn> = Object.create(null);
      for (const item of described.data.evals) {
        exports[item.exportName] = createEvalStandIn(item, run);
      }
      return exports;
    },
  );
  return {
    async moduleLoader(file) {
      try {
        return await load(file) as Record<string, unknown>;
      } catch (error) {
        if (error instanceof DiscoveryUnavailableError) unavailable ??= error;
        throw error;
      }
    },
    assertDescribed() {
      if (unavailable) {
        throw new WorkerEvalUnavailableError(unavailable.message, { cause: unavailable });
      }
    },
  };
}

/**
 * Read dataset files from disk for the worker. The project chooses the path and
 * may hold links, so the read follows none and stays inside the project.
 */
export function createDatasetFileReader(
  fs: unknown,
  projectDir: string,
): (path: string) => Promise<string> {
  return async (path) => {
    try {
      const { content } = await captureSnapshotTextReader(fs, "Project files").readUtf8(
        join(projectDir, path),
        projectDir,
        MAX_PROJECT_WORK_JSON_BYTES,
        "Dataset file",
      );
      return content;
    } catch (cause) {
      throw INVALID_ARGUMENT.create({
        detail: `Cannot read the dataset file "${path}": it must be a file inside the project, ` +
          "not a link, of at most 10 MiB of UTF-8 text",
        cause,
      });
    }
  };
}

/** How far the eval got, as this server knows it. */
interface EvalProgress {
  started: boolean;
  /** Each record of the report as JSON text: parsed, one can take many times the memory. */
  records: string[];
  timings: EvalRecordTiming[];
  failedRecords: number;
}

/** Create them in the run's async context, which they answer in. */
function createEvalHostServices(
  definition: EvalDefinition,
  options: WorkerEvalRunOptions,
  progress: EvalProgress,
): WorkerHostServices {
  let recordsLength = 0;
  const { adapters, readTextFile, onProgress, runId, context } = options;
  // Null marks a call that was cancelled before it arrived.
  const calls = new Map<string, AbortController | null>();
  const assertRoom = () => {
    if (calls.size >= MAX_TARGET_CALLS) {
      throw INVALID_ARGUMENT.create({ detail: "Too many calls of the eval's target" });
    }
  };

  async function callTarget(input: unknown, runSignal: AbortSignal): Promise<unknown> {
    const parsed = getWorkerEvalTargetCallSchema().safeParse(input);
    if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid eval target call" });
    // An eval that did not report its start may run again, so nothing may have run yet.
    if (!progress.started) throw INVALID_ARGUMENT.create({ detail: "The eval has not started" });
    const { callId, repetition } = parsed.data;
    const example: EvalExample = { input: undefined, ...parsed.data.example };
    if (calls.has(callId)) {
      if (calls.get(callId) === null) calls.delete(callId);
      throw INVALID_ARGUMENT.create({ detail: "The eval's target call was cancelled" });
    }
    assertRoom();
    const controller = new AbortController();
    calls.set(callId, controller);
    const signal = AbortSignal.any([runSignal, controller.signal]);
    try {
      if (definition.targetKind === "agent" && adapters.agent) {
        return await adapters.agent({ definition, example, repetition, signal });
      }
      if (definition.targetKind === "tool" && adapters.tool) {
        const call = { definition, example, repetition, runId, input: parsed.data.input, signal };
        return await adapters.tool(call);
      }
      throw INVALID_ARGUMENT.create({ detail: "This eval has no target to call" });
    } finally {
      calls.delete(callId);
    }
  }

  return withHostAgentModelService({
    ...createProjectApiServices(context),
    [EVAL_STARTED_SERVICE]: createAgentHostService((_input, signal) => {
      signal.throwIfAborted();
      if (progress.started) throw INVALID_ARGUMENT.create({ detail: "The eval already started" });
      progress.started = true;
      options.onExecutionOwned?.();
      return Promise.resolve(null);
    }),
    [EVAL_RECORD_SERVICE]: createAgentHostService((record) => {
      if (!isWorkerEvalRecord(record)) {
        throw INVALID_ARGUMENT.create({ detail: "The eval returned an invalid record" });
      }
      const text = JSON.stringify(record);
      recordsLength += text.length;
      if (recordsLength > MAX_REPORT_RECORDS_LENGTH) {
        throw INVALID_ARGUMENT.create({
          detail: "The eval's report is too large. Split its dataset into several evals",
        });
      }
      progress.records.push(text);
      progress.timings.push(readEvalRecordTiming(record));
      if (options.isFailedRecord(record)) progress.failedRecords++;
      return Promise.resolve(null);
    }),
    [EVAL_TARGET_SERVICE]: createAgentHostService(callTarget),
    [EVAL_TARGET_CANCEL_SERVICE]: createAgentHostService((input) => {
      const cancel = getWorkerEvalTargetCancelSchema().safeParse(input);
      if (!cancel.success) throw INVALID_ARGUMENT.create({ detail: "Invalid eval target call" });
      const call = calls.get(cancel.data.callId);
      if (call) call.abort();
      else if (call === undefined) {
        assertRoom();
        calls.set(cancel.data.callId, null);
      }
      return Promise.resolve(null);
    }),
    [EVAL_READ_FILE_SERVICE]: createAgentHostService(async (input) => {
      const file = getWorkerEvalReadFileSchema().safeParse(input);
      if (!file.success) throw INVALID_ARGUMENT.create({ detail: "Invalid dataset path" });
      assertProjectRelativeDatasetPath(file.data.path);
      const text = await readTextFile(file.data.path);
      if (utf8ByteLength(JSON.stringify({ result: text })) > MAX_PROJECT_WORK_JSON_BYTES) {
        throw INVALID_ARGUMENT.create({
          detail: "The dataset file is larger than the 10 MiB an eval may read at once",
        });
      }
      return text;
    }),
    ...(onProgress
      ? {
        [EVAL_CASE_FINISHED_SERVICE]: createAgentHostService(async (input) => {
          const event = getWorkerEvalCaseFinishedSchema().safeParse(input);
          if (!event.success) throw INVALID_ARGUMENT.create({ detail: "Invalid eval progress" });
          await onProgress(event.data);
          return null;
        }),
      }
      : {}),
  }, {
    maxModels: MAX_JUDGE_MODELS,
    explainModelFailure: (error) => {
      const denial = classifyEvalModelAccessDenial(error);
      return denial && createModelAccessDenialReport(denial);
    },
  });
}

export interface WorkerEvalRunOptions
  extends Required<Pick<RunEvalOptions, "adapters" | "baseDir" | "runId">> {
  input: unknown;
  signal?: AbortSignal;
  recordTimeoutMs?: number;
  /** Reads a dataset file by its path in the project. */
  readTextFile: NonNullable<RunEvalOptions["readTextFile"]>;
  onProgress?: (
    event: Pick<Extract<EvalProgressEvent, { index: number }>, "index" | "total" | "repetition">,
  ) => void | Promise<void>;
  /** The run's credential and project, for requests the server sends for the eval's code. */
  context: { authToken?: string; projectId: string; projectSlug?: string };
  onExecutionOwned?: () => void;
  /** Whether a record counts as failed, read from the record itself. */
  isFailedRecord: (record: EvalRecord) => boolean;
}

/** A finished eval. Its report holds no records: they come beside it, as JSON text. */
export interface WorkerEvalReport {
  outcome: "report";
  report: EvalReport;
  records: readonly string[];
  failedRecords: number;
}

/** Put the records of a report into the indented JSON text of that report. */
export function insertRecords(reportText: string, records: readonly string[]): string {
  // Only the report's own field is indented by two spaces, and text in it has no line breaks.
  const field = '\n  "records": []';
  const start = reportText.indexOf(field);
  if (start < 0) throw new TypeError("The report has no place for its records");
  const end = start + field.length;
  return `${reportText.slice(0, end - 1)}\n    ${records.join(",\n    ")}\n  ]${
    reportText.slice(end)
  }`;
}

/** Run the eval behind a stand-in that {@link createWorkerEvalLoader} loaded. */
export async function runWorkerEval(
  definition: EvalDefinition,
  options: WorkerEvalRunOptions,
): Promise<Exclude<WorkerEvalOutcome, { outcome: "report" }> | WorkerEvalReport> {
  const target = (definition as EvalStandIn)[WORKER_EVAL];
  if (!target || !definition.source) {
    throw INVALID_ARGUMENT.create({ detail: "This eval was not described by the project worker" });
  }
  const progress: EvalProgress = { started: false, records: [], timings: [], failedRecords: 0 };
  const work: WorkerEvalWorkInput = {
    op: "run",
    exportName: target.exportName,
    id: definition.id,
    name: definition.name,
    filePath: definition.source.filePath,
    repetitions: definition.repetitions,
    input: options.input,
    runId: options.runId,
    baseDir: options.baseDir,
    recordTimeoutMs: options.recordTimeoutMs,
    reportsProgress: options.onProgress !== undefined,
  };
  let output: unknown;
  try {
    output = await target.run(work, {
      signal: options.signal,
      timeoutMs: PROJECT_RUN_TIMEOUT_MS,
      hostServices: createEvalHostServices(definition, options, progress),
      // Whoever cancelled the run is told that its code has stopped.
      waitForStop: true,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    // Once the eval started, its target may have had effects.
    if (progress.started || !isProjectWorkOverload(error)) throw error;
    throw new WorkerEvalUnavailableError(getErrorMessage(error), { cause: error });
  }
  const outcome = parseWorkerEvalOutcome(output);
  if (!outcome) throw INVALID_ARGUMENT.create({ detail: "The eval returned an invalid report" });
  if (outcome.outcome !== "report") return outcome;
  if (outcome.report.summary.records !== progress.records.length) {
    throw INVALID_ARGUMENT.create({ detail: "The eval returned an incomplete report" });
  }
  // The report describes the eval this run started, whatever its code did.
  const report = {
    ...outcome.report,
    records: [],
    runId: options.runId,
    definitionId: definition.id,
    targetKind: definition.targetKind,
    target: definition.target,
  };
  emitEvalRuntimeMetrics(report, progress.timings);
  return {
    outcome: "report",
    report,
    records: progress.records,
    failedRecords: progress.failedRecords,
  };
}
