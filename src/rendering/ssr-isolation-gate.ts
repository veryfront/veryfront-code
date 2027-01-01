/**
 * Fail-closed gate for isolated server rendering.
 *
 * `WORKER_ISOLATION_SSR` asks for project page modules to be rendered only in
 * the project's worker, and `WORKER_ISOLATION_SSR_PROJECTS` asks for it for
 * the releases of single projects (`<project id>:enforced`), as does
 * `WORKER_ISOLATION_SSR_PREVIEW_PROJECTS` for their previews. With any of them, no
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
import { findProjectProcessGap } from "#veryfront/security/project-execution.ts";
import {
  getIsolationPosture,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { rendererLogger } from "#veryfront/utils";
import {
  getProjectRenderStage,
  parseProjectRenderStages,
  PREVIEW_RENDER_STAGES_ENV,
  PROJECT_RENDER_STAGES_ENV,
  type ProjectRenderStage,
} from "./project-render-stage.ts";

export const SSR_ISOLATION_UNAVAILABLE_DETAIL =
  "This project's pages render only in its worker, and this page render path cannot run in a project worker yet, " +
  "so it fails closed instead of running project code on the host";

let refusalOverrideForTests: boolean | undefined;

/** The project a page belongs to, and whether it is a release or a preview. */
export interface PageRenderTarget {
  readonly projectId?: string;
  readonly environment?: string;
}

/** The target of a request's page, named as the renderer names it. */
export function pageRenderTargetOf(ctx: {
  readonly enriched?: PageRenderTarget;
  readonly projectSlug?: string;
  readonly projectId?: string;
  readonly resolvedEnvironment?: string;
  readonly requestContext?: { readonly mode?: string };
}): PageRenderTarget {
  return {
    projectId: ctx.enriched?.projectId ?? ctx.projectId ?? ctx.projectSlug,
    environment: ctx.enriched?.environment ?? ctx.resolvedEnvironment ?? ctx.requestContext?.mode,
  };
}

/**
 * Whether the page belongs to releases or previews whose stage is `enforced`.
 * When it may be either, one of them is enough.
 */
function isEnforced(target: PageRenderTarget | undefined): boolean {
  const { projectId, environment } = target ?? {};
  return environment !== "preview" && getProjectRenderStage(projectId) === "enforced" ||
    environment !== "production" && getProjectRenderStage(projectId, "preview") === "enforced";
}

/**
 * Whether the page renders only in the project's worker: every page with
 * `WORKER_ISOLATION_SSR`, or those of releases or previews whose stage is
 * `enforced`. That holds whatever the other settings are, so a page that has no
 * process to render in is refused ({@link assertOwnProcess}).
 */
export function rendersOnlyInWorker(target: PageRenderTarget | undefined): boolean {
  return isSSRIsolationEnabled() || isEnforced(target);
}

/**
 * Refuse a page of an `enforced` project on a server that starts no processes
 * for projects. A worker inside the server's own process is not enough for it.
 */
export function assertOwnProcess(target: PageRenderTarget | undefined): void {
  const missing = isEnforced(target) ? findProjectProcessGap() : undefined;
  if (missing === undefined) return;
  throw PROJECT_EXECUTION_UNAVAILABLE.create({
    detail: "This project's pages render only in a process of their own, " +
      `and this server starts none until ${missing} is set up`,
  });
}

/**
 * The environment of a request that names none. The page of a project with
 * enforced releases or previews keeps what the server has `resolved`. Without
 * that it counts as released if releases are enforced, and else as a preview.
 */
export function unnamedEnvironment(
  projectId: string | undefined,
  resolved?: "preview" | "production",
): "preview" | "production" {
  if (!isEnforced({ projectId })) return "preview";
  return resolved ??
    (isEnforced({ projectId, environment: "production" }) ? "production" : "preview");
}

interface ListedStages {
  /** Of the releases. */
  stage?: ProjectRenderStage;
  previewStage?: ProjectRenderStage;
}

/** The other kinds of project code that may run in the server's own process. */
function findKindsInServer(): string[] {
  const posture = getIsolationPosture();
  if (!posture.hostExecutionGranted) return [];
  return (["api", "agents", "middleware", "workflows"] as const)
    .filter((kind) => !posture[kind].effective);
}

/** Where the pages of a listed project render, for the log. */
function describeStages({ stage, previewStage }: ListedStages) {
  const others = isSSRIsolationEnabled() ? "worker" : "server";
  const needsProcess = stage === "trial" || stage === "enforced" || previewStage === "enforced";
  const missing = needsProcess ? findProjectProcessGap() : undefined;
  const enforced = missing === undefined ? "process" : "refused";
  const releases = stage === "enforced" ? enforced : others;
  const previews = previewStage === "enforced" ? enforced : others;
  const inServer = findKindsInServer();
  return {
    releases,
    previews,
    separated: releases === "process" && previews === "process" && inServer.length === 0,
    ...(inServer.length === 0 ? {} : { inServer }),
    ...(missing === undefined ? {} : { missing }),
  };
}

/** The projects a setting lists. Reports those it lists wrongly. */
function readListedStages(setting: string): ReadonlyMap<string, ProjectRenderStage> {
  const ignored: string[] = [];
  const stages = parseProjectRenderStages(getHostEnv(setting), ignored);
  if (ignored.length > 0) {
    rendererLogger.warn(
      `${setting} lists projects twice or without a known stage; their pages render as if they were not listed`,
      { projectIds: ignored },
    );
  }
  return stages;
}

/**
 * Say at startup where the pages of each listed project render. A project is
 * separated from the server only when both its releases and its previews render
 * in a process and nothing else of it runs in the server. A wrong setting is reported here and affects only the listed
 * projects.
 */
export function logProjectRenderStages(): void {
  const releases = readListedStages(PROJECT_RENDER_STAGES_ENV);
  const previews = readListedStages(PREVIEW_RENDER_STAGES_ENV);
  for (const projectId of new Set([...releases.keys(), ...previews.keys()])) {
    const stage = releases.get(projectId);
    const previewStage = previews.get(projectId);
    const described = describeStages({ stage, previewStage });
    const refused = described.releases === "refused" || described.previews === "refused";
    // Without its process a trial renders nothing there. An enforced project has no pages at all.
    const withoutProcess = refused ? "error" : "warn";
    const level = "missing" in described ? withoutProcess : "info";
    rendererLogger[level]("Project render stage", {
      projectId,
      stage,
      previewStage,
      ...described,
    });
  }
  const withoutEffect = [...previews].filter(([, stage]) => stage !== "enforced");
  if (withoutEffect.length > 0) {
    rendererLogger.warn(
      `${PREVIEW_RENDER_STAGES_ENV} lists projects with a stage that has no effect on previews yet`,
      { projectIds: withoutEffect.map(([projectId]) => projectId) },
    );
  }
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
