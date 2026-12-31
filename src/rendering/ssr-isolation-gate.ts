/**
 * Fail-closed gate for isolated server rendering.
 *
 * `WORKER_ISOLATION_SSR` asks for project page modules to be rendered only in
 * the project's worker, and `WORKER_ISOLATION_SSR_PROJECTS` asks for it for
 * single projects (`<project id>:enforced`). With either one, no host path may render (and so
 * evaluate) a project page: pages render in the project worker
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

/**
 * Whether every page of the project renders in its worker: with
 * `WORKER_ISOLATION_SSR` for all projects, or for a project whose stage is
 * `enforced`. Like every surface it needs `WORKER_ISOLATION_ENABLED`.
 */
export function rendersOnlyInWorker(projectId: string | undefined): boolean {
  return isSSRIsolationEnabled() ||
    (getIsolationPosture().master && getProjectRenderStage(projectId) === "enforced");
}

/** Whether a host-realm page render must be refused. */
export function isHostPageRenderingRefused(projectId: string | undefined): boolean {
  return refusalOverrideForTests ?? rendersOnlyInWorker(projectId);
}

/** Test seam: force the refusal on or off; `undefined` restores the flag. */
export function __setHostPageRenderingRefusedForTests(refused: boolean | undefined): void {
  refusalOverrideForTests = refused;
}

/** Throw the typed refusal when SSR isolation is requested. */
export function assertHostPageRenderingAllowed(projectId?: string): void {
  if (!isHostPageRenderingRefused(projectId)) return;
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
