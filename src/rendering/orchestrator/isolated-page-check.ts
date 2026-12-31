/**
 * Finds out, without a visitor, whether the project worker can render a page.
 *
 * Reads, compiles and bundles the project's files as a render would. No code
 * of the project runs, so what only shows at run time is not found here.
 *
 * @module rendering/orchestrator/isolated-page-check
 */

import type { PreparedWorkerModule } from "#veryfront/security/sandbox/worker-types.ts";
import { throwIfAborted } from "#veryfront/utils";
import {
  ensureIsolatedSsrRendererProvider,
  unsupportedImportRefusal,
} from "../isolated-worker-render.ts";
import { projectExecutionUnavailableDetail } from "../ssr-isolation-gate.ts";
import { allIsolatedRenderBlockers } from "./isolated-render-blockers/index.ts";
import {
  type IsolatedPageModulesInput,
  mayExportMetadata,
  prepareIsolatedPageModules,
} from "./isolated-page-render.ts";
import type { IsolatedRenderSupportInput } from "./isolated-render-blockers/types.ts";

export interface IsolatedPageCheckResult {
  /** The page's file. */
  readonly path: string;
  /** What keeps the page out of the project worker. Empty when it can render there. */
  readonly problems: readonly string[];
}

export interface IsolatedPageCheckInput extends IsolatedPageModulesInput {
  layoutBundle: IsolatedRenderSupportInput["layoutBundle"];
  /** The page's and its layouts' modules that can have data functions. */
  dataModulePaths: readonly string[];
  prepareDataModule: (modulePath: string) => Promise<PreparedWorkerModule>;
}

/**
 * Why the project worker cannot render this page, or an empty list when it can.
 * Rejects only when the check itself was cancelled.
 */
export async function findIsolatedPageProblems(input: IsolatedPageCheckInput): Promise<string[]> {
  const signal = input.options.abortSignal;
  try {
    const blockers = await allIsolatedRenderBlockers(input);
    if (blockers.length > 0) return blockers;
    await ensureIsolatedSsrRendererProvider();
    const { contentBundle, errorPath, build } = await prepareIsolatedPageModules(input);
    // Whether its value can leave the worker is only known once it has run.
    if (contentBundle && mayExportMetadata(contentBundle)) {
      return ["metadata in MDX that is not plain frontmatter"];
    }
    if (errorPath) await build(errorPath);
    for (const path of input.dataModulePaths) {
      throwIfAborted(signal);
      await input.prepareDataModule(path);
    }
    return [];
  } catch (error) {
    throwIfAborted(signal);
    const refusal = unsupportedImportRefusal(error) ?? error;
    const detail = projectExecutionUnavailableDetail(refusal);
    // The refusal names the feature inside a sentence for the developer.
    const feature = detail === undefined
      ? "a module that does not build"
      : /does not support (.+) yet;/s.exec(detail)?.[1] ?? detail;
    return [feature];
  }
}
