/**
 * Eval handler of a project worker: describes the evals a project module
 * exports, and runs one of them.
 *
 * @module eval/worker-eval-work
 */

import { callAgentHostService } from "#veryfront/agent/hosted/worker-agent-host-service.ts";
import { enableWorkerProjectApis } from "#veryfront/agent/hosted/worker-project-apis.ts";
import { refuseHostModelsForAgents } from "#veryfront/agent/runtime/host-model-resolver.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import type { ProjectWorkHandler } from "#veryfront/security/sandbox/project-work-handler.ts";
import { MAX_PROJECT_WORK_JSON_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { checkDeclaredSchema } from "#veryfront/task/io-contract.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { isEvalDefinition } from "./factory.ts";
import { explainHostModelFailuresWith } from "./judge-model.ts";
import { readModelAccessDenialReport, ReportedModelAccessDenialError } from "./model-access.ts";
import { runHostedEval } from "./runner.ts";
import type { EvalExample, EvalRecord, RunEvalOptions } from "./types.ts";
import { readOwnEvalEnvironmentContextText } from "./validation.ts";
import {
  EVAL_CASE_FINISHED_SERVICE,
  EVAL_READ_FILE_SERVICE,
  EVAL_RECORD_SERVICE,
  EVAL_STARTED_SERVICE,
  EVAL_TARGET_CANCEL_SERVICE,
  EVAL_TARGET_SERVICE,
  getWorkerEvalWorkInputSchema,
  MAX_REPORT_RECORDS_LENGTH,
  REPORT_TOO_LARGE,
  type WorkerEvalCaseFinished,
  type WorkerEvalModuleDescription,
  type WorkerEvalOutcome,
  type WorkerEvalWorkInput,
} from "./worker-eval-protocol.ts";

type ModuleExports = Readonly<Record<string, unknown>>;
type EvalRun = Extract<WorkerEvalWorkInput, { op: "run" }>;

// Project modules define schemas while they are evaluated. The worker loads this
// handler first, so the validator is there for them.
ensureBuiltinSchemaValidator();
enableWorkerProjectApis();
refuseHostModelsForAgents(
  "Code of an eval in a project worker cannot call an agent directly. Use an eval of that agent",
);

// The server knows from the provider's own error whether a judge's model was refused.
explainHostModelFailuresWith((error) => {
  const denial = readModelAccessDenialReport(error);
  return denial ? new ReportedModelAccessDenialError(denial) : error;
});

// Captured before project code runs, which shares these globals.
const { entries: objectEntries, hasOwn } = Object;
const { stringify } = JSON;

/**
 * Ends an eval at the first case whose result the server could not take, before
 * the remaining cases run. The server checks the same limits when it gets them.
 */
function createRecordLimit(): (record: EvalRecord) => void {
  let length = 0;
  return (record) => {
    const text = stringify(record);
    if (utf8ByteLength(text) > MAX_PROJECT_WORK_JSON_BYTES) {
      throw INVALID_ARGUMENT.create({
        detail: `The result of eval case "${record.id}" is larger than 10 MiB`,
      });
    }
    length += text.length;
    if (length > MAX_REPORT_RECORDS_LENGTH) {
      throw INVALID_ARGUMENT.create({ detail: REPORT_TOO_LARGE });
    }
  };
}

function describeModule(module: ModuleExports): WorkerEvalModuleDescription {
  const evals: WorkerEvalModuleDescription["evals"] = [];
  for (const [exportName, value] of objectEntries(module)) {
    if (!isEvalDefinition(value)) continue;
    const environmentContext = readOwnEvalEnvironmentContextText(value);
    evals.push({
      exportName,
      targetKind: value.targetKind,
      id: value.id,
      name: value.name,
      target: value.target,
      repetitions: value.repetitions,
      ...(environmentContext === undefined ? {} : { environmentContext }),
      hasMockTools: value.mockTools !== undefined,
    });
  }
  return { evals };
}

/** Ask the server to run the target for one case. `signal` ends that call alone. */
async function callTarget(
  call: { example: EvalExample; repetition: number; input?: unknown },
  signal: AbortSignal | undefined,
): Promise<unknown> {
  signal?.throwIfAborted();
  const callId = crypto.randomUUID();
  const inRun = AsyncLocalStorage.snapshot();
  const cancel = () => {
    inRun(() => callAgentHostService(EVAL_TARGET_CANCEL_SERVICE, { callId }, { urgent: true }))
      // A run that has ended already cancelled its calls.
      .catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await callAgentHostService(EVAL_TARGET_SERVICE, { callId, ...call });
  } catch (error) {
    // A cancelled call fails with the reason of the case that cancelled it.
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function runExportedEval(
  module: ModuleExports,
  run: EvalRun,
  signal: AbortSignal,
): Promise<WorkerEvalOutcome> {
  const exported = hasOwn(module, run.exportName) ? module[run.exportName] : undefined;
  if (!isEvalDefinition(exported)) {
    throw INVALID_ARGUMENT.create({ detail: "The module does not export this eval" });
  }
  if (exported.inputSchema !== undefined) {
    const check = await checkDeclaredSchema(exported.inputSchema, run.input);
    if (check.outcome === "invalid") return { outcome: "invalid-input", errors: check.errors };
    if (check.outcome === "schema_uncompilable") return { outcome: "schema-uncompilable" };
  }
  const definition = {
    ...exported,
    id: run.id,
    name: run.name,
    repetitions: run.repetitions,
    source: { filePath: run.filePath, exportName: run.exportName },
  };
  let notices = Promise.resolve();
  const options: RunEvalOptions = {
    adapters: {
      agent: ({ example, repetition, signal }) =>
        callTarget({ example, repetition }, signal) as ReturnType<
          NonNullable<RunEvalOptions["adapters"]["agent"]>
        >,
      tool: ({ example, repetition, input, signal }) =>
        callTarget({ example, repetition, input }, signal) as ReturnType<
          NonNullable<RunEvalOptions["adapters"]["tool"]>
        >,
    },
    runId: run.runId,
    baseDir: run.baseDir,
    signal,
    ...(run.recordTimeoutMs === undefined ? {} : { recordTimeoutMs: run.recordTimeoutMs }),
    readTextFile: (path) =>
      callAgentHostService(EVAL_READ_FILE_SERVICE, { path }) as Promise<string>,
    ...(run.reportsProgress
      ? {
        onProgress: (event) => {
          if (event.type !== "record-finished") return;
          const { index, total, repetition } = event;
          const finished: WorkerEvalCaseFinished = { index, total, repetition };
          // One at a time and in order. A failed notice does not change the eval.
          notices = notices.then(async () => {
            await callAgentHostService(EVAL_CASE_FINISHED_SERVICE, finished);
          }).catch(() => {});
        },
      }
      : {}),
  };
  await callAgentHostService(EVAL_STARTED_SERVICE, null);
  const report = await runHostedEval(definition, options, createRecordLimit());
  await notices;
  for (const record of report.records) await callAgentHostService(EVAL_RECORD_SERVICE, record);
  return { outcome: "report", report: { ...report, records: [] } };
}

/** Handle one eval work request inside the project worker. */
export const runWorkerEvalWork: ProjectWorkHandler = async ({ module, input, signal }) => {
  const work = getWorkerEvalWorkInputSchema().safeParse(input);
  if (!work.success) throw INVALID_ARGUMENT.create({ detail: "Invalid eval work request" });
  return work.data.op === "run"
    ? await runExportedEval(module, work.data, signal)
    : describeModule(module);
};
