/**
 * Task Runner
 *
 * Executes a discovered task by calling its run() function
 * with the appropriate context.
 */

import { runProjectCode } from "#veryfront/routing/api/project-console.ts";
import type { RunSchemaPairSnapshot } from "#veryfront/schemas/schema-identity.ts";
import { getErrorMessage } from "#veryfront/errors";
import { type HostRuntime, liveHostRuntime } from "#veryfront/platform/compat/process.ts";
import { buildTaskContextEnv } from "#veryfront/runs/runtime-env.ts";
import {
  formatSchemaValidationErrors,
  INPUT_VALIDATION_FAILED_CODE,
  OUTPUT_VALIDATION_FAILED_CODE,
} from "#veryfront/schemas/validation-errors.ts";
import { logger as baseLogger } from "#veryfront/utils";
import { isRetryableError } from "./errors.ts";
import {
  checkDeclaredSchema,
  schemaIdentitySha256,
  type SchemaValidationError,
  type SchemaViolation,
} from "./io-contract.ts";
import type { TaskContext } from "./types.ts";
import type { TaskDefinition } from "./types.ts";

const logger = baseLogger.component("task-runner");
const INJECTED_TASK_ENV_JSON = "VERYFRONT_TASK_ENV_JSON";

/** A task wrote outside `ctx.dataDir` on a runtime whose project filesystem is read-only. */
export const TASK_FILESYSTEM_READ_ONLY_CODE = "TASK_FILESYSTEM_READ_ONLY";
/** A task threw an error that no more specific code describes. */
export const TASK_EXECUTION_FAILED_CODE = "TASK_EXECUTION_FAILED";

const READ_ONLY_FS_HINT =
  "The project filesystem is read-only in hosted runtimes; write scratch files under ctx.dataDir instead.";

const TASK_DATA_DIR_PLACEHOLDER = "<task data dir>";
// Task code shares this process and may replace built-ins before it fails.
const reflectApply = Reflect.apply;
const ownPropertyDescriptor = Object.getOwnPropertyDescriptor;
// `test` and `replaceAll` dispatch through `exec` and `Symbol.replace`; these do not.
const regExpExec = RegExp.prototype.exec;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const stringLastIndexOf = String.prototype.lastIndexOf;
const TASK_DATA_DIR_PREFIX = "veryfront-task-";
const READ_ONLY_FS_PATTERN = /\(os error 30\)|\bEROFS\b|read-only file system/i;

/** An own data property of a thrown value; an accessor or a hostile object yields nothing. */
function ownErrorField(error: unknown, key: "code" | "message"): unknown {
  try {
    if (error === null || typeof error !== "object") return undefined;
    const descriptor = reflectApply(ownPropertyDescriptor, Object, [error, key]) as
      | PropertyDescriptor
      | undefined;
    return descriptor?.value;
  } catch {
    return undefined;
  }
}

function isTaskDataDirPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  const slash = reflectApply(stringLastIndexOf, path, ["/"]) as number;
  const backslash = reflectApply(stringLastIndexOf, path, ["\\"]) as number;
  const name = reflectApply(stringSlice, path, [
    (slash > backslash ? slash : backslash) + 1,
  ]) as string;
  return reflectApply(stringIndexOf, name, [TASK_DATA_DIR_PREFIX]) === 0 &&
    name.length > TASK_DATA_DIR_PREFIX.length;
}

function isReadOnlyFilesystemError(error: unknown): boolean {
  if (ownErrorField(error, "code") === "EROFS") return true;
  const message = ownErrorField(error, "message");
  return typeof message === "string" &&
    reflectApply(regExpExec, READ_ONLY_FS_PATTERN, [message]) !== null;
}

function replaceAllLiteral(text: string, search: string, replacement: string): string {
  let result = "";
  let from = 0;
  for (;;) {
    const at = reflectApply(stringIndexOf, text, [search, from]) as number;
    if (at === -1) break;
    result += (reflectApply(stringSlice, text, [from, at]) as string) + replacement;
    from = at + search.length;
  }
  return result + (reflectApply(stringSlice, text, [from]) as string);
}

/** The failure text for a result or a log line, without the run's scratch directory path. */
function describeTaskFailure(error: unknown, dataDir: string | undefined): string {
  const message = getErrorMessage(error);
  if (dataDir === undefined || dataDir === "") return message;
  // The temp root can be reached through a symlinked prefix, as on macOS. Two direct calls
  // rather than a loop, since array iteration dispatches through a replaceable hook.
  const unprefixed = replaceAllLiteral(message, `/private${dataDir}`, TASK_DATA_DIR_PLACEHOLDER);
  return replaceAllLiteral(unprefixed, dataDir, TASK_DATA_DIR_PLACEHOLDER);
}

/** Creates and removes the per-run `ctx.dataDir`. */
export interface TaskScratchFs {
  makeTempDir(options: { prefix: string }): Promise<string>;
  remove(path: string, options: { recursive: boolean }): Promise<void>;
}

/**
 * Native scratch operations for Node and Bun, taken from `node:fs/promises` and `node:os`.
 * The compat filesystem imports those lazily, after task modules have loaded and could have
 * replaced them, so the runner captures them itself when it loads.
 */
export async function captureNodeScratchFs(): Promise<TaskScratchFs> {
  const fsPromises = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const mkdtemp = fsPromises.mkdtemp;
  const rm = fsPromises.rm;
  const tempRoot = os.tmpdir();
  const separator = path.sep;
  const tempRootPrefix = tempRoot.endsWith(separator) ? tempRoot : `${tempRoot}${separator}`;
  return {
    makeTempDir: ({ prefix }) =>
      reflectApply(mkdtemp, fsPromises, [`${tempRootPrefix}${prefix}`]) as Promise<string>,
    remove: (target, { recursive }) =>
      reflectApply(rm, fsPromises, [target, { recursive, force: false }]),
  };
}

// Task modules load after this module and may replace `Deno.makeTempDir`, `Deno.remove` or the
// `node:fs` functions, which the compat wrappers look up per call. Capture the native ones now.
const nativeDeno = (globalThis as { Deno?: typeof Deno }).Deno;
const nativeMakeTempDir = nativeDeno?.makeTempDir;
const nativeRemove = nativeDeno?.remove;

function liveScratchFsForRuntime(): TaskScratchFs {
  if (nativeMakeTempDir && nativeRemove) {
    return {
      makeTempDir: (options) => reflectApply(nativeMakeTempDir, nativeDeno, [options]),
      remove: (target, options) => reflectApply(nativeRemove, nativeDeno, [target, options]),
    };
  }
  const captured = captureNodeScratchFs();
  // A failed capture surfaces when a run creates its directory, which leaves ctx.dataDir unset.
  captured.catch(() => undefined);
  return {
    makeTempDir: async (options) => (await captured).makeTempDir(options),
    remove: async (target, options) => (await captured).remove(target, options),
  };
}

const liveScratchFs = liveScratchFsForRuntime();

/**
 * A process without temp-write access still runs tasks that need no scratch space, so a
 * creation failure leaves `ctx.dataDir` unset. Only the error code is logged: native mkdtemp
 * messages name the host temp root.
 */
async function createTaskDataDir(scratchFs: TaskScratchFs): Promise<string | undefined> {
  let created: unknown;
  try {
    created = await scratchFs.makeTempDir({ prefix: TASK_DATA_DIR_PREFIX });
  } catch (error) {
    logger.warn("Task data directory could not be created; ctx.dataDir is unset", {
      code: ownErrorField(error, "code"),
    });
    return undefined;
  }
  // Task modules load before this runs and can replace the platform's mkdtemp. The directory is
  // removed recursively afterwards, so accept only a path whose last segment carries our prefix.
  if (!isTaskDataDirPath(created)) {
    logger.warn("Task data directory creation returned an unexpected path; ctx.dataDir is unset");
    return undefined;
  }
  return created;
}

/** @beta */
export interface RunnableTask {
  /** Stable task id used by CLI, triggers, and cloud runs. */
  id: string;

  /** Human-readable task name. */
  name: string;

  /** The task definition to execute. */
  definition: TaskDefinition;
}

/**
 * Options for running a task
 *
 * @beta
 */
export interface RunTaskOptions {
  /** @internal Identifies the project target in diagnostics when a tool uses the task runner. */
  targetKind?: "task" | "tool";

  /** Trusted platform capability; local Task contexts omit it. */
  runChild?: TaskContext["runChild"];

  /** The discovered task to run */
  task: RunnableTask;

  /** Additional config to pass to the task */
  config?: Record<string, unknown>;

  /** Business input for `ctx.input`. When omitted or `null`, `ctx.input` falls back to `config`. */
  input?: unknown;

  /** Public run ID (for cloud context) */
  runId?: string;

  /** Project ID (for cloud context) */
  projectId?: string;

  /** Environment ID for the runtime target executing this task */
  environmentId?: string;

  /** Cooperative cancellation propagated to the task context */
  signal?: AbortSignal;

  /** @internal Called immediately before the admitted task code starts. */
  onExecutionStarted?: () => void;

  /** 1-based attempt number exposed as `ctx.attempt`. Defaults to 1. */
  attempt?: number;

  /** If set, only these env var names are passed to the task. */
  envAllowlist?: string[];

  /** Enable debug logging */
  debug?: boolean;
}

/**
 * Result of running a task
 *
 * @beta
 */
export interface TaskRunResult {
  /** Whether the task completed successfully */
  success: boolean;

  /** Return value from the task's run() */
  result?: unknown;

  /** Error if the task failed */
  error?: string;

  /** Execution duration in milliseconds */
  durationMs: number;

  /** Set when the task threw a `RetryableError`: the platform may run it again. */
  retryable?: true;

  /** Machine-readable failure code, such as `INPUT_VALIDATION_FAILED`. */
  errorCode?:
    | typeof INPUT_VALIDATION_FAILED_CODE
    | typeof OUTPUT_VALIDATION_FAILED_CODE
    | typeof TASK_FILESYSTEM_READ_ONLY_CODE
    | typeof TASK_EXECUTION_FAILED_CODE;

  /** Validation errors and reason for a declared schema failure. */
  errorDetail?: { errors: SchemaValidationError[]; reason?: "invalid" | "schema_uncompilable" };

  /** Identity of the declared input schema, or `null` when none is declared. */
  inputSchemaSha256?: string | null;

  /** Identity of the declared output schema, or `null` when none is declared. */
  outputSchemaSha256?: string | null;

  /**
   * Legacy response field. Enforced schema failures use `errorDetail` and return `null` here.
   */
  schemaViolation?: SchemaViolation | null;
}

function elapsedMilliseconds(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}

function assertInjectedTaskEnvIsValid(allEnv: Record<string, string>): void {
  const serialized = allEnv[INJECTED_TASK_ENV_JSON];
  if (!serialized) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch (cause) {
    throw new TypeError(`${INJECTED_TASK_ENV_JSON} must contain a JSON object`, { cause });
  }
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
    Object.getPrototypeOf(parsed) !== Object.prototype
  ) {
    throw new TypeError(`${INJECTED_TASK_ENV_JSON} must contain a JSON object`);
  }
}

type TaskInputResolution =
  | { kind: "rejected"; errors: SchemaValidationError[]; reason: "invalid" | "schema_uncompilable" }
  | { kind: "resolved"; value: unknown };

/**
 * Resolve the value passed to `run()` as `ctx.input`. Input that violates
 * the declared inputSchema is rejected, including the legacy config fallback.
 *
 * `nullIsInput` is set for a tool run: a tool is called with arguments, so an
 * explicit null is one the caller supplied and never stands for their absence.
 */
async function resolveTaskInput(
  inputSchema: unknown,
  input: unknown,
  config: unknown,
  nullIsInput: boolean,
): Promise<TaskInputResolution> {
  const hasInput = input !== undefined && (nullIsInput || input !== null);
  const value = hasInput ? input : config;
  if (inputSchema === undefined) return { kind: "resolved", value };
  const check = await checkDeclaredSchema(inputSchema, value);
  if (check.outcome === "valid") {
    return { kind: "resolved", value: hasInput ? check.value : value };
  }
  return {
    kind: "rejected",
    errors: check.outcome === "invalid" ? check.errors : [],
    reason: check.outcome,
  };
}

/**
 * Run a task with the given options
 *
 * @param options Task definition and execution context.
 * @param host Host environment boundary. Omit it to use the current process.
 *
 * @beta
 */
export async function runTask(
  options: RunTaskOptions,
  host: HostRuntime = liveHostRuntime(),
  scratchFs: TaskScratchFs = liveScratchFs,
  preparedSchemas?: Extract<RunSchemaPairSnapshot, { state: "captured" }>,
): Promise<TaskRunResult> {
  const {
    task,
    targetKind = "task",
    runChild,
    config = {},
    input,
    runId,
    projectId,
    environmentId,
    signal,
    onExecutionStarted,
    attempt = 1,
    envAllowlist,
    debug = false,
  } = options;
  const label = targetKind === "tool" ? "Tool" : "Task";
  const start = performance.now();
  const schemaViolation: SchemaViolation | null = null;
  let inputSchemaSha256: string | null = null;
  let outputSchemaSha256: string | null = null;
  let dataDir: string | undefined;

  try {
    const definition = task.definition;
    const { inputSchema, outputSchema, run } = definition;
    signal?.throwIfAborted();

    if (debug) {
      logger.info(`Running ${targetKind} "${task.id}" (${task.name})`);
    }

    inputSchemaSha256 = preparedSchemas
      ? preparedSchemas.input?.sha256 ?? null
      : await schemaIdentitySha256(inputSchema);
    outputSchemaSha256 = preparedSchemas
      ? preparedSchemas.output?.sha256 ?? null
      : await schemaIdentitySha256(outputSchema);
    const identities = { inputSchemaSha256, outputSchemaSha256 };

    const inputCheck = await resolveTaskInput(inputSchema, input, config, targetKind === "tool");
    if (inputCheck.kind === "rejected") {
      logger.warn(`${label} "${task.id}" input failed its inputSchema`, {
        ...(targetKind === "tool" ? { toolId: task.id } : { taskId: task.id }),
        errorCount: inputCheck.errors.length,
      });
      return {
        success: false,
        error: `${label} "${task.id}" input failed inputSchema validation: ${
          inputCheck.reason === "schema_uncompilable"
            ? "schema could not be compiled"
            : formatSchemaValidationErrors(inputCheck.errors)
        }`,
        errorCode: INPUT_VALIDATION_FAILED_CODE,
        errorDetail: { errors: inputCheck.errors, reason: inputCheck.reason },
        durationMs: elapsedMilliseconds(start),
        ...identities,
        schemaViolation: null,
      };
    }
    const taskInput = inputCheck.value;

    const allEnv = host.env.toObject();
    assertInjectedTaskEnvIsValid(allEnv);
    const env = buildTaskContextEnv(allEnv, envAllowlist);
    dataDir = await createTaskDataDir(scratchFs);
    const ctx: TaskContext = {
      ...(runChild === undefined ? {} : { runChild }),
      env,
      config,
      input: taskInput,
      ...(runId === undefined ? {} : { runId }),
      projectId,
      environmentId,
      ...(signal === undefined ? {} : { signal }),
      attempt,
      ...(dataDir === undefined ? {} : { dataDir }),
    };

    // Schema identity and input validation await; a cancel in that window must not start the task.
    signal?.throwIfAborted();
    onExecutionStarted?.();
    let result = await runProjectCode(() => reflectApply(run, definition, [ctx]), {
      ...(runId === undefined ? {} : { run_id: runId }),
      tool_name: targetKind === "tool" ? task.id : undefined,
    });
    if (outputSchema !== undefined) {
      let check: Awaited<ReturnType<typeof checkDeclaredSchema>>;
      try {
        check = await checkDeclaredSchema(outputSchema, result);
      } catch {
        // A validator failure must not turn an unchecked output into a successful result.
        check = { outcome: "schema_uncompilable" };
      }
      if (check.outcome === "valid") {
        result = check.value;
      } else {
        const errors = check.outcome === "invalid" ? check.errors : [];
        const detail = check.outcome === "schema_uncompilable"
          ? "schema could not be compiled"
          : formatSchemaValidationErrors(errors);
        logger.warn(`${label} "${task.id}" output failed its outputSchema`, {
          ...(targetKind === "tool" ? { toolId: task.id } : { taskId: task.id }),
          errorCount: errors.length,
        });
        return {
          success: false,
          error: `${label} "${task.id}" output failed outputSchema validation: ${detail}`,
          errorCode: OUTPUT_VALIDATION_FAILED_CODE,
          errorDetail: {
            reason: check.outcome,
            errors: check.outcome === "invalid" ? check.errors : [],
          },
          durationMs: elapsedMilliseconds(start),
          ...identities,
          schemaViolation: null,
        };
      }
    }
    const durationMs = elapsedMilliseconds(start);

    if (debug) {
      logger.info(`${label} "${task.id}" completed in ${durationMs}ms`);
    }

    return { success: true, result, durationMs, ...identities, schemaViolation };
  } catch (error) {
    const durationMs = elapsedMilliseconds(start);
    const readOnly = isReadOnlyFilesystemError(error);
    const failure = describeTaskFailure(error, dataDir);
    const errorMsg = readOnly ? `${failure}. ${READ_ONLY_FS_HINT}` : failure;

    logger.error(`${label} "${task.id}" failed: ${errorMsg}`);

    return {
      success: false,
      error: errorMsg,
      errorCode: readOnly ? TASK_FILESYSTEM_READ_ONLY_CODE : TASK_EXECUTION_FAILED_CODE,
      durationMs,
      ...(isRetryableError(error) ? { retryable: true as const } : {}),
      inputSchemaSha256,
      outputSchemaSha256,
      schemaViolation,
    };
  } finally {
    if (dataDir !== undefined) {
      // Awaited in a try block rather than through the promise's own methods, which task
      // code may have replaced.
      try {
        await scratchFs.remove(dataDir, { recursive: true });
      } catch (error) {
        logger.warn(`${label} data directory cleanup failed`, {
          target: `${targetKind}:${task.id}`,
          error: describeTaskFailure(error, dataDir),
        });
      }
    }
  }
}
