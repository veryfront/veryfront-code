/**
 * How far a project is on its way to rendering pages in its own worker.
 *
 * `WORKER_ISOLATION_SSR_PROJECTS` lists projects with a stage, such as
 * `<project id>:check`. It is empty by default. Under `check` pages render as
 * before, and each release's pages are checked once in the background. Under
 * `trial` the pages that passed also render in the project's worker, and in
 * this process when that fails (`project-render-trial.ts`). Under `enforced`
 * the pages of releases render only there, as with `WORKER_ISOLATION_SSR` for every project
 * (`ssr-isolation-gate.ts`).
 *
 * `WORKER_ISOLATION_SSR_PREVIEW_PROJECTS` lists projects in the same way for
 * their previews. Neither setting affects the other. Of a preview only the
 * pages that are visited are checked, again after each edit
 * (`preview-page-checks.ts`).
 *
 * @module rendering/project-render-stage
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";

export const PROJECT_RENDER_STAGES_ENV = "WORKER_ISOLATION_SSR_PROJECTS";
export const PREVIEW_RENDER_STAGES_ENV = "WORKER_ISOLATION_SSR_PREVIEW_PROJECTS";

const STAGES = ["check", "trial", "enforced"] as const;
export type ProjectRenderStage = (typeof STAGES)[number];

/** A project listed without a stage this version knows, or twice, has none and goes to `ignored`. */
export function parseProjectRenderStages(
  value: string | undefined,
  ignored: string[] = [],
): ReadonlyMap<string, ProjectRenderStage> {
  const listed = new Map<string, string | undefined>();
  for (const entry of value?.split(",") ?? []) {
    const [projectId = "", stage, ...rest] = entry.split(":").map((part) => part.trim());
    if (!projectId) continue;
    listed.set(projectId, rest.length > 0 || listed.has(projectId) ? undefined : stage);
  }
  const stages = new Map<string, ProjectRenderStage>();
  for (const [projectId, listedStage] of listed) {
    const stage = STAGES.find((known) => known === listedStage);
    if (stage) stages.set(projectId, stage);
    else ignored.push(projectId);
  }
  return stages;
}

/** The stage of the project's releases, or of its previews; `undefined` when they are not chosen. */
export function getProjectRenderStage(
  projectId: string | undefined,
  environment: "preview" | "production" = "production",
): ProjectRenderStage | undefined {
  const value = getHostEnv(
    environment === "preview" ? PREVIEW_RENDER_STAGES_ENV : PROJECT_RENDER_STAGES_ENV,
  );
  return value && projectId ? parseProjectRenderStages(value).get(projectId) : undefined;
}
