/**
 * Readiness census for isolated server rendering.
 *
 * While `WORKER_ISOLATION_SSR` is off, a page renders on the host as before.
 * This notes, once per page per process, which features would make isolated
 * rendering refuse that page, so the missing features can be measured before
 * the flag is turned on. It never changes, delays or fails the render.
 *
 * @module rendering/orchestrator/isolated-render-readiness
 */

import { rendererLogger as logger } from "#veryfront/utils";
import {
  allIsolatedRenderBlockers,
  type IsolatedRenderSupportInput,
} from "./isolated-render-blockers/index.ts";

/** Pages noted since the set was last cleared. Bounded: cleared when full. */
const MAX_NOTED_PAGES = 5000;
const noted = new Set<string>();

type ReadinessSink = (message: string, context: Record<string, unknown>) => void;
const logSink: ReadinessSink = (message, context) => logger.info(message, context);
let sink: ReadinessSink = logSink;

/** Note the page's isolated-render readiness once. Never throws or rejects. */
export function noteIsolatedRenderReadiness(input: IsolatedRenderSupportInput): Promise<void> {
  let key: string;
  let check: Promise<string[]>;
  try {
    key = `${input.projectDir}\u0000${input.pageInfo.entity.path}`;
    if (noted.has(key)) return Promise.resolve();
    check = allIsolatedRenderBlockers(input);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
  if (noted.size >= MAX_NOTED_PAGES) noted.clear();
  noted.add(key);
  return check.then(
    (features) => {
      sink("Isolated render readiness", {
        isolatedRenderReady: features.length === 0,
        isolatedRenderBlocker: features[0] ?? "none",
        isolatedRenderBlockers: features,
      });
    },
    (error: unknown) => {
      // A failed check is not a blocker: forget the page so a later render checks again.
      noted.delete(key);
      failed(error);
    },
  );
}

function failed(error: unknown): void {
  logger.debug("Isolated render readiness check failed", {
    error: error instanceof Error ? error.message : String(error),
  });
}

/** Test seam: forget every noted page. */
export function __resetIsolatedRenderReadinessForTests(): void {
  noted.clear();
  sink = logSink;
}

/** Test seam: receive readiness notes instead of the renderer log. */
export function __setIsolatedRenderReadinessSinkForTests(next: ReadinessSink): void {
  sink = next;
}
