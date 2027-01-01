/**
 * Run one render request in a project's worker, under one deadline.
 *
 * Shared by page renders (`orchestrator/isolated-page-render.ts`) and custom
 * 404 and error pages (`isolated-component-render.ts`).
 *
 * @module rendering/isolated-worker-render
 */

import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { register, tryResolve as tryResolveContract } from "#veryfront/extensions/contracts.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import { IsolatedSsrRendererProviderName } from "#veryfront/extensions/rendering/index.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type { ProvisionalRender } from "#veryfront/security/sandbox/provisional-render.ts";
import type {
  IsolatedHeadRegistration,
  IsolatedPageRenderContext,
  PreparedReactRenderer,
  RenderSSRRequest,
} from "#veryfront/security/sandbox/worker-types.ts";
import type { DataWorkerAdmission } from "#veryfront/data/server-data-fetcher.ts";
import type { PreparedRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { UNSUPPORTED_RENDER_PREFIX } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { TimeoutError, withTimeoutThrow } from "./utils/stream-utils.ts";

/** How the worker reports router or page context values it cannot receive. */
const INVALID_RENDER_DATA = "Invalid worker request render data";
/** How the worker reports a prepared module that failed to evaluate. */
const MODULE_LOAD_FAILURE = "Prepared API route module import failed";
const PREPARED_MODULE_CAPACITY_MESSAGE = "prepared-module retention capacity";

/** A typed 503 naming what isolated rendering cannot serve yet. */
export function isolatedRenderUnsupported(feature: string): Error {
  return PROJECT_EXECUTION_UNAVAILABLE.create({
    detail: `This project's pages render only in its worker, which does not support ` +
      `${feature} yet; the page fails closed instead of rendering on the host`,
  });
}

/**
 * `WORKER_ISOLATION_SSR` needs a worker renderer. When none is registered, the
 * flag selects the first-party React renderer; if that cannot be loaded either,
 * rendering fails closed.
 */
export async function ensureIsolatedSsrRendererProvider(): Promise<void> {
  if (tryResolveContract(IsolatedSsrRendererProviderName) !== undefined) return;
  let provider: unknown;
  try {
    const extension = await importFirstPartyExtensionModule<
      { ReactIsolatedSsrRendererProvider?: unknown }
    >("ext-react-ssr", "@veryfront/ext-react-ssr");
    provider = extension.ReactIsolatedSsrRendererProvider;
  } catch {
    provider = undefined;
  }
  if (provider === undefined) {
    throw isolatedRenderUnsupported("rendering without @veryfront/ext-react-ssr installed");
  }
  if (tryResolveContract(IsolatedSsrRendererProviderName) === undefined) {
    register(IsolatedSsrRendererProviderName, provider);
  }
}

/**
 * The 503 for a module build that refused an import isolated rendering
 * cannot link yet, naming it; `undefined` for any other failure.
 */
export function unsupportedImportRefusal(error: unknown): Error | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const unsupported = message.indexOf(UNSUPPORTED_RENDER_PREFIX);
  if (unsupported === -1) return undefined;
  // "Isolated page rendering does not support <what> yet": name <what>.
  const feature = message.slice(unsupported + UNSUPPORTED_RENDER_PREFIX.length)
    .replace(/ yet[\s\S]*$/, "").trim();
  return isolatedRenderUnsupported(feature);
}

/** One deadline that every step of a render counts against. */
export interface RenderBudget {
  readonly remainingMs: () => number;
  /** Settle with the work, or reject once the budget is spent. */
  readonly within: <T>(work: Promise<T>) => Promise<T>;
  readonly timeoutError: () => TimeoutError;
}

export function createRenderBudget(label: string, timeoutMs: number): RenderBudget {
  const deadlineAt = performance.now() + timeoutMs;
  const remainingMs = () => Math.floor(deadlineAt - performance.now());
  const timeoutError = () => new TimeoutError(label, timeoutMs);
  return {
    remainingMs,
    timeoutError,
    within<T>(work: Promise<T>): Promise<T> {
      const budget = remainingMs();
      if (budget <= 0) {
        // Nothing awaits the work any more; its own failure is not unhandled.
        work.catch(() => {});
        return Promise.reject(timeoutError());
      }
      return withTimeoutThrow(work, budget, label);
    },
  };
}

/**
 * The source generation of a worker that runs only prepared modules. They are
 * content-addressed inside the worker, so one worker per project and
 * environment serves successive source versions.
 */
export function preparedSourceGeneration(identity: {
  releaseId?: string | null;
  contentSourceId?: string | null;
  environment?: string | null;
}): string {
  return JSON.stringify({
    prepared: true,
    releaseId: identity.releaseId ?? null,
    contentSourceId: identity.contentSourceId ?? null,
    environment: identity.environment ?? null,
  });
}

/**
 * Run a render request; when the worker reports it is full of retained
 * modules, by rejecting or with an error response, replace it and run the
 * request once more.
 */
async function executeWithCapacityRetry<R extends { type: string; error?: { message: string } }>(
  execute: () => Promise<R>,
  isCapacityFailure: (message: unknown) => boolean,
  replaceWorker: () => void,
): Promise<R> {
  let response: R;
  try {
    response = await execute();
  } catch (error) {
    if (!(error instanceof Error) || !isCapacityFailure(error.message)) throw error;
    replaceWorker();
    return execute();
  }
  if (response.type === "error" && isCapacityFailure(response.error?.message)) {
    replaceWorker();
    return execute();
  }
  return response;
}

export interface WorkerRenderInput {
  admission: DataWorkerAdmission;
  budget: RenderBudget;
  projectDir: string;
  /** Names the project in the pool; the shared base directory does not. */
  workerScope: string | undefined;
  modulePath: string;
  module: PreparedRenderModule["module"];
  props: Record<string, unknown>;
  render: IsolatedPageRenderContext;
  /** The caller may send more requests and removes a worker of its own afterwards. */
  keepWorker?: boolean;
  signal?: AbortSignal;
  /** Set when the caller may throw the result away and render the page elsewhere. */
  provisional?: ProvisionalRender;
  /** The project's React, when the built-in renderer has another version. */
  renderer?: PreparedReactRenderer;
}

/** What a project's component threw, including its sanitized worker stack. */
export class ProjectRenderError extends Error {
  constructor(error: { name: string; message: string; stack?: string }) {
    super(error.message);
    this.name = error.name;
    if (error.stack !== undefined) this.stack = error.stack;
  }
}

/**
 * Render a prepared module in its project worker and return its markup.
 * Rejects with a {@link ProjectRenderError} when a component throws, and with
 * an error caused by the control result when it throws `notFound()` or `redirect()`.
 */
export async function renderPreparedModuleInWorker(
  input: WorkerRenderInput,
): Promise<{ html: string; head: readonly IsolatedHeadRegistration[]; ignoresQuery: boolean }> {
  const { admission, budget, signal } = input;
  const pool = getWorkerPool();
  const readPaths = [input.projectDir];
  const renderRequest = (): RenderSSRRequest => ({
    type: "render-ssr",
    id: crypto.randomUUID(),
    pageModulePath: input.modulePath,
    layoutModulePaths: [],
    pageProps: input.props,
    layoutProps: [],
    delivery: "string",
    dependencyPinningCacheKey: "off",
    sourceIntegrationPolicy: admission.sourceIntegrationPolicy,
    pageModule: input.module,
    layoutModules: [],
    pageRender: input.render,
    ...(admission.projectEnv
      ? { projectEnv: withoutServerOnlyVariables(admission.projectEnv) }
      : {}),
    ...(admission.skills ? { skills: admission.skills } : {}),
  });

  // What is left of the deadline bounds the render itself. Past it, or when
  // the request is aborted, this request is cancelled in the pool: queued,
  // it leaves the queue; running alone, its worker is stopped, so a spinning
  // render does not keep holding it. Other renders on that worker go on.
  const renderBudgetMs = budget.remainingMs();
  if (renderBudgetMs <= 0) throw budget.timeoutError();
  const cancel = new AbortController();
  const timer = setTimeout(() => cancel.abort(budget.timeoutError()), renderBudgetMs);
  const onAbort = () => cancel.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const execute = () =>
    pool.execute(admission.workerId, readPaths, renderRequest(), {
      signal: cancel.signal,
      ...(input.provisional ? { provisional: input.provisional } : {}),
      ...(input.renderer ? { renderer: input.renderer } : {}),
      // The host-owned worker scope names the project; the shared base
      // directory of a hosted runtime does not.
      projectKey: input.workerScope === "" ? undefined : input.workerScope,
    });
  // A worker full of retained modules (development edits) reports that as
  // an error response, or rejects; either way it is replaced once, as
  // prepared API routes are.
  const isCapacityFailure = (message: unknown) =>
    !cancel.signal.aborted && typeof message === "string" &&
    message.includes(PREPARED_MODULE_CAPACITY_MESSAGE);
  let response;
  try {
    response = await executeWithCapacityRetry(
      execute,
      isCapacityFailure,
      () => pool.evictWorker(admission.workerId),
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (!admission.reusable && !input.keepWorker) pool.evictWorker(admission.workerId);
  }
  throwIfAborted(signal);
  if (response.type === "error") {
    const { message } = response.error;
    if (message === INVALID_RENDER_DATA) {
      throw isolatedRenderUnsupported("frontmatter values other than plain data");
    }
    // The module never loaded, so no component threw: a server error, which
    // the route's error component does not present.
    if (message.startsWith(MODULE_LOAD_FAILURE)) {
      const refusal = unsupportedImportRefusal(message);
      if (refusal !== undefined) throw refusal;
      throw new Error(`The page failed to load${message.slice(MODULE_LOAD_FAILURE.length)}`);
    }
    // The component threw while rendering: an application error, as on the host.
    throw new ProjectRenderError(response.error);
  }
  if (response.type !== "ssr-result") {
    throw new Error(`Unexpected worker response type: ${response.type}`);
  }
  return {
    html: response.html,
    head: response.head ?? [],
    ignoresQuery: response.ignoresQuery === true,
  };
}
