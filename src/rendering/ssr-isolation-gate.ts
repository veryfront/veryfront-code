/**
 * Fail-closed gate for isolated server rendering.
 *
 * `WORKER_ISOLATION_SSR` asks for project page modules to be rendered only in
 * the project's worker, and `WORKER_ISOLATION_SSR_PROJECTS` asks for it for
 * the releases of single projects (`<project id>:enforced`). With either one, no
 * host path may render (and so evaluate) such a page: pages render in the project worker
 * (`orchestrator/isolated-page-render.ts`), as do custom 404 and error pages
 * (`isolated-component-render.ts`) and the render page data takes its styles
 * from. Every remaining host render path (RSC server endpoints and snippets) is
 * refused. Requesting SSR isolation therefore never silently leaves project code
 * on the host realm.
 *
 * @module rendering/ssr-isolation-gate
 */

import { PROJECT_EXECUTION_UNAVAILABLE, VeryfrontError } from "#veryfront/errors";
import { unwrapDataResponseMetadataError } from "#veryfront/data/response-metadata.ts";
import {
  getIsolationPosture,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { getProjectRenderStage } from "./project-render-stage.ts";

export const SSR_ISOLATION_UNAVAILABLE_DETAIL =
  "This project's pages render only in its worker, and this page render path cannot run in a project worker yet, " +
  "so it fails closed instead of running project code on the host";

let refusalOverrideForTests: boolean | undefined;

/** The project a page belongs to, and whether it is a release or a preview. */
export interface PageRenderTarget {
  readonly projectId?: string;
  readonly environment?: string;
}

/** The target of a request's page. */
export function pageRenderTargetOf(ctx: {
  readonly projectId?: string;
  readonly resolvedEnvironment?: string;
  readonly requestContext?: { readonly mode?: string };
}): PageRenderTarget {
  return {
    projectId: ctx.projectId,
    environment: ctx.resolvedEnvironment ?? ctx.requestContext?.mode,
  };
}

/**
 * Whether the page renders only in the project's worker: every page with
 * `WORKER_ISOLATION_SSR`, or those of a project whose stage is `enforced`. That
 * stage leaves out previews, which no trial covers. A page that may be either
 * counts as released. Like every surface it needs `WORKER_ISOLATION_ENABLED`.
 */
export function rendersOnlyInWorker(target: PageRenderTarget | undefined): boolean {
  if (isSSRIsolationEnabled()) return true;
  return target?.environment !== "preview" && getIsolationPosture().master &&
    getProjectRenderStage(target?.projectId) === "enforced";
}

/** Whether a host-realm page render must be refused. */
export function isHostPageRenderingRefused(target?: PageRenderTarget): boolean {
  return refusalOverrideForTests ?? rendersOnlyInWorker(target);
}

/** Test seam: force the refusal on or off; `undefined` restores the flag. */
export function __setHostPageRenderingRefusedForTests(refused: boolean | undefined): void {
  refusalOverrideForTests = refused;
}

/** Throw the typed refusal when SSR isolation is requested. */
export function assertHostPageRenderingAllowed(): void {
  if (!isHostPageRenderingRefused()) return;
  throw PROJECT_EXECUTION_UNAVAILABLE.create({ detail: SSR_ISOLATION_UNAVAILABLE_DETAIL });
}

/**
 * The detail of a `project-execution-unavailable` refusal, looking through the
 * data-response metadata wrapper a render may add; `undefined` for any other
 * error.
 */
export function projectExecutionUnavailableDetail(error: unknown): string | undefined {
  const unwrapped = error instanceof Error ? unwrapDataResponseMetadataError(error) : error;
  if (!(unwrapped instanceof VeryfrontError)) return undefined;
  if (unwrapped.slug !== PROJECT_EXECUTION_UNAVAILABLE.slug) return undefined;
  return unwrapped.detail ?? SSR_ISOLATION_UNAVAILABLE_DETAIL;
}
