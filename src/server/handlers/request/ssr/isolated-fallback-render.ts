import { computeContentSourceId } from "#veryfront/cache/keys.ts";
import { SERVICE_OVERLOADED, VeryfrontError } from "#veryfront/errors";
import { renderIsolatedComponent } from "#veryfront/rendering/isolated-component-render.ts";
import {
  createRenderBudget,
  preparedSourceGeneration,
  type RenderBudget,
} from "#veryfront/rendering/isolated-worker-render.ts";
import {
  assertOwnProcess,
  pageRenderTargetOf,
  projectExecutionUnavailableDetail,
} from "#veryfront/rendering/ssr-isolation-gate.ts";
import type { DependencyPinningSnapshot } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { serverLogger } from "#veryfront/utils";
import type { HandlerContext } from "../../types.ts";

const logger = serverLogger.component("isolated-fallback-render");

/** Shorter than a page's: the visitor may already have waited for the page. */
const FALLBACK_RENDER_TIMEOUT_MS = 10_000;

export interface IsolatedFallbackOptions {
  dependencySnapshot: DependencyPinningSnapshot;
  nonce?: string;
  timeoutMs?: number;
}

/** Renders a component to markup, or `null` when it cannot be rendered. */
export type IsolatedFallbackRender = (
  modulePath: string,
  props: Record<string, unknown>,
  error?: Error,
) => Promise<string | null>;

interface FallbackAttempts {
  readonly budget: RenderBudget;
  /** Set once the project has no room: another page would only wait again. */
  overloaded: boolean;
}

/** One request can try a not-found page, a 404 page and `_error` in turn. */
const attemptsByRequest = new WeakMap<Request, FallbackAttempts>();

function attemptsFor(req: Request, timeoutMs: number): FallbackAttempts {
  let attempts = attemptsByRequest.get(req);
  if (!attempts) {
    attempts = {
      budget: createRenderBudget("custom error page rendering", timeoutMs),
      overloaded: false,
    };
    attemptsByRequest.set(req, attempts);
  }
  return attempts;
}

/**
 * The worker a page of the same request uses, so its error page needs no
 * second one. A page render takes these values from the enriched context.
 */
export function isolatedFallbackWorkerIdentity(
  ctx: HandlerContext,
): { workerScope: string; sourceGeneration: string } {
  const { enriched } = ctx;
  const environment = enriched?.environment ?? ctx.resolvedEnvironment ??
    ctx.requestContext?.mode ?? "preview";
  const releaseId = enriched?.releaseId ?? ctx.releaseId;
  return {
    // Projects can share one directory, so the slug comes before it.
    workerScope: enriched?.projectId ?? ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir,
    sourceGeneration: preparedSourceGeneration({
      releaseId,
      contentSourceId: enriched?.contentSourceId ??
        computeContentSourceId(
          !!ctx.isLocalProject,
          environment,
          ctx.requestContext?.branch ?? null,
          releaseId,
        ),
      environment,
    }),
  };
}

/**
 * Render a project's 404 or error page in its worker. Any failure is logged
 * and answered with `null`, so the caller serves the framework's own page.
 * Every render for one request shares one deadline.
 */
export function createIsolatedFallbackRender(
  req: Request,
  ctx: HandlerContext,
  options: IsolatedFallbackOptions,
): IsolatedFallbackRender {
  const attempts = attemptsFor(req, options.timeoutMs ?? FALLBACK_RENDER_TIMEOUT_MS);
  return async (modulePath, props, error) => {
    if (attempts.overloaded || req.signal.aborted) return null;
    try {
      assertOwnProcess(pageRenderTargetOf(ctx));
      return await renderIsolatedComponent({
        modulePath,
        props,
        error,
        projectDir: ctx.projectDir,
        adapter: ctx.adapter,
        config: ctx.config,
        ...isolatedFallbackWorkerIdentity(ctx),
        dependencySnapshot: options.dependencySnapshot,
        budget: attempts.budget,
        nonce: options.nonce,
        signal: req.signal,
      });
    } catch (failure) {
      if (req.signal.aborted) {
        logger.debug("Request ended while its custom error page rendered");
        return null;
      }
      attempts.overloaded = failure instanceof VeryfrontError &&
        failure.slug === SERVICE_OVERLOADED.slug;
      logger.warn("Failed to render custom error page; falling back to default", {
        errorName: failure instanceof Error ? failure.name : typeof failure,
        reason: projectExecutionUnavailableDetail(failure),
      });
      return null;
    }
  };
}
