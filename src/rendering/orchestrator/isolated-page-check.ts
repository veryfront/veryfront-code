/**
 * Finds out, without a visitor, whether the project worker can render a page.
 *
 * Reads, compiles and bundles the project's files as a render would. No code
 * of the project runs, so what only shows at run time is not found here.
 *
 * @module rendering/orchestrator/isolated-page-check
 */

import type { PreparedWorkerModule } from "#veryfront/security/sandbox/worker-types.ts";
import { rendererLogger as logger, throwIfAborted } from "#veryfront/utils";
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
import { mayRepeatEffects } from "./render-repeat-check.ts";
import type { IsolatedRenderSupportInput } from "./isolated-render-blockers/types.ts";

export interface IsolatedPageCheckResult {
  /** The page's file. */
  readonly path: string;
  /** What keeps the page out of the project worker. Empty when it can render there. */
  readonly problems: readonly string[];
  /** Whether the page may render again after a failure: it only reads, as far as shown. */
  readonly repeatable: boolean;
}

export interface IsolatedPageCheckInput extends IsolatedPageModulesInput {
  layoutBundle: IsolatedRenderSupportInput["layoutBundle"];
  /** The page's and its layouts' modules that can have data functions. */
  dataModulePaths: readonly string[];
  prepareDataModule: (modulePath: string) => Promise<PreparedWorkerModule>;
}

/** What the check finds out about one page. */
export type IsolatedPageFindings = Omit<IsolatedPageCheckResult, "path">;

/** The page stays out of the project worker, for these reasons. */
export function pageProblems(...problems: string[]): IsolatedPageFindings {
  return { problems, repeatable: false };
}

/**
 * Whether the project worker can render this page, and if not why. Rejects
 * only when the check itself was cancelled.
 */
export async function checkIsolatedPage(
  input: IsolatedPageCheckInput,
): Promise<IsolatedPageFindings> {
  const signal = input.options.abortSignal;
  try {
    const blockers = await allIsolatedRenderBlockers(input);
    if (blockers.length > 0) return pageProblems(...blockers);
    await ensureIsolatedSsrRendererProvider();
    const sources = new Map<string, string>();
    const { contentBundle, errorPath, build } = await prepareIsolatedPageModules({
      ...input,
      sources,
    });
    // Whether its value can leave the worker is only known once it has run.
    if (contentBundle && mayExportMetadata(contentBundle)) {
      return pageProblems("metadata in MDX that is not plain frontmatter");
    }
    if (errorPath) await build(errorPath);
    for (const path of input.dataModulePaths) {
      throwIfAborted(signal);
      await input.prepareDataModule(path);
    }
    return { problems: [], repeatable: !await mayRepeatEffects(sources) };
  } catch (error) {
    throwIfAborted(signal);
    const refusal = unsupportedImportRefusal(error) ?? error;
    const detail = projectExecutionUnavailableDetail(refusal);
    // The refusal names the feature inside a sentence for the developer.
    const feature = detail === undefined
      ? "a module that does not build"
      : /does not support (.+) yet;/s.exec(detail)?.[1] ?? detail;
    return pageProblems(feature);
  }
}

type CheckSink = (message: string, context: Record<string, unknown>) => void;
const logSink: CheckSink = (message, context) => logger.info(message, context);
let sink: CheckSink = logSink;

/** Log how many pages can render in the project worker, and what the others need. */
export function logIsolatedRenderCheck(
  release: { projectId: string | undefined; releaseId: string },
  pages: readonly IsolatedPageCheckResult[],
): void {
  const ready = pages.filter(({ problems }) => problems.length === 0);
  sink("Isolated render check", {
    ...release,
    pageCount: pages.length,
    readyCount: ready.length,
    repeatableCount: ready.filter(({ repeatable }) => repeatable).length,
  });
  for (const { path, problems, repeatable } of pages) {
    if (repeatable) continue;
    sink("Isolated render check of a page", {
      ...release,
      page: path,
      problems: problems.length > 0 ? problems : ["a render that may change something outside"],
    });
  }
}

/** Test seam: receive the results instead of the log; `undefined` restores it. */
export function __setIsolatedRenderCheckSinkForTests(next: CheckSink | undefined): void {
  sink = next ?? logSink;
}
