import type { DataContext, DataResult, PageWithData } from "./types.ts";
import { isDataControlResult, toDataControlResult } from "./helpers.ts";
import { validateDataResult } from "./data-result-validation.ts";
import { serverLogger } from "#veryfront/utils";
import { DATA_FETCH_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import {
  TimeoutError,
  withDeadlineSignal,
  withTimeoutThrow,
} from "#veryfront/rendering/utils/stream-utils.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { CircuitBreakerOpen, getCircuitBreaker } from "#veryfront/utils/circuit-breaker.ts";
import { getWorkerPool, isDataIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { runInRagStoreProjectDir } from "#veryfront/embedding/host-rag-store.ts";
import { createProjectHostServices } from "#veryfront/embedding/project-host-services.ts";
import { withHostAgentModelService } from "#veryfront/agent/hosted/worker-model-host.ts";
import {
  type DataFunctionKind,
  type DataFunctionSelection,
  type FetchDataRequest,
  MAX_WORKER_BODY_BYTES,
  type PreparedWorkerModule,
  type WorkerResponse,
} from "#veryfront/security/sandbox/worker-types.ts";
import { requireActiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import {
  snapshotWorkerSkillCatalog,
  type WorkerSkillCatalog,
  workerSkillCatalogIdentity,
} from "#veryfront/skill/worker-catalog.ts";
import {
  digestWorkerGenerationMaterial,
  resolveWorkerGeneration,
  snapshotWorkerGenerationIdentity,
} from "#veryfront/security/sandbox/worker-generation.ts";
import { requireKnownProjectEnv } from "./project-env.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import type { ProjectEnvSnapshot } from "#veryfront/platform/compat/process/project-env-contract.ts";
import {
  INITIALIZATION_ERROR,
  PROJECT_EXECUTION_UNAVAILABLE,
  SERVICE_OVERLOADED,
  VeryfrontError,
} from "#veryfront/errors";
import { readBodyBytesWithLimit } from "#veryfront/security/input-validation/limits.ts";
import { createApplicationRequestHeaders } from "#veryfront/security/http/application-request.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { snapshotApplicationIdentity } from "#veryfront/security/application-auth/identity.ts";

/**
 * Whether the server had no room for the request, so none of the project's
 * code ran. An error of that code never has this type here.
 */
function isOverloadRefusal(error: unknown): boolean {
  return error instanceof VeryfrontError && error.slug === SERVICE_OVERLOADED.slug;
}

/**
 * Options for isolated data fetching through Worker pool.
 */
export interface ServerDataFetchOptions {
  /** Absolute path to the module containing getServerData */
  modulePath?: string;
  /** Project directory for worker scoping */
  projectDir?: string;
  /** Host-owned locality decision for development-only behavior. */
  isLocalProject?: boolean;
  /** Narrow host-owned capability for project-code execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Stable host-owned tenant/project scope for reusable workers. */
  workerScope?: string;
  /** Immutable release or source-snapshot identity for reusable workers. */
  sourceGeneration?: string;
  /** The failure that this fetch may repeat is counted already. */
  repeatsFailure?: boolean;
}

/**
 * Options for a data fetch whose module is never imported in the host realm.
 */
export interface IsolatedModuleDataFetchOptions extends ServerDataFetchOptions {
  modulePath: string;
  projectDir: string;
  /** Which data function the worker may call, chosen as the host would. */
  select: DataFunctionSelection;
  /** Builds the module source without evaluating it on the host. */
  prepareModule: () => Promise<PreparedWorkerModule & { readonly noDataFunction?: true }>;
  /**
   * Answer for a module that the build found to have no data function, without
   * asking a worker. The worker would report the same for that empty module.
   */
  skipsWithoutDataFunction?: boolean;
  /**
   * Deadline for this fetch, defaulting to `DATA_FETCH_TIMEOUT_MS`. The worker
   * running the fetch is terminated when it passes, so the host deadline and
   * the worker's lifetime for this request are the same number.
   */
  timeoutMs?: number;
}

/** A worker-side data fetch result and the data function that produced it. */
export interface IsolatedModuleDataResult {
  result: DataResult;
  fetcher: DataFunctionKind;
}

export interface DataWorkerAdmission {
  readonly projectEnv?: ProjectEnvSnapshot;
  readonly sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /** Skills discovered for the project, registered by the worker before a module loads. */
  readonly skills?: WorkerSkillCatalog;
  readonly workerId: string;
  readonly reusable: boolean;
}

function appendIdentityPart(parts: string[], value: string): void {
  parts.push(`${value.length}:${value}`);
}

/**
 * The project worker a data fetch (or, with kind `"ssr"`, a page render) runs
 * in. Both kinds share one identity: the same project, source generation,
 * integration policy and env, in separate workers.
 */
export async function resolveDataWorkerAdmission(
  options: ServerDataFetchOptions,
  kind: "data" | "ssr" = "data",
): Promise<DataWorkerAdmission> {
  const sourceIntegrationPolicy = requireActiveSourceIntegrationPolicy();
  const projectEnv = requireKnownProjectEnv();
  const skills = snapshotWorkerSkillCatalog();
  const hasScope = options.workerScope !== undefined;
  const hasGeneration = options.sourceGeneration !== undefined;
  if (hasScope !== hasGeneration) {
    throw new TypeError(
      "Data worker scope and source generation must be supplied together",
    );
  }

  if (!hasScope || !hasGeneration) {
    const generation = await resolveWorkerGeneration(kind);
    return {
      projectEnv,
      sourceIntegrationPolicy,
      ...(skills ? { skills } : {}),
      workerId: generation.workerId,
      reusable: false,
    };
  }

  const semanticParts: string[] = [];
  appendIdentityPart(semanticParts, options.sourceGeneration!);
  appendIdentityPart(semanticParts, sourceIntegrationPolicy.mode);
  appendIdentityPart(semanticParts, JSON.stringify(sourceIntegrationPolicy));
  if (projectEnv) {
    // A module sees an empty environment and none at all differently.
    appendIdentityPart(semanticParts, "env");
    for (const key of Object.keys(projectEnv).sort(compareStrings)) {
      appendIdentityPart(semanticParts, key);
      appendIdentityPart(semanticParts, projectEnv[key]!);
    }
  }
  // A worker keeps the modules it evaluated, so one worker serves one catalog.
  if (skills) {
    appendIdentityPart(semanticParts, "skills");
    appendIdentityPart(semanticParts, workerSkillCatalogIdentity(skills));
  }

  const identity = snapshotWorkerGenerationIdentity(
    options.workerScope!,
    await digestWorkerGenerationMaterial(semanticParts.join("|")),
  );
  if (!identity) throw new TypeError("Data worker generation identity is required");
  const generation = await resolveWorkerGeneration(kind, identity);
  return {
    projectEnv,
    sourceIntegrationPolicy,
    ...(skills ? { skills } : {}),
    workerId: generation.workerId,
    reusable: generation.reusable,
  };
}

/** @internal Exact worker identity probe for boundary regression tests. */
export async function __resolveDataWorkerIdentityForTests(
  options: ServerDataFetchOptions,
): Promise<Readonly<Pick<DataWorkerAdmission, "workerId" | "reusable">>> {
  const admission = await resolveDataWorkerAdmission(options);
  return Object.freeze({
    workerId: admission.workerId,
    reusable: admission.reusable,
  });
}

export class ServerDataFetcher {
  fetch(
    pageModule: PageWithData,
    context: DataContext,
    options?: ServerDataFetchOptions,
  ): Promise<DataResult> {
    if (
      options?.isLocalProject === false &&
      options.allowHostProjectCodeExecution !== true
    ) {
      return Promise.reject(
        INITIALIZATION_ERROR.create({
          detail: "Remote server-data execution requires a generation-owned prepared module graph",
        }),
      );
    }
    if (typeof pageModule.getServerData !== "function") {
      return Promise.resolve({ props: {} });
    }

    const pathname = context.url?.pathname ?? "unknown";
    const useIsolation = isDataIsolationEnabled();
    if (useIsolation && (!options?.modulePath || !options?.projectDir)) {
      // Never run a data fetcher on the host because the caller could not say
      // which module it came from.
      return Promise.reject(
        PROJECT_EXECUTION_UNAVAILABLE.create({
          detail: "WORKER_ISOLATION_DATA is set but the data fetcher has no module path",
        }),
      );
    }

    const label = `getServerData for ${pathname}`;
    return this.runGuarded(
      context,
      options,
      useIsolation,
      async () =>
        useIsolation
          ? (await this.executeWithDeadline(options!, context, {}, DATA_FETCH_TIMEOUT_MS, label))
            .result
          : await withDeadlineSignal(
            // A data function on the host uses the same project-relative
            // store as the project's API routes.
            (signal) =>
              Promise.resolve(
                runInRagStoreProjectDir(
                  options?.projectDir,
                  () => pageModule.getServerData!({ ...context, signal }),
                ),
              ),
            DATA_FETCH_TIMEOUT_MS,
            label,
            context.signal,
          ),
    );
  }

  /**
   * Run a page or layout module's data function in its project worker.
   *
   * The module is built on the host without being evaluated and imported only
   * in the worker, which also decides which data function the module exports.
   * There is no host fallback: a worker that cannot run it is an error.
   */
  async fetchIsolatedModule(
    context: DataContext,
    options: IsolatedModuleDataFetchOptions,
  ): Promise<IsolatedModuleDataResult> {
    const pathname = context.url?.pathname ?? "unknown";
    const timeoutMs = options.timeoutMs ?? DATA_FETCH_TIMEOUT_MS;
    // One budget for building and running the module: a slow build must not
    // leave the data function a fresh deadline of its own.
    const deadlineAt = performance.now() + timeoutMs;
    let fetcher: DataFunctionKind = "none";
    const result = await this.runGuarded(context, options, true, async () => {
      const label = `data fetch for ${pathname}`;
      throwIfAborted(context.signal);
      // The worker takes the module only, not what the build found out about it.
      const { noDataFunction: _, ...module } = await withTimeoutThrow(
        options.prepareModule(),
        timeoutMs,
        label,
        { signal: context.signal },
      );
      const remainingMs = Math.floor(deadlineAt - performance.now());
      if (remainingMs <= 0) throw new TimeoutError(label, timeoutMs);
      const isolated = await this.executeWithDeadline(
        options,
        context,
        { module, select: options.select },
        remainingMs,
        label,
      );
      fetcher = isolated.fetcher ?? "none";
      return isolated.result;
    }, timeoutMs);
    return { result, fetcher };
  }

  /**
   * One deadline for an isolated data fetch, on both sides of the boundary:
   * when it passes the host stops waiting and the request is cancelled in
   * the pool. A queued request leaves the queue without running; a running
   * one has its own worker terminated, instead of running on to the pool's
   * (longer) request timeout. No other request's worker is touched.
   */
  private async executeWithDeadline(
    options: ServerDataFetchOptions,
    context: DataContext,
    prepared: Pick<FetchDataRequest, "module" | "select">,
    timeoutMs: number,
    label: string,
  ): Promise<{ result: DataResult; fetcher?: DataFunctionKind }> {
    return await withDeadlineSignal(
      (signal) => this.executeDataRequest(options, context, prepared, signal),
      timeoutMs,
      label,
      context.signal,
    );
  }

  private async runGuarded(
    context: DataContext,
    options: ServerDataFetchOptions | undefined,
    useIsolation: boolean,
    run: () => Promise<DataResult>,
    timeoutMs: number = DATA_FETCH_TIMEOUT_MS,
  ): Promise<DataResult> {
    // Says nothing about the project's data, so it stays out of the breaker.
    if (useIsolation) requireKnownProjectEnv();
    const pathname = context.url?.pathname ?? "unknown";
    // The breaker is per project. The host-owned scope comes first: the
    // application request a data function sees has its routing headers
    // removed, so keying on those alone put every project behind one breaker
    // and let one project's failures fail every other project's data fast.
    const projectId = options?.workerScope ?? context.request?.headers?.get("x-project-id") ??
      "default";
    const isPrefetch = context.request?.headers?.get("x-veryfront-prefetch") === "1";
    const breakerNamespace = isPrefetch ? "data-prefetch" : "data-fetch";

    const circuitBreaker = getCircuitBreaker(`${breakerNamespace}:${projectId}`, {
      failureThreshold: 5,
      resetTimeoutMs: 30_000,
      successThreshold: 2,
    });

    return await withSpan(
      "data.fetch_server",
      async () => {
        const start = performance.now();

        try {
          const result = await circuitBreaker.execute(async () => {
            try {
              return await run();
            } catch (error) {
              // `throw notFound()` / `throw redirect(...)`: treat a thrown
              // control result exactly like a returned one. This has to happen
              // inside the breaker, or five legitimate 404s on the same project
              // open it and every data route after that fails fast for 30s.
              if (isDataControlResult(error)) return toDataControlResult(error);
              throw error;
            }
          }, {
            isNeutralError: (error) =>
              options?.repeatsFailure === true || useIsolation && isOverloadRefusal(error) ||
              context.signal?.aborted === true && !(context.signal.reason instanceof TimeoutError),
          });

          throwIfAborted(context.signal);
          const validated = validateDataResult(result, "getServerData");
          if (validated.redirect || validated.notFound) return validated;

          return { ...validated, props: validated.props ?? {} };
        } catch (error) {
          // A render deadline is a project failure; only disconnects bypass logging.
          if (!(context.signal?.reason instanceof TimeoutError)) throwIfAborted(context.signal);
          const durationMs = Math.round(performance.now() - start);

          if (error instanceof CircuitBreakerOpen) {
            serverLogger.warn("DATA_FETCH_CIRCUIT_OPEN circuit breaker open, failing fast", {
              pathname,
              projectId,
              breakerNamespace,
              retryAfterMs: error.nextAttemptMs,
            });
            throw error;
          }

          if (error instanceof TimeoutError) {
            serverLogger.error("DATA_FETCH_TIMEOUT getServerData timed out", {
              pathname,
              durationMs,
              timeoutMs,
              isolated: useIsolation,
            });
            throw error;
          }

          this.logError("DATA_FETCH_ERROR getServerData failed", error, {
            pathname,
            durationMs,
            isolated: useIsolation,
          });
          throw error;
        }
      },
      {
        "data.fetch_method": "getServerData",
        "data.pathname": pathname,
        "data.timeout_ms": timeoutMs,
        "data.project_id": projectId,
        "data.prefetch": isPrefetch,
        "data.isolated": useIsolation,
      },
    );
  }

  private async executeDataRequest(
    options: ServerDataFetchOptions,
    context: DataContext,
    prepared: Pick<FetchDataRequest, "module" | "select">,
    signal?: AbortSignal,
  ): Promise<{ result: DataResult; fetcher?: DataFunctionKind }> {
    const modulePath = options.modulePath!;
    const projectDir = options.projectDir!;
    const pool = getWorkerPool();
    let body: Uint8Array | null = null;
    if (context.request?.body) {
      body = await readBodyBytesWithLimit(
        context.request,
        MAX_WORKER_BODY_BYTES,
      );
    }

    const applicationHeaders = context.request
      ? createApplicationRequestHeaders(context.request.headers)
      : undefined;
    const applicationIdentity = context.identity ??
      (context as { applicationIdentity?: DataContext["identity"] }).applicationIdentity ?? null;

    throwIfAborted(signal);
    const admission = await resolveDataWorkerAdmission(options);

    try {
      throwIfAborted(signal);
      const workerResponse: WorkerResponse = await pool.execute(
        admission.workerId,
        [projectDir],
        {
          type: "fetch-data",
          id: crypto.randomUUID(),
          modulePath,
          ...prepared,
          context: {
            params: context.params,
            query: context.query?.toString() ?? "",
            request: {
              url: context.request?.url ?? context.url?.toString() ?? "http://localhost",
              method: context.request?.method ?? "GET",
              headers: applicationHeaders ? [...applicationHeaders.entries()] : [],
              body,
            },
            url: context.url?.toString() ?? "http://localhost",
            applicationIdentity: applicationIdentity === null
              ? null
              : snapshotApplicationIdentity(applicationIdentity),
          },
          sourceIntegrationPolicy: admission.sourceIntegrationPolicy,
          projectEnv: admission.projectEnv && withoutServerOnlyVariables(admission.projectEnv),
          ...(admission.skills ? { skills: admission.skills } : {}),
        },
        // The host-owned worker scope names the project; a hosted runtime's
        // shared base directory does not.
        {
          signal,
          projectKey: options.workerScope === "" ? undefined : options.workerScope,
          hostServices: withHostAgentModelService(
            createProjectHostServices(projectDir, options.isLocalProject),
          ),
        },
      );

      if (workerResponse.type === "error") {
        const err = new Error(workerResponse.error.message);
        err.name = workerResponse.error.name;
        throw err;
      }

      if (workerResponse.type === "data-result") {
        return {
          result: workerResponse.result as DataResult,
          fetcher: workerResponse.fetcher,
        };
      }

      // Unexpected response type — shouldn't happen but be defensive
      throw new Error(`Unexpected worker response type: ${workerResponse.type}`);
    } finally {
      if (!admission.reusable) pool.evictWorker(admission.workerId);
    }
  }

  /**
   * Log errors unconditionally. Production errors should always be logged.
   * @see plans/architecture-audit/010-error-handling.md
   */
  private logError(message: string, error: unknown, context?: Record<string, unknown>): void {
    serverLogger.error(message, context ?? {}, error);
  }
}
