/**
 * Validation of an API handler module against the remote-import allow-list.
 *
 * Every verdict here comes from the parsed capability analysis
 * (`source-capability-analyzer.ts`). A module that cannot be parsed is
 * rejected outright: the Babel parser extension is a hard dependency of the
 * `veryfront` package, so a missing parser is a broken install and an
 * unparseable module could not run anyway.
 *
 * @module routing/api/module-loader/http-validator
 */
import { createApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";
import { createError, toError } from "#veryfront/errors";
import { serverLogger } from "#veryfront/utils";
import { analyzeAndFindPatterns, analyzePatterns } from "./pattern-check.ts";
import {
  describeSourceParseFailure,
  type ImportMetaLocator,
  type SourceCapabilityAnalysis,
  type SourceParseOptions,
  type WorkerUrlClassification,
} from "./source-capability-analyzer.ts";

export function isAllowedRemoteHost(url: URL, allowedHosts: string[]): boolean {
  return allowedHosts.some((host) => {
    try {
      return new URL(host).origin === url.origin;
    } catch (_) {
      return false;
    }
  });
}

export function validateModuleSpecifierHosts(specifiers: string[], allowedHosts: string[]): void {
  for (const url of specifiers) {
    if (/^(?:data|blob):/i.test(url)) {
      throw createApiImportRejection(
        "[API] handler build failed: inline module URLs cannot be checked against the remote import allow-list.",
      );
    }
    if (!/^https?:\/\//i.test(url)) continue;
    if (!url) continue;

    let u: URL;
    try {
      u = new URL(url);
    } catch (_) {
      /* expected: URL may be malformed */
      continue;
    }

    if (isAllowedRemoteHost(u, allowedHosts)) continue;

    const remediation =
      `Add "${u.origin}" to security.remoteHosts in veryfront.config.(ts|js) or replace with an approved CDN (e.g., https://esm.sh).`;

    throw createApiImportRejection(
      `[API] handler build failed: Remote import blocked by allow-list: ${u.origin}. ${remediation}`,
    );
  }
}

/**
 * Runtime modules whose exports evaluate source text: code handed to them
 * exists only inside strings, so a vetted module can run a `new Worker(...)`
 * or `import(...)` this validator never saw.
 */
const CODE_EVALUATION_MODULES = new Set([
  "inspector",
  "inspector/promises",
  "node:inspector",
  "node:inspector/promises",
  "node:repl",
  "node:vm",
  "repl",
  "vm",
]);

/**
 * Runtime modules whose exports load other modules outside the graph this
 * validator walks: `createRequire` from `node:module` executes a CommonJS
 * module neither the graph walk nor the bundler's HTTP plugin ever reads.
 */
const UNVALIDATED_LOADER_MODULES = new Set(["node:module", "module"]);

/**
 * Runtime worker modules load an entry in a separate module graph that this
 * validator and its HTTP bundler plugin cannot inspect transitively.
 */
const UNVALIDATED_WORKER_LOADER_MODULES = new Set([
  "node:worker_threads",
  "worker_threads",
]);

/**
 * Child-process modules can launch another JavaScript runtime with broader
 * arguments than this module graph was validated for.
 */
const UNVALIDATED_SUBPROCESS_LOADER_MODULES = new Set([
  "node:child_process",
  "child_process",
  "node:cluster",
  "cluster",
  "node:test",
]);

const PROJECT_IMPORT_RULE = "Use a public Veryfront import or a project-relative path";

/**
 * The form the URL parser reads: it drops leading and trailing C0 controls and
 * spaces, and every tab and newline, before it looks for a scheme.
 */
export function urlParserForm(specifier: string): string {
  let start = 0;
  let end = specifier.length;
  while (start < end && specifier.charCodeAt(start) <= 0x20) start++;
  while (end > start && specifier.charCodeAt(end - 1) <= 0x20) end--;
  return specifier.slice(start, end).replace(/[\t\n\r]/g, "");
}

/**
 * Why importing `specifier` cannot be checked against the allow-list, or null
 * when the module is not restricted. URL schemes are case-insensitive, so the
 * comparison is too.
 */
export function restrictedRuntimeModuleReason(specifier: string): string | null {
  // Check authored names before linkage turns public package imports into file URLs.
  const parsed = urlParserForm(specifier);
  if (parsed === "#veryfront" || parsed.startsWith("#veryfront/") || /^file:/i.test(parsed)) {
    return PROJECT_IMPORT_RULE;
  }
  const normalized = specifier.toLowerCase();
  if (CODE_EVALUATION_MODULES.has(normalized)) {
    return `importing "${specifier}" enables code evaluation that cannot be checked against the remote import allow-list`;
  }
  if (UNVALIDATED_LOADER_MODULES.has(normalized)) {
    return `importing "${specifier}" enables module loading (createRequire) that cannot be checked against the remote import allow-list`;
  }
  if (UNVALIDATED_WORKER_LOADER_MODULES.has(normalized)) {
    return `importing "${specifier}" enables Worker module loading that cannot be checked against the remote import allow-list`;
  }
  if (UNVALIDATED_SUBPROCESS_LOADER_MODULES.has(normalized)) {
    return `importing "${specifier}" enables subprocess module loading that cannot be checked against the remote import allow-list`;
  }
  return null;
}

function assertNoRestrictedRuntimeModules(
  specifiers: readonly string[],
  path: string | undefined,
): void {
  for (const specifier of specifiers) {
    const reason = restrictedRuntimeModuleReason(specifier);
    if (reason === null) continue;
    // Name the project file, never the specifier, which may be a framework path.
    const location = reason === PROJECT_IMPORT_RULE && path !== undefined ? `${path}: ` : "";
    throw createApiImportRejection(`[API] handler build failed: ${location}${reason}.`);
  }
}

function firstWorkerViolation(
  workers: readonly WorkerUrlClassification[],
): WorkerViolation | null {
  for (const worker of workers) {
    if (worker.kind === "file") return "remote";
    if (worker.kind !== "local") return worker.kind;
    // A local worker without a specifier names an entry no graph walk can vet.
    if (worker.specifier === null) return "dynamic";
    if (worker.requiresUnqualifiedWorkerShim === true) return "shim";
  }
  return null;
}

type WorkerViolation = "remote" | "dynamic" | "shim";

function workerViolationDetail(violation: WorkerViolation): string {
  if (violation === "remote") {
    return "a Worker() loading a remote, inline, or file URL bypasses the remote import allow-list";
  }
  if (violation === "shim") {
    return "a relative string Worker constructor cannot be preserved while bundling";
  }
  return "a Worker() with a non-literal URL cannot be checked against the remote import allow-list";
}

export interface ValidatedModuleScan {
  readonly specifiers: readonly string[];
  readonly hasUnconstrainedDynamicImport: boolean;
  readonly requiresBundling: boolean;
  readonly localWorkerSpecifiers: readonly LocalWorkerSpecifier[];
}

export interface LocalWorkerSpecifier {
  readonly specifier: string;
  readonly resolutionBase: "module" | "route";
}

/**
 * Answers a check from an earlier one of the same text, or runs `check`. Asked only where the
 * check itself would start, so a build waits, stops and runs out of time as it does without it.
 * Once `signal` is aborted, it rejects with the signal's reason instead of an earlier result.
 */
export type SourceCheckReuse = (
  task: "analyze" | "patterns",
  source: string,
  options: SourceParseOptions,
  signal: AbortSignal,
  check: () => Promise<SourceCapabilityAnalysis | null>,
) => Promise<SourceCapabilityAnalysis | null>;

/** Options for {@linkcode validateHTTPImports}. */
/** Runs the capability analysis, possibly off the calling thread. */
export type SourceAnalyzer =
  & ((
    source: string,
    options: SourceParseOptions,
    reuse?: SourceCheckReuse,
  ) => Promise<SourceCapabilityAnalysis | null>)
  & {
    /**
     * Where the same build finds a module's `import.meta` reads. Absent
     * parses on the calling thread.
     */
    readonly locateImportMeta?: ImportMetaLocator;
    /**
     * The second check of a module this analyzer has analyzed, see
     * `pattern-check.ts`. A wrapper that changes the source for the first
     * check has to change it here too.
     */
    readonly analyzePatterns: PatternAnalyzer;
  };

/** Null says that the second check has nothing to add. */
export type PatternAnalyzer = (
  source: string,
  options: SourceParseOptions,
  reuse?: SourceCheckReuse,
) => Promise<SourceCapabilityAnalysis | null>;

export interface HTTPImportValidationOptions extends SourceParseOptions {
  /** The module's path or URL, named in a rejection so the reader can find it. */
  readonly path?: string;
  /**
   * Accept reads such as `texts[key]`. Only for a project's own file in a build
   * that runs in the project's process. Absent refuses them.
   */
  readonly acceptVariableKeys?: boolean;
  /**
   * Where the analysis runs. A server build passes its project-scoped worker
   * analyzer so the analysis cannot block the request event loop. Defaults to
   * analyzing in-process.
   */
  readonly analyze?: SourceAnalyzer;
}

const GENERIC_DYNAMIC_CODE_MESSAGE =
  "[API] handler build failed: dynamic code generation cannot be checked against the remote import allow-list.";

/**
 * The rejection for code that may generate code. An unresolved computed read
 * and a pattern with such a key are the cases ordinary code hits, so name
 * them, say why, and say what to use.
 */
function dynamicCodeGenerationMessage(
  analysis: SourceCapabilityAnalysis,
  { path, acceptVariableKeys }: HTTPImportValidationOptions,
): string {
  const { unresolvedComputedRead: read, refusedPatternKey: key } = analysis;
  // Where reads with a variable key are accepted, the pattern is what is refused.
  if (key && (!read || acceptVariableKeys === true)) {
    const instead = acceptVariableKeys === true && !key.ofRuntimeGlobal
      ? "Read the value instead, such as items[id]."
      : `Use a Map, or read a literal key such as obj["name"].`;
    return `${GENERIC_DYNAMIC_CODE_MESSAGE} ${path ?? "The module"}:${key.line}:${key.column} ` +
      `destructures with a key Veryfront cannot check. ${instead}`;
  }
  if (!read) return GENERIC_DYNAMIC_CODE_MESSAGE;
  return `${GENERIC_DYNAMIC_CODE_MESSAGE} ${path ?? "The module"}:${read.line}:${read.column} ` +
    `reads \`${read.expression}\` with a key Veryfront cannot resolve. The key could be ` +
    `"constructor", which reaches Function and can run code the allow-list never sees. ` +
    `Use a Map, or a literal key such as obj["name"].`;
}

const logger = serverLogger.component("api");

let patternCheckFailureLogged = false;

/** @internal Let the warning appear again in tests. */
export function __resetPatternCheckWarningForTests(): void {
  patternCheckFailureLogged = false;
}

/**
 * Refuse an accepted module whose patterns, written as property reads, would
 * be refused. A check that fails or stops at a limit changes nothing.
 */
async function assertPatternsAllowed(
  source: string,
  allowedHosts: string[],
  options: HTTPImportValidationOptions,
  parseOptions: SourceParseOptions,
): Promise<void> {
  let analysis: SourceCapabilityAnalysis | null;
  try {
    analysis = await (options.analyze?.analyzePatterns ?? analyzePatterns)(source, parseOptions);
  } catch (error) {
    if (patternCheckFailureLogged) return;
    patternCheckFailureLogged = true;
    // The name only: a message could quote project source.
    logger.warn("API route source analysis could not check a module's patterns", {
      reason: error instanceof Error ? error.name : typeof error,
    });
    return;
  }
  if (analysis === null || analysis.tooComplex === true) return;
  const found = analysis;
  await validateHTTPImports(source, allowedHosts, {
    ...options,
    analyze: Object.assign(() => Promise.resolve(found), {
      analyzePatterns: () => Promise.resolve(null),
    }),
  });
}

/**
 * Validate a handler module's imports, workers and capabilities against the
 * remote-import allow-list, and describe how the loader must execute it.
 *
 * Throws when the module cannot be parsed, imports a host outside the
 * allow-list or a restricted runtime module, starts a worker the allow-list
 * cannot vet, may generate code, or has a dynamic import with a non-literal
 * specifier.
 */
export async function validateHTTPImports(
  source: string,
  allowedHosts: string[],
  options: HTTPImportValidationOptions = {},
): Promise<ValidatedModuleScan> {
  const parseOptions: SourceParseOptions = options.commonJS === undefined
    ? {}
    : { commonJS: options.commonJS };
  const analysis = await (options.analyze ?? analyzeAndFindPatterns)(source, parseOptions);
  if (analysis === null) {
    const failure = await describeSourceParseFailure();
    if (failure === "parser-unavailable") {
      throw toError(createError({
        type: "api",
        message:
          "[API] handler build failed: the capability parser is not installed. Install @veryfront/ext-parser-babel to validate API handlers.",
      }));
    }
    throw createApiImportRejection(
      "[API] handler build failed: Veryfront could not parse this module as TypeScript or JavaScript, so it cannot validate its imports.",
    );
  }

  if (analysis.tooComplex === true) {
    throw createApiImportRejection(
      `[API] handler build failed: ${options.path ?? "The module"} is too complex to check ` +
        `against the remote import allow-list. Split it into smaller modules.`,
    );
  }

  const specifiers = [...analysis.moduleSpecifiers];
  validateModuleSpecifierHosts(specifiers, allowedHosts);
  assertNoRestrictedRuntimeModules(specifiers, options.path);
  const workerViolation = firstWorkerViolation(analysis.workers);
  if (workerViolation !== null) {
    throw createApiImportRejection(
      `[API] handler build failed: ${workerViolationDetail(workerViolation)}.`,
    );
  }
  const acceptsVariableKeys = options.acceptVariableKeys === true &&
    analysis.onlyReadsVariableKeys;
  if (analysis.hasDynamicCodeGeneration && !acceptsVariableKeys) {
    throw createApiImportRejection(dynamicCodeGenerationMessage(analysis, options));
  }
  if (analysis.hasUnconstrainedDynamicImport) {
    throw createApiImportRejection(
      "[API] handler build failed: unconstrained dynamic import cannot be allow-listed statically.",
    );
  }
  if (analysis.hasPatterns !== false) {
    await assertPatternsAllowed(source, allowedHosts, options, parseOptions);
  }

  return {
    specifiers,
    hasUnconstrainedDynamicImport: false,
    // The import edges are exact, so the bundled path is needed only for a
    // dynamic import (which can execute after validation), an `import.meta`
    // read (whose locations the bundling pipeline rewrites and validates), or
    // JSX (whose implicit runtime import only the bundler validates).
    requiresBundling: analysis.hasDynamicImport || analysis.usesImportMeta || analysis.usesJsx,
    localWorkerSpecifiers: analysis.workers.flatMap((worker) =>
      worker.kind === "local" && worker.specifier !== null
        ? [{ specifier: worker.specifier, resolutionBase: worker.resolutionBase }]
        : []
    ),
  };
}
