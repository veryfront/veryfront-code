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
 * @module rendering/project-render-stage
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { rendererLogger } from "#veryfront/utils";

export const PROJECT_RENDER_STAGES_ENV = "WORKER_ISOLATION_SSR_PROJECTS";

const STAGES = ["check", "trial", "enforced"] as const;
export type ProjectRenderStage = (typeof STAGES)[number];

/** A project listed without a stage this version knows, or twice, has none. */
export function parseProjectRenderStages(
  value: string | undefined,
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
  }
  return stages;
}

/** The project's stage, or `undefined` when it is not chosen. */
export function getProjectRenderStage(
  projectId: string | undefined,
): ProjectRenderStage | undefined {
  const value = getHostEnv(PROJECT_RENDER_STAGES_ENV);
  return value && projectId ? parseProjectRenderStages(value).get(projectId) : undefined;
}

/**
 * Say at startup how the pages of each chosen project render. No stage covers
 * previews, so none of these projects is separated from the server.
 */
export function logProjectRenderStages(): void {
  for (
    const [projectId, stage] of parseProjectRenderStages(getHostEnv(PROJECT_RENDER_STAGES_ENV))
  ) {
    rendererLogger.info("Project render stage", {
      projectId,
      releases: stage,
      previews: "server",
      separated: false,
    });
  }
}
