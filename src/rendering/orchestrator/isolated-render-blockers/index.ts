/**
 * What isolated page rendering cannot serve yet, one file per feature.
 *
 * @module rendering/orchestrator/isolated-render-blockers
 */

import { appComponentBlocker } from "./app-component.ts";
import { appRouterBlocker } from "./app-router.ts";
import { clientIslandBlocker } from "./client-island.ts";
import { contentLayoutBlocker, contentPageBlocker, frontmatterLayoutBlocker } from "./content.ts";
import { dependencyBlocker } from "./dependencies.ts";
import { scriptPageBlocker } from "./script.ts";
import type { IsolatedRenderBlockerCheck, IsolatedRenderSupportInput } from "./types.ts";

export type { IsolatedRenderSupportInput } from "./types.ts";

/** Checked in this order; a refused page names the first one that applies. */
const CHECKS: readonly IsolatedRenderBlockerCheck[] = [
  scriptPageBlocker,
  contentPageBlocker,
  frontmatterLayoutBlocker,
  contentLayoutBlocker,
  appRouterBlocker,
  dependencyBlocker,
  appComponentBlocker,
  clientIslandBlocker,
];

/**
 * The first feature of this page that isolated rendering cannot serve yet, or
 * `undefined` when the page can render in the project worker.
 */
export async function firstIsolatedRenderBlocker(
  input: IsolatedRenderSupportInput,
): Promise<string | undefined> {
  for (const check of CHECKS) {
    const feature = await check(input);
    if (feature !== undefined) return feature;
  }
  return undefined;
}

/**
 * Every feature of this page that isolated rendering cannot serve yet. A
 * check that fails ends the list; with nothing found before it, whether the
 * page is supported is unknown and the failure is thrown.
 */
export async function allIsolatedRenderBlockers(
  input: IsolatedRenderSupportInput,
): Promise<string[]> {
  const features: string[] = [];
  for (const check of CHECKS) {
    try {
      const feature = await check(input);
      if (feature !== undefined) features.push(feature);
    } catch (error) {
      if (features.length === 0) throw error;
      break;
    }
  }
  return features;
}
