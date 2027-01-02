/**
 * Runs work of a project in its project worker: prepares the module that holds
 * the project's code, and sends JSON requests to the framework's handler there.
 *
 * @module server/handlers/request/api/project-work-runner
 */

import {
  isVeryfrontError,
  PROJECT_EXECUTION_UNAVAILABLE,
  PROJECT_WORKER_RESTARTED,
  UNKNOWN_ERROR,
  VeryfrontError,
} from "#veryfront/errors";
import { basename, isAbsolute, join } from "#veryfront/compat/path";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { INTEGRATION_TOOL_CALL_REFUSED } from "#veryfront/errors/integration-tool-call-refused.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { snapshotWorkerSemanticContext } from "#veryfront/routing/api/route-executor.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import {
  resolveWorkerGeneration,
  snapshotWorkerGenerationIdentity,
} from "#veryfront/security/sandbox/worker-generation.ts";
import {
  getWorkerPool,
  type WorkerExecuteOptions,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  type ProjectWorkKind,
} from "#veryfront/security/sandbox/worker-types.ts";
import {
  getProjectEnvSnapshot,
  getTrustedProjectEnvIdentity,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import { isProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { serverLogger } from "#veryfront/utils";
import type { HandlerContext } from "../../types.ts";

const logger = serverLogger.component("project-work");

/** Describing a module and building a system prompt hold up the start of a run. */
export const PREPARATION_TIMEOUT_MS = 60_000;
/** A run's own deadline ends its work. This only bounds a run that has none. */
export const PROJECT_RUN_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

/** What the project worker may see of the active project environment. */
async function snapshotWorkerContext(describes: boolean) {
  // Environments of one release share its descriptions, so none of them shapes one.
  const projectEnv = withoutServerOnlyVariables(describes ? {} : getProjectEnvSnapshot());
  const environment = describes ? {} : { ...getTrustedProjectEnvIdentity() };
  const context = await runWithTrustedProjectEnv(
    projectEnv,
    environment,
    () => snapshotWorkerSemanticContext({ includeSkills: false }),
  );
  return { ...context, environment };
}

/** How long a worker that only describes modules stays idle: its descriptions are kept. */
export const DESCRIBING_WORKER_IDLE_MS = 30_000;

export interface ProjectWorkOptions
  extends Omit<WorkerExecuteOptions, "projectKey" | "idleTimeoutMs" | "describesModule"> {
  timeoutMs: number;
  /**
   * The work only describes the module. It gets no project environment, and a
   * worker of its own: a module that fails to load ends no other work there.
   */
  describes?: boolean;
  /** Stop this invocation's private worker before returning, including after cancellation. */
  disposable?: boolean;
  /** Run as this kind of work instead, in workers that the module's other work does not use. */
  kind?: ProjectWorkKind;
  /** Always use a private worker without a general network broker. */
  offline?: boolean;
}

const reportedErrors = new WeakSet<Error>();

/**
 * Whether the worker answered with this error. Any other failure means the
 * work got no answer: it was refused, stopped, or lost with its process.
 */
export function isReportedByProjectWork(error: unknown): error is Error {
  return error instanceof Error && reportedErrors.has(error);
}

/** What the server knows of a module that did not load, without the text of its error. */
interface ModuleLoadFailure {
  file: string;
  errorType: string;
  /** The place in the compiled module. */
  compiledLine?: number;
  compiledColumn?: number;
}

const moduleLoadFailures = new WeakMap<Error, ModuleLoadFailure>();
const MAX_SHOWN_FILE_LENGTH = 200;
const NATIVE_ERROR_TYPES: ReadonlySet<string> = new Set([
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

/** The module's path in its project, for a message. */
function showProjectFile(projectDir: string, path: string): string {
  const root = `${projectDir.replace(/\/+$/, "")}/`;
  const outside = isAbsolute(path) ? basename(path) : path;
  const own = path.startsWith(root) ? path.slice(root.length) : outside;
  const shown = sanitizeBoundedDiagnosticText(own.replace(/[\p{Cc}\p{Cf}"]/gu, ""));
  return shown.length > MAX_SHOWN_FILE_LENGTH
    ? `…${shown.slice(1 - MAX_SHOWN_FILE_LENGTH)}`
    : shown;
}

/** The project chooses the text, name and stack of its error, so only known names and numbers stay. */
function describeLoadFailure(
  error: Error,
  name: string,
  file: string,
  sha256: string,
): ModuleLoadFailure {
  const place = error.stack?.match(/ at vf-api:([0-9a-f]{64}):(\d{1,6}):(\d{1,6})\)?$/);
  const reported = isVeryfrontError(error) && error.slug !== UNKNOWN_ERROR.slug;
  const native = NATIVE_ERROR_TYPES.has(name) ? name : "Error";
  return {
    file,
    errorType: reported ? error.slug : native,
    ...(place?.[1] === sha256
      ? { compiledLine: Number(place[2]), compiledColumn: Number(place[3]) }
      : {}),
  };
}

/**
 * What a caller may show of an error the worker answered with. The text of an error from loading
 * the project's module is neither shown nor logged: it can repeat a value the module read.
 */
export function toCallerError(error: unknown): unknown {
  const failure = error instanceof Error ? moduleLoadFailures.get(error) : undefined;
  if (!failure) return error;
  logger.warn("A module of the project did not load in its worker", { ...failure });
  const refusedCall = isVeryfrontError(error) && error.slug === INTEGRATION_TOOL_CALL_REFUSED.slug;
  const detail =
    `The project's module "${failure.file}" could not be loaded. Check that it loads ` +
    "without errors and that the values it reads while loading are set." +
    (refusedCall ? " An integration call that it made while loading failed and may have run." : "");
  // Retries depend on the kind and status of the error, so those stay what the worker reported.
  const shown = isVeryfrontError(error)
    ? new VeryfrontError(detail, {
      slug: error.slug,
      category: error.category,
      status: error.status,
      title: error.title,
      suggestion: error.suggestion,
      detail,
    })
    : new Error(detail);
  reportedErrors.add(shown);
  return shown;
}

/** Sends one JSON request to the handler of the module's kind of work. */
export type RunProjectWork = (input: unknown, options: ProjectWorkOptions) => Promise<unknown>;

/**
 * Prepare one project module for work of `kind`. `scopeId` is the pool scope
 * of the source the module comes from: work of one source, environment and
 * integration policy shares a worker unless the invocation requests a disposable worker.
 */
export async function prepareProjectWork(
  ctx: HandlerContext,
  { kind, scopeId, file }: { kind: ProjectWorkKind; scopeId: string; file: string },
): Promise<RunProjectWork> {
  // The runner outlives the request that prepared it, so it keeps nothing else of the context.
  const { projectDir } = ctx;
  const projectKey = ctx.projectId ?? (ctx.projectSlug ? `slug:${ctx.projectSlug}` : undefined);
  const path = file.replace("file://", "");
  const module = await prepareHandlerModule({
    projectDir,
    modulePath: isAbsolute(path) ? path : join(projectDir, path),
    adapter: ctx.adapter,
    config: ctx.config ?? undefined,
  });

  return async (
    input,
    { timeoutMs, describes = false, disposable = false, kind: ownKind, ...options },
  ) => {
    // Middleware decides about a visitor, as a route does. A run selects its own environment.
    if (kind === "middleware" && isProjectEnvUnavailable(getProjectEnvSnapshot())) {
      throw PROJECT_EXECUTION_UNAVAILABLE.create({
        detail: "The project environment is unavailable",
      });
    }
    const { projectEnv, sourceIntegrationPolicy, generation, environment } =
      await snapshotWorkerContext(describes);
    const identity = snapshotWorkerGenerationIdentity(
      scopeId,
      JSON.stringify([
        describes,
        environment.environmentId ?? null,
        generation,
        ...(ownKind === undefined ? [] : [ownKind]),
      ]),
    );
    if (!identity) throw UNKNOWN_ERROR.create({ detail: "The project worker has no identity" });
    const { workerId } = await resolveWorkerGeneration("work", identity);
    const pool = getWorkerPool();
    const execute = disposable || options.offline
      ? pool.executeDisposable.bind(pool)
      : pool.execute.bind(pool);
    const response = await execute(workerId, [projectDir], {
      type: "run-work",
      id: crypto.randomUUID(),
      kind: ownKind ?? kind,
      module,
      input: JSON.stringify(input),
      timeoutMs,
      sourceIntegrationPolicy,
      projectEnv,
      environment,
    }, {
      ...options,
      ...(projectKey === undefined ? {} : { projectKey }),
      ...(describes ? { idleTimeoutMs: DESCRIBING_WORKER_IDLE_MS, describesModule: true } : {}),
    });
    if (response.type === "error") {
      const error = deserializeWorkerError(response.error);
      reportedErrors.add(error);
      if (response.moduleFailed) {
        moduleLoadFailures.set(
          error,
          describeLoadFailure(
            error,
            response.error.name,
            showProjectFile(projectDir, path),
            module.sha256,
          ),
        );
      }
      throw error;
    }
    if (response.type !== "work-result") {
      throw UNKNOWN_ERROR.create({ detail: "The project worker gave an unexpected response" });
    }
    const { output } = response;
    if (
      typeof output !== "string" || output.length > MAX_PROJECT_WORK_JSON_BYTES ||
      new TextEncoder().encode(output).byteLength > MAX_PROJECT_WORK_JSON_BYTES
    ) {
      throw UNKNOWN_ERROR.create({ detail: "The project worker gave an invalid work result" });
    }
    return JSON.parse(output);
  };
}

/**
 * Ask the module's handler to describe it, in a worker that runs no other work.
 */
export async function requestModuleDescription(run: RunProjectWork): Promise<unknown> {
  const describe = () =>
    run({ op: "describe-module" }, { timeoutMs: PREPARATION_TIMEOUT_MS, describes: true });
  try {
    return await describe();
  } catch (error) {
    if (!isVeryfrontError(error) || error.slug !== PROJECT_WORKER_RESTARTED.slug) throw error;
    // Another module may have stopped the worker that describes them. One that stops it
    // itself does so again.
    return await describe();
  }
}
