/**
 * Runs one captured task definition, with its schemas recorded before its code
 * starts and the start and end of that code reported.
 *
 * @module task/run-definition
 */

import {
  getAbortSignalReason,
  isAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  captureRunSchemaValidation,
  type RunSchemaPairSnapshot,
} from "#veryfront/schemas/schema-identity.ts";
import type { RunTaskOptions, TaskRunResult } from "./runner.ts";

// Captured before project code runs, which shares these globals.
const reflectApply = Reflect.apply;

export type CapturedRunSchemas = Extract<RunSchemaPairSnapshot, { state: "captured" }>;

export interface TaskExecutionLifecycle {
  started(): Promise<void>;
  finished(success: boolean): Promise<void>;
}

/** Records the schemas of a run and returns them. */
export type RunSchemaCapture = (
  definition: { readonly inputSchema?: unknown; readonly outputSchema?: unknown },
  signal?: AbortSignal,
) => Promise<CapturedRunSchemas>;

/** `options.task.definition` is the captured definition of `captureTaskDefinition`. */
export async function runTaskDefinition(
  options: RunTaskOptions & { signal: AbortSignal },
  { runTask, captureSchemas, lifecycle }: {
    runTask(options: RunTaskOptions, preparedSchemas?: CapturedRunSchemas): Promise<TaskRunResult>;
    captureSchemas?: RunSchemaCapture;
    lifecycle?: TaskExecutionLifecycle;
  },
): Promise<TaskRunResult> {
  const { task, signal } = options;
  let { definition } = task;
  let schemas: CapturedRunSchemas | undefined;
  if (captureSchemas) {
    const pinInput = captureRunSchemaValidation(definition.inputSchema);
    const pinOutput = captureRunSchemaValidation(definition.outputSchema);
    schemas = await captureSchemas(definition, signal);
    definition = {
      ...definition,
      inputSchema: pinInput(schemas.input),
      outputSchema: pinOutput(schemas.output),
    };
  }
  let started = false;
  if (lifecycle) {
    const captured = definition;
    const run = definition.run;
    definition = {
      ...definition,
      run: async (...args: Parameters<typeof run>) => {
        await lifecycle.started();
        if (isAbortSignalAborted(signal)) {
          throw getAbortSignalReason(signal) ??
            new DOMException("This operation was aborted", "AbortError");
        }
        started = true;
        return await reflectApply(run, captured, args);
      },
    };
  }
  let success = false;
  try {
    const result = await runTask({ ...options, task: { ...task, definition } }, schemas);
    success = result.success;
    return result;
  } finally {
    // Output validation is part of execution. A rejected output must not emit a completed step.
    // An abort is not settlement evidence and terminal runs reject new observations.
    if (started && !isAbortSignalAborted(signal)) await lifecycle?.finished(success);
  }
}
