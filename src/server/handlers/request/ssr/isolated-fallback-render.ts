import { computeContentSourceId } from "#veryfront/cache/keys.ts";
import { renderIsolatedComponent } from "#veryfront/rendering/isolated-component-render.ts";
import {
  createRenderBudget,
  preparedSourceGeneration,
} from "#veryfront/rendering/isolated-worker-render.ts";
import { projectExecutionUnavailableDetail } from "#veryfront/rendering/ssr-isolation-gate.ts";
import { serverLogger } from "#veryfront/utils";
import type { HandlerContext } from "../../types.ts";

const logger = serverLogger.component("isolated-fallback-render");

/** Shorter than a page's: the visitor may already have waited for the page. */
const FALLBACK_RENDER_TIMEOUT_MS = 10_000;

export interface IsolatedFallbackOptions {
  dependencyPinningCacheKey: string | undefined;
  nonce?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Renders a component to markup, or `null` when it cannot be rendered. */
export type IsolatedFallbackRender = (
  modulePath: string,
  props: Record<string, unknown>,
  error?: Error,
) => Promise<string | null>;

/**
 * Render a project's 404 or error page in its worker. Any failure is logged
 * and answered with `null`, so the caller serves the framework's own page.
 * Every render of one returned function shares one deadline.
 */
export function createIsolatedFallbackRender(
  ctx: HandlerContext,
  options: IsolatedFallbackOptions,
): IsolatedFallbackRender {
  const budget = createRenderBudget(
    "custom error page rendering",
    options.timeoutMs ?? FALLBACK_RENDER_TIMEOUT_MS,
  );
  const environment = ctx.resolvedEnvironment ?? ctx.requestContext?.mode ?? "preview";
  const contentSourceId = ctx.enriched?.contentSourceId ??
    computeContentSourceId(
      !!ctx.isLocalProject,
      environment,
      ctx.requestContext?.branch ?? null,
      ctx.releaseId,
    );
  return async (modulePath, props, error) => {
    try {
      return await renderIsolatedComponent({
        modulePath,
        props,
        error,
        projectDir: ctx.projectDir,
        adapter: ctx.adapter,
        config: ctx.config,
        // Hosted projects can share one directory, so the slug comes before it.
        workerScope: ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir,
        // The page's worker, so both use one worker of the project.
        sourceGeneration: preparedSourceGeneration({
          contentSourceId,
          environment: ctx.requestContext?.mode,
        }),
        dependencyPinningCacheKey: options.dependencyPinningCacheKey,
        budget,
        nonce: options.nonce,
        signal: options.signal,
      });
    } catch (failure) {
      logger.warn("Failed to render custom error page; falling back to default", {
        errorName: failure instanceof Error ? failure.name : typeof failure,
        reason: projectExecutionUnavailableDetail(failure),
      });
      return null;
    }
  };
}
