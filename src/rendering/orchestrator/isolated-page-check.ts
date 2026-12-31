/**
 * Finds out, without a visitor, whether the project worker can render a page.
 *
 * Reads, compiles and bundles the project's files as a render would. No code
 * of the project runs, so what only shows at run time is not found here.
 *
 * @module rendering/orchestrator/isolated-page-check
 */

import { relative } from "#veryfront/compat/path";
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
 * What a worker accepts as the context of a page, less a part for what only a
 * request adds: its address and parameters.
 */
const MAX_DATA_DEPTH = 63;
const MAX_DATA_NODES = 90_000;

/** Whether a worker accepts `value` as render data. */
function isRenderData(value: unknown): boolean {
  let nodes = 0;
  const accepts = (item: unknown, depth: number): boolean => {
    if (depth > MAX_DATA_DEPTH || ++nodes > MAX_DATA_NODES) return false;
    if (item === null || typeof item === "boolean" || typeof item === "string") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (Array.isArray(item)) return item.every((entry) => accepts(entry, depth + 1));
    if (typeof item !== "object") return false;
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) return false;
    // A key counts as a value too.
    return Object.values(item).every((entry) => ++nodes && accepts(entry, depth + 1));
  };
  return accepts(value, 0);
}

/** The frontmatter and headings that compiling puts before the code of the page. */
const ADDED_VALUES =
  /^const frontmatter = \{(?:\}|$[^]*?^\});\nexport const headings = \[(?:\]|\{$[^]*?^\}\]);$/m;
const IMPORT_LINES = /^import [^\n]*;$/gm;

/**
 * Whether the page's own code may export metadata. Its text is left out, which
 * compiling puts into a function after that code.
 */
function codeMayExportMetadata(compiledCode: string): boolean {
  const content = compiledCode.lastIndexOf("\nfunction _createMdxContent(");
  const code = content < 0 ? compiledCode : compiledCode.slice(0, content);
  // Only the first match was added: the code of the page follows it.
  return mayExportMetadata({
    compiledCode: code.replace(ADDED_VALUES, "").replace(IMPORT_LINES, ""),
  });
}

/** Whether compiling reads the file as MDX: any content but a name that ends in `.md`. */
const isMdx = (path: string): boolean => /\.mdx?$/i.test(path) && !path.endsWith(".md");

/** A component name that some MDX of the page neither imports nor defines. */
function missingComponent(sources: ReadonlyMap<string, string>): string | undefined {
  for (const [path, code] of sources) {
    const name = isMdx(path) && /_missingMdxReference\("([^"]+)"/.exec(code)?.[1];
    if (name) return name;
  }
  return undefined;
}

/**
 * What keeps this page out of the project worker. Rejects only when the check
 * itself was cancelled.
 */
export async function checkIsolatedPage(
  input: IsolatedPageCheckInput,
): Promise<string[]> {
  const signal = input.options.abortSignal;
  try {
    const blockers = await allIsolatedRenderBlockers(input);
    if (blockers.length > 0) return blockers;
    await ensureIsolatedSsrRendererProvider();
    const checkedSources = new Map<string, string>();
    const { contentBundle, errorPath, build } = await prepareIsolatedPageModules({
      ...input,
      checkedSources,
    });
    // Whether its value can leave the worker is only known once it has run.
    if (contentBundle && codeMayExportMetadata(contentBundle.compiledCode)) {
      return ["metadata in MDX that is not plain frontmatter"];
    }
    const { frontmatter } = input.pageInfo.entity;
    const headings = contentBundle?.headings ?? [];
    const context = {
      frontmatter: { ...frontmatter, ...contentBundle?.frontmatter },
      headings,
      mdxHeadings: headings,
    };
    if (!isRenderData(context)) {
      return ["frontmatter values other than plain data"];
    }
    if (errorPath) await build(errorPath);
    // A layout or an App component may still pass it, which only a render shows.
    const missing = missingComponent(checkedSources);
    if (missing !== undefined) return [`the component "${missing}" without an import in MDX`];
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

type CheckSink = (message: string, context: Record<string, unknown>) => void;
const logSink: CheckSink = (message, context) => logger.info(message, context);
let sink: CheckSink = logSink;

/** Log how many pages can render in the project worker, and what the others need. */
export function logIsolatedRenderCheck(
  release: { projectId: string | undefined; releaseId: string },
  pages: readonly IsolatedPageCheckResult[],
  projectDir: string,
): void {
  const ready = pages.filter(({ problems }) => problems.length === 0);
  sink("Isolated render check", {
    ...release,
    pageCount: pages.length,
    readyCount: ready.length,
  });
  for (const { path, problems } of pages) {
    if (problems.length > 0) {
      sink("Isolated render check of a page", {
        ...release,
        page: relative(projectDir, path),
        problems,
      });
    }
  }
}

/** Test seam: receive the results instead of the log; `undefined` restores it. */
export function __setIsolatedRenderCheckSinkForTests(next: CheckSink | undefined): void {
  sink = next ?? logSink;
}
