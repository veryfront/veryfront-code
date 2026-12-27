/**
 * Executes the task or tool of one project run, within the run's deadline.
 *
 * @module server/handlers/request/project-run/task-execution
 */

import { assertProjectModulesRunHere } from "#veryfront/discovery/host-evaluation.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { NOT_SUPPORTED, TIMEOUT_ERROR } from "#veryfront/errors";
import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  primordialPromiseCatch,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { captureRunSchemaValidation } from "#veryfront/schemas/schema-identity.ts";
import { isCallableContractSchema } from "#veryfront/schemas/schema-input.ts";
import { captureTaskDefinition } from "#veryfront/task/definition-snapshot.ts";
import { findProjectRuntimeTask } from "#veryfront/task/project-runtime.ts";
import type { RunTaskOptions, TaskRunResult } from "#veryfront/task/runner.ts";
import type { TaskDefinition } from "#veryfront/task/types.ts";
import { describeToolApproval } from "#veryfront/tool/approval.ts";
import { provideParsedToolInput, readSelfParsingExecute } from "#veryfront/tool/factory.ts";
import type { HandlerContext } from "../../types.ts";
import type { createTaskChildRunner } from "../task-child.ts";
import type { TaskDeadlineClock } from "../task-deadline-clock.ts";
import {
  type ProjectRunExecuteRequest,
  type ProjectRunExecuteResponse,
  stripTargetPrefix,
  TOOL_APPROVAL_REQUIRED_CODE,
} from "./contract.ts";
import { getProjectRunObservationAbortReason } from "./observation-request.ts";
import type { CapturedRunSchemas, HostSchemaCapture } from "./schema-capture.ts";

// Captured before project code runs, which shares these globals.
const IntrinsicReflectApply = Reflect.apply;
const ReflectApply = Reflect.apply;
const TaskAbortController = AbortController;
const TaskAbort = AbortController.prototype.abort;
const TaskDateParse = Date.parse;

/** setTimeout fires at once for a longer delay, so a far deadline is re-armed in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** What task execution needs from the run handler. */
export interface TaskExecutionDeps {
  runTask(options: RunTaskOptions, preparedSchemas?: CapturedRunSchemas): Promise<TaskRunResult>;
  ensureProjectDiscovery(ctx: HandlerContext): Promise<DiscoveryResult>;
}

export interface TaskDeadlineControl {
  signal: AbortSignal;
  throwIfExpired(): void;
}

export async function executeTaskRun(
  request: ProjectRunExecuteRequest,
  execute: (control?: TaskDeadlineControl) => Promise<ProjectRunExecuteResponse>,
  clock: TaskDeadlineClock,
  acknowledgeStop?: (recheckCancellation?: boolean) => Promise<void>,
): Promise<ProjectRunExecuteResponse> {
  let execution: Promise<ProjectRunExecuteResponse> | undefined;
  const acknowledgeSettlement = async () =>
    execution !== undefined
      ? primordialPromiseThen(
        execution,
        (result) => acknowledgeStop?.(!result.success),
        () => acknowledgeStop?.(true),
      )
      : acknowledgeStop?.(true);
  if (!request.deadlineAt) {
    execution = execute();
    try {
      return await execution;
    } finally {
      await acknowledgeSettlement();
    }
  }
  const deadline = TaskDateParse(request.deadlineAt);
  const controller = new TaskAbortController();
  let expired = false;
  const signal = controller.signal;
  const error = TIMEOUT_ERROR.create({
    detail: request.kind === "tool"
      ? "Tool exceeded its execution deadline. Tool code that ignores cancellation may keep running."
      : "Task exceeded its execution deadline; non-cooperative task code may continue inside the runtime process",
  });
  let timer: ReturnType<TaskDeadlineClock["setTimer"]> | undefined;
  // The abort reason and the thrown value are the same error: once the signal
  // is aborted, the catch below knows the deadline, not the task, failed.
  const expire = () => {
    expired = true;
    ReflectApply(TaskAbort, controller, [error]);
    return error;
  };
  const control: TaskDeadlineControl = {
    signal,
    throwIfExpired() {
      if (clock.now() >= deadline) throw expire();
    },
  };
  try {
    control.throwIfExpired();
    const expiration = new Promise<never>((_resolve, reject) => {
      const arm = () => {
        const remaining = deadline - clock.now();
        if (remaining <= 0) {
          reject(expire());
        } else {
          timer = clock.setTimer(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
        }
      };
      arm();
    });
    execution = execute(control);
    const result = await Promise.race([expiration, execution]);
    control.throwIfExpired();
    return result;
  } catch (error_) {
    if (!expired && clock.now() >= deadline) expire();
    if (!expired) throw error_;
    return { success: false, error: error.message, error_code: "RUN_TIMEOUT" };
  } finally {
    clock.clearTimer(timer);
    // Fix the outcome before status I/O. A timeout does not prove execution stopped.
    if (expired && execution !== undefined) {
      void primordialPromiseCatch(acknowledgeSettlement(), () => {});
    } else {
      await acknowledgeSettlement();
    }
  }
}

export type TaskExecutionLifecycle = {
  started(): Promise<void>;
  finished(success: boolean): Promise<void>;
};

type DiscoveredRun = {
  task: RunTaskOptions["task"];
  input: unknown;
  config: Record<string, unknown>;
  runChild?: RunTaskOptions["runChild"];
};

/**
 * Whether the runner's check of `inputSchema` runs the very validator `execute` parses with, so
 * handing its result over replaces that parse rather than skipping it.
 *
 * The runner calls `safeParse` on a contract schema, which is the parser the execute captured from
 * the same object. It checks any other declaration — a raw JSON Schema, a `dynamicTool`'s
 * `inputSchemaJson` — with a compiled JSON Schema validator instead, which admits input the
 * execute's own parser rejects: `{}` accepts null and primitives that a `dynamicTool` refuses as
 * "input must be a non-null object". Such a tool keeps its own parsing step, so a direct run calls
 * project code with exactly the arguments a normal tool call would.
 */
function runnerValidatesAsExecuteWould(execute: unknown, inputSchema: unknown): boolean {
  const selfParsing = readSelfParsingExecute(execute);
  if (selfParsing?.parse === undefined) return false;
  return inputSchema === selfParsing.inputSchema && isCallableContractSchema(inputSchema);
}

/** Adapt a source tool to the task runner without granting task configuration or child runs. */
function resolveToolRun(
  request: ProjectRunExecuteRequest,
  discovery: DiscoveryResult,
  signal: AbortSignal,
): DiscoveredRun | ProjectRunExecuteResponse {
  const toolId = stripTargetPrefix(request.target, "tool:");
  const tool = discovery.tools.get(toolId);
  // An agent-owned tool is invisible outside its owner's context, so a direct run answers for it
  // exactly as it does for a tool that does not exist: a caller cannot probe for another agent's
  // owned tools.
  if (!tool || tool.ownerAgentId !== undefined) {
    return { success: false, error: `Tool not found: ${toolId}`, logs: null, duration_ms: 0 };
  }
  if (tool.approval) {
    // A direct run has no approval channel. Report the published approvers or
    // per-call marker without invoking project code to decide the policy.
    return {
      success: false,
      error: `Tool "${toolId}" requires approval and cannot be run directly`,
      error_code: TOOL_APPROVAL_REQUIRED_CODE,
      error_detail: { approval: describeToolApproval(tool.approval) },
      logs: null,
      duration_ms: 0,
    };
  }
  // Omitted arguments still go through input validation, even on a run with config. An explicit
  // null is a supplied argument, not an omission: the request contract carries any JSON value, and
  // a tool whose schema admits null is called with it rather than with a substituted object.
  const input = request.input === undefined ? {} : request.input;
  // A dynamic tool may declare only a JSON Schema, which its own parser does not check. Validate
  // against it so such a tool still refuses mismatched input before it runs.
  const inputSchema = tool.inputSchema ?? tool.inputSchemaJson;
  // A tool() or dynamicTool() parses its own input inside execute. Validating with the same schema
  // first and handing that result over keeps a stateful transform or default to a single run, as an
  // agent call does; without the handover the schema would compose twice.
  const handsParse = runnerValidatesAsExecuteWould(tool.execute, inputSchema);
  // A dynamic tool declares its result contract in outputSchemaJson only. Carrying it here keeps
  // the run's output schema identity and violation reporting on such a tool.
  const outputSchema = tool.outputSchema ?? tool.outputSchemaJson;
  const definition: TaskDefinition = {
    name: tool.id,
    description: tool.description,
    ...(inputSchema === undefined ? {} : { inputSchema }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    // Pass the original arguments as agents do, so a tool that parses them itself sees the call as
    // made; the runner's parse of this exact input is handed over so it is not repeated.
    run: async (ctx) => {
      if (handsParse) provideParsedToolInput(tool, input, ctx.input);
      return await tool.execute(input, {
        runId: request.runId,
        projectId: request.projectId,
        abortSignal: signal,
      });
    },
  };
  return { task: { id: tool.id, name: tool.id, definition }, input, config: {} };
}

function resolveTaskRun(
  request: ProjectRunExecuteRequest,
  discovery: DiscoveryResult,
  runChild: RunTaskOptions["runChild"],
): DiscoveredRun | ProjectRunExecuteResponse {
  const taskId = stripTargetPrefix(request.target, "task:");
  if (taskId === "knowledge-ingest") {
    throw NOT_SUPPORTED.create({
      detail: "Knowledge ingest must be executed through the knowledge ingest executor",
    });
  }
  const task = findProjectRuntimeTask(discovery, taskId);
  if (!task) {
    return { success: false, error: `Task not found: ${taskId}`, logs: null, duration_ms: 0 };
  }
  return { task, input: request.input, config: request.config ?? {}, runChild };
}

function observeTaskDefinition(
  executionDefinition: TaskDefinition,
  taskSignal: AbortSignal,
  lifecycle?: TaskExecutionLifecycle,
): TaskDefinition {
  const run = executionDefinition.run;
  return lifecycle
    ? {
      ...executionDefinition,
      run: async (...args: Parameters<typeof run>) => {
        await lifecycle.started();
        // Persistence awaited before entry; cancellation during it must not enter project code.
        if (isAbortSignalAborted(taskSignal)) throw getProjectRunObservationAbortReason(taskSignal);
        let success = false;
        try {
          const value = await IntrinsicReflectApply(run, executionDefinition, args);
          success = true;
          return value;
        } finally {
          // An abort is not settlement evidence and terminal runs reject new observations.
          if (!isAbortSignalAborted(taskSignal)) await lifecycle.finished(success);
        }
      },
    }
    : executionDefinition;
}

export async function executeDiscoveredTaskRun(options: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  signal: AbortSignal;
  deps: TaskExecutionDeps;
  control?: TaskDeadlineControl;
  runChild: ReturnType<typeof createTaskChildRunner>;
  onCompleted?: () => void;
  onExecutionOwned?: () => void;
  captureSchemas?: HostSchemaCapture;
  lifecycle?: TaskExecutionLifecycle;
}): Promise<ProjectRunExecuteResponse> {
  const {
    request,
    ctx,
    signal,
    deps,
    control,
    onCompleted,
    onExecutionOwned,
    captureSchemas,
    lifecycle,
  } = options;
  if (request.kind !== "tool") assertProjectModulesRunHere("Tasks");
  const discovery = await deps.ensureProjectDiscovery(ctx);
  const resolved = request.kind === "tool"
    ? resolveToolRun(request, discovery, signal)
    : resolveTaskRun(request, discovery, options.runChild);
  if ("success" in resolved) return resolved;
  control?.throwIfExpired();
  const { task, input, config, runChild } = resolved;
  const definition = captureTaskDefinition(task.definition);
  const pinInput = captureSchemas ? captureRunSchemaValidation(definition.inputSchema) : undefined;
  const pinOutput = captureSchemas
    ? captureRunSchemaValidation(definition.outputSchema)
    : undefined;
  const schemas = captureSchemas ? await captureSchemas(definition, signal) : undefined;
  const executionDefinition = schemas
    ? {
      ...definition,
      inputSchema: pinInput!(schemas.input),
      outputSchema: pinOutput!(schemas.output),
    }
    : definition;
  const observedDefinition = observeTaskDefinition(executionDefinition, signal, lifecycle);
  const result = await deps.runTask({
    task: { id: task.id, name: task.name, definition: observedDefinition },
    targetKind: request.kind === "tool" ? "tool" : "task",
    onExecutionStarted: onExecutionOwned,
    ...(runChild === undefined ? {} : { runChild }),
    ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
    config,
    input,
    runId: request.runId,
    projectId: request.projectId,
    environmentId: request.runtimeTargetEnvironmentId === undefined
      ? ctx.environmentId
      : request.runtimeTargetEnvironmentId ?? undefined,
    // The control plane aborts its request when the run is cancelled; the
    // task sees that, or its deadline, as ctx.signal and can stop cooperatively.
    signal,
    debug: ctx.debug,
  }, schemas);

  if (result.success && !signal.aborted) onCompleted?.();

  return taskRunResponse(result);
}

function taskRunResponse(result: TaskRunResult): ProjectRunExecuteResponse {
  return {
    success: result.success,
    result: result.result,
    error: result.error,
    ...(result.errorCode === undefined ? {} : { error_code: result.errorCode }),
    ...(result.errorDetail === undefined ? {} : { error_detail: result.errorDetail }),
    duration_ms: result.durationMs,
    logs: null,
    ...(result.retryable ? { retryable: true as const } : {}),
    // Omitted rather than null, so a schema-less task response is byte-identical to before.
    ...(result.inputSchemaSha256 ? { input_schema_sha256: result.inputSchemaSha256 } : {}),
    ...(result.outputSchemaSha256 ? { output_schema_sha256: result.outputSchemaSha256 } : {}),
    ...(result.schemaViolation ? { schema_violation: result.schemaViolation } : {}),
  };
}
