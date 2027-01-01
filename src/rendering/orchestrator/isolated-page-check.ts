/**
 * Finds out, without a visitor, whether the project worker can render a page.
 *
 * Reads, compiles and bundles the project's files as a render would. No code
 * of the project runs, so what only shows at run time is not found here.
 *
 * @module rendering/orchestrator/isolated-page-check
 */

import { relative } from "#veryfront/compat/path";
import { resolve } from "#veryfront/extensions/contracts.ts";
import { isApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";
import { isProjectComponentDiagnostic } from "#veryfront/errors/tenant-classification.ts";
import { isMdxSyntaxError } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { isRouteTraversalLimit } from "#veryfront/types/entities/getEntityInfo.ts";
import { fromError, VeryfrontError } from "#veryfront/errors";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import type { PageBundle } from "#veryfront/types";
import type { PreparedWorkerModule } from "#veryfront/security/sandbox/worker-types.ts";
import { rendererLogger as logger, throwIfAborted } from "#veryfront/utils";
import {
  ensureIsolatedSsrRendererProvider,
  unsupportedImportRefusal,
} from "../isolated-worker-render.ts";
import { isUnreadableSourceError } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import { projectBuildLimitRefusalCount } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { BuildTime, type GiveWay } from "../spare-build.ts";
import { isCapacityError } from "../capacity-error.ts";
import { projectExecutionUnavailableDetail } from "../ssr-isolation-gate.ts";
import { allIsolatedRenderBlockers } from "./isolated-render-blockers/index.ts";
import {
  type IsolatedPageModulesInput,
  mayExportMetadata,
  prepareIsolatedPageModules,
} from "./isolated-page-render.ts";
import type { IsolatedRenderSupportInput } from "./isolated-render-blockers/types.ts";

/** Empty problems for a ready page, null when the check could not decide. */
export type IsolatedPageCheckResult =
  | {
    readonly path: string;
    readonly problems: readonly string[];
    /** How long the builds of a ready page took. */
    readonly buildMs?: number;
  }
  | { readonly path: string; readonly problems: null; readonly failure: string };

export interface IsolatedPageCheckInput extends IsolatedPageModulesInput {
  layoutBundle: IsolatedRenderSupportInput["layoutBundle"];
  /** The page's and its layouts' modules that can have data functions. */
  dataModulePaths: readonly string[];
  prepareDataModule: (modulePath: string, giveWay?: GiveWay) => Promise<PreparedWorkerModule>;
  /** Hears how long the builds took that the first visitor of a ready page would wait for. */
  onBuilt?: (buildMs: number) => void;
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

/** The most of a page's own code that is parsed here. Longer code may export anything. */
const MAX_PARSED_LENGTH = 50_000;
const METADATA_EXPORTS = new Set(["metadata", "generateMetadata"]);

/** Whether a top-level statement exports metadata, or names that it doesn't show. */
function exportsMetadata(statement: ASTNode): boolean {
  if (statement.type === "ExportAllDeclaration") return true;
  if (statement.type !== "ExportNamedDeclaration") return false;
  const declaration = statement.declaration as ASTNode | null;
  const exported = [
    ...(statement.specifiers as ASTNode[] ?? []).map((specifier) => specifier.exported),
    ...(declaration?.declarations as ASTNode[] ?? [declaration]).map((item) => item?.id),
  ] as (ASTNode | undefined)[];
  return exported.some((name) =>
    name !== undefined &&
    // A pattern such as `{ metadata }` has no name of its own.
    (name.type.endsWith("Pattern") || METADATA_EXPORTS.has(String(name.name ?? name.value)))
  );
}

/** Whether the code of a compiled MDX page may export metadata. Its text doesn't count. */
async function codeMayExportMetadata(bundle: Pick<PageBundle, "compiledCode">): Promise<boolean> {
  if (!mayExportMetadata(bundle)) return false;
  // Compiling puts the text of the page into a function after its code.
  const content = bundle.compiledCode.lastIndexOf("\nfunction _createMdxContent(");
  const code = content < 0 ? bundle.compiledCode : bundle.compiledCode.slice(0, content);
  if (code.length > MAX_PARSED_LENGTH) return true;
  try {
    await ensureDefaultParserContracts();
    const ast = await resolve<CodeParser>("CodeParser").parse({ code, filePath: "page.js" });
    return ((ast.program as ASTNode).body as ASTNode[]).some(exportsMetadata);
  } catch {
    return true;
  }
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

function checkUnavailable(error: unknown): boolean {
  return isCapacityError(error) || isUnreadableSourceError(error);
}

// A layout can fail in frontmatter extraction before the compiler marks a diagnostic.
function invalidContent(error: unknown): boolean {
  return isProjectComponentDiagnostic(error) || isMdxSyntaxError(error);
}

/** Adapter errors also use the route category, so require a conflict or a traversal limit. */
function invalidRoute(error: unknown): boolean {
  return isRouteTraversalLimit(error) ||
    (error instanceof VeryfrontError && error.slug === "route-conflict");
}

/** A file missing from the router is not a page. Other lookup failures may be temporary. */
export function pageLookupProblem(error: unknown): string[] | undefined {
  if (checkUnavailable(error)) throw error;
  if (error instanceof VeryfrontError && error.slug === "file-not-found") return undefined;
  if (invalidRoute(error)) return ["an address that does not lead to one page"];
  throw error;
}

function failureKind(error: unknown): string {
  if (error instanceof VeryfrontError) return error.slug;
  return error instanceof Error ? error.name : "unknown";
}

/** Classify failures outside the page build, including layout discovery and compilation. */
export function failedPageCheck(path: string, error: unknown): IsolatedPageCheckResult {
  if (
    !checkUnavailable(error) &&
    (error instanceof RangeError || invalidContent(error) || invalidRoute(error) ||
      (error instanceof VeryfrontError && error.slug === "layout-not-found"))
  ) {
    return { path, problems: ["layouts or packages that cannot be read"] };
  }
  return { path, problems: null, failure: failureKind(error) };
}

/**
 * Return page problems. Let the release check handle failures of the check itself.
 */
export async function checkIsolatedPage(
  input: IsolatedPageCheckInput,
): Promise<string[]> {
  const signal = input.options.abortSignal;
  const refusals = projectBuildLimitRefusalCount();
  try {
    const blockers = await allIsolatedRenderBlockers(input);
    if (blockers.length > 0) return blockers;
    await ensureIsolatedSsrRendererProvider();
    const checkedSources = new Map<string, string>();
    const time = new BuildTime();
    const { contentBundle, errorPath, build } = await time.measure(
      input.giveWay,
      (giveWay) => prepareIsolatedPageModules({ ...input, giveWay, checkedSources }),
    );
    // Whether its value can leave the worker is only known once it has run.
    if (contentBundle && await codeMayExportMetadata(contentBundle)) {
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
      await time.measure(input.giveWay, (giveWay) => input.prepareDataModule(path, giveWay));
    }
    input.onBuilt?.(time.ms);
    return [];
  } catch (error) {
    throwIfAborted(signal);
    const refusal = unsupportedImportRefusal(error) ?? error;
    const detail = projectExecutionUnavailableDetail(refusal);
    if (detail !== undefined) return [/does not support (.+) yet;/s.exec(detail)?.[1] ?? detail];
    // A parser refusal identifies invalid source even if an optional config read also failed.
    if (isApiImportRejection(error)) return ["a module that does not build"];
    if (checkUnavailable(error)) throw error;
    if (invalidContent(error)) return ["a module that does not build"];
    // A bundler can wrap a build limit in an ordinary compilation error.
    if (projectBuildLimitRefusalCount() !== refusals) throw error;
    const componentLimit = error instanceof VeryfrontError &&
      error.slug === "component-error" && error.cause instanceof RangeError;
    if (componentLimit || fromError(error)?.type === "api") return ["a module that does not build"];
    throw error;
  }
}

/** How long the builds of each ready page took. */
export function buildTimes(pages: readonly IsolatedPageCheckResult[]): Map<string, number> {
  return new Map(
    pages.flatMap((page) =>
      page.problems === null || page.buildMs === undefined
        ? []
        : [[page.path, page.buildMs] as const]
    ),
  );
}

/** Whose pages were checked: a release, or a preview by the name of its content source. */
type CheckedSource =
  & { projectId: string | undefined }
  & ({ releaseId: string } | { preview: string; page: string });

type CheckSink = (message: string, context: Record<string, unknown>) => void;
const logSink: CheckSink = (message, context) => logger.info(message, context);
let sink: CheckSink = logSink;

/** Log the kind of failure that ended a check. Its message may name paths of the server. */
export function logIsolatedRenderCheckFailure(
  release: CheckedSource,
  error: unknown,
): void {
  sink("Isolated render check failed", { ...release, failure: failureKind(error) });
}

/** Log a release whose check still waits, for example because the server is never idle. */
export function logIsolatedRenderCheckLate(
  release: CheckedSource,
): void {
  sink("Isolated render check is late", { ...release });
}

/** Text without paths, and quoted names without a scheme or a drive. */
const TEXT_AND_NAMES = /^(?:[^"/\\]|"[^"\\:]*")*$/;
/** A name that starts with a path, also behind a package name (`name@/path`). */
const ABSOLUTE_NAME = /"\/|[^"\w.-]\//;

/** A project may import by a path or an address that does not belong in the log. */
function loggableProblem(problem: string): string {
  // An alias such as "@/lib" is a name of the project's own.
  const names = problem.replaceAll('"@/', '"');
  return TEXT_AND_NAMES.test(names) && !ABSOLUTE_NAME.test(names)
    ? problem
    : `${problem.split('"', 1)[0]}"[redacted]"`;
}

/** How many of the ready pages the log names with their build time, from the slowest on. */
const MAX_LOGGED_BUILDS = 100;

/** Log how many pages can render in the project worker, and what the others need. */
export function logIsolatedRenderCheck(
  release: CheckedSource,
  pages: readonly IsolatedPageCheckResult[],
  projectDir: string,
  incomplete = false,
): void {
  const ready = pages.filter(({ problems }) => problems?.length === 0);
  const uncheckedCount = pages.filter(({ problems }) => problems === null).length;
  const builds = [...buildTimes(pages)]
    .map(([path, buildMs]) => ({ page: relative(projectDir, path), buildMs }))
    .sort((a, b) => b.buildMs - a.buildMs).slice(0, MAX_LOGGED_BUILDS);
  sink("Isolated render check", {
    ...release,
    pageCount: pages.length,
    readyCount: ready.length,
    ...(incomplete || uncheckedCount ? { incomplete: true } : {}),
    ...(uncheckedCount ? { uncheckedCount } : {}),
    ...(builds.length > 0 ? { builds } : {}),
  });
  for (const result of pages) {
    const { path, problems } = result;
    if (problems === null || problems.length > 0) {
      sink("Isolated render check of a page", {
        ...release,
        page: relative(projectDir, path),
        ...(problems === null
          ? { checked: false, failure: result.failure }
          : { problems: problems.map(loggableProblem) }),
      });
    }
  }
}

/** Test seam: receive the results instead of the log; `undefined` restores it. */
export function __setIsolatedRenderCheckSinkForTests(next: CheckSink | undefined): void {
  sink = next ?? logSink;
}
