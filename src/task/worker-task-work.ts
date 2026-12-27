/**
 * Task handler of a project worker: describes the tasks a project module
 * exports, and runs one of them.
 *
 * @module task/worker-task-work
 */

import { callAgentHostService } from "#veryfront/agent/hosted/worker-agent-host-service.ts";
import { enableWorkerProjectApis } from "#veryfront/agent/hosted/worker-project-apis.ts";
import { enableHostModelProvider } from "#veryfront/agent/runtime/host-model-resolver.ts";
import { getErrorMessage, INVALID_ARGUMENT, NOT_SUPPORTED } from "#veryfront/errors";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import { snapshotRunSchemaPair } from "#veryfront/schemas/schema-identity.ts";
import type { ProjectWorkHandler } from "#veryfront/security/sandbox/project-work-handler.ts";
import { captureTaskDefinition, isTaskDefinitionCandidate } from "./definition-snapshot.ts";
import { type RunSchemaCapture, runTaskDefinition } from "./run-definition.ts";
import { runTask, type TaskRunResult } from "./runner.ts";
import {
  getWorkerTaskWorkInputSchema,
  TASK_CHILD_SERVICE,
  TASK_SCHEMAS_SERVICE,
  TASK_STARTED_SERVICE,
  type WorkerTaskModuleDescription,
  type WorkerTaskWorkInput,
} from "./worker-task-protocol.ts";

type ModuleExports = Readonly<Record<string, unknown>>;
type TaskRun = Extract<WorkerTaskWorkInput, { op: "run" }>;

// Project modules define schemas while they are evaluated. The worker loads this
// handler first, so the validator is there for them.
ensureBuiltinSchemaValidator();
enableWorkerProjectApis();
enableHostModelProvider(() =>
  Promise.reject(
    NOT_SUPPORTED.create({
      detail: "A task in a project worker cannot call an agent directly. Use ctx.runChild",
    }),
  )
);

// Captured before project code runs, which shares these globals.
const { entries: objectEntries, hasOwn } = Object;

function describeModule(module: ModuleExports): WorkerTaskModuleDescription {
  const tasks: WorkerTaskModuleDescription["tasks"] = [];
  for (const [exportName, value] of objectEntries(module)) {
    if (!isTaskDefinitionCandidate(value)) continue;
    try {
      const { name } = captureTaskDefinition(value);
      tasks.push({ exportName, ...(name === undefined ? {} : { name }) });
    } catch (error) {
      tasks.push({ exportName, problem: getErrorMessage(error) });
    }
  }
  return { tasks };
}

/** The server hashes the documents itself and records them with the run. */
const recordSchemas: RunSchemaCapture = async (definition) => {
  const pair = await snapshotRunSchemaPair(definition);
  if (pair.state !== "captured") throw new Error("Run schema snapshot is unavailable");
  await callAgentHostService(TASK_SCHEMAS_SERVICE, {
    input: pair.input?.schema ?? null,
    output: pair.output?.schema ?? null,
  });
  return pair;
};

async function runExportedTask(
  module: ModuleExports,
  { exportName, task, recordsSchemas, op: _op, ...run }: TaskRun,
  signal: AbortSignal,
): Promise<TaskRunResult> {
  const definition = captureTaskDefinition(
    hasOwn(module, exportName) ? module[exportName] : undefined,
  );
  return await runTaskDefinition({
    ...run,
    signal,
    task: { ...task, definition },
    runChild: (request) => callAgentHostService(TASK_CHILD_SERVICE, request),
  }, {
    runTask: (options, schemas) => runTask(options, undefined, undefined, schemas),
    ...(recordsSchemas ? { captureSchemas: recordSchemas } : {}),
    lifecycle: {
      started: async () => void await callAgentHostService(TASK_STARTED_SERVICE, null),
      // The server records the end, also when this process is lost.
      finished: () => Promise.resolve(),
    },
  });
}

/** Handle one task work request inside the project worker. */
export const runWorkerTaskWork: ProjectWorkHandler = async ({ module, input, signal }) => {
  const work = getWorkerTaskWorkInputSchema().safeParse(input);
  if (!work.success) throw INVALID_ARGUMENT.create({ detail: "Invalid task work request" });
  return work.data.op === "run"
    ? await runExportedTask(module, work.data, signal)
    : describeModule(module);
};
