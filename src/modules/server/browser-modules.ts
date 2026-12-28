/**
 * Lists the project files that pages load in the browser.
 *
 * The walk starts at the files a browser loads by itself (pages, layouts, the
 * app component and client components) and follows the imports of the code the
 * browser receives, so an import that only a removed data function used is not
 * followed.
 *
 * @module modules/server/browser-modules
 */

import type { VeryfrontConfig } from "#veryfront/config";
import { getEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import {
  normalizeLogicalPath,
  normalizeProjectSpecifier,
  readReleaseProjectImportAliases,
  resolveProjectImportAlias,
} from "#veryfront/release-assets/project-imports.ts";
import {
  configuredRoutePath,
  routeForConfiguredPage,
} from "#veryfront/release-assets/route-path.ts";
import {
  hasUseClientDirective,
  hasUseServerDirective,
} from "#veryfront/rendering/rsc/page-island.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";
import {
  ESBUILD_SUPPORTED_FEATURES,
  getLoaderFromPath,
} from "#veryfront/transforms/esm/transform-utils.ts";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import {
  SERVER_ONLY_EXPORTS,
  stripServerOnlyExports,
} from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import {
  isEsbuildSourceDiagnostic,
  isMdxSourceDiagnostic,
  isParserSourceDiagnostic,
} from "#veryfront/transforms/shared/source-diagnostics.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { serverLogger } from "#veryfront/utils";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { registerLRUCache } from "#veryfront/cache";
import { classifyBrowserModuleSourcePath } from "./browser-module-admission.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "./module-limits.ts";
import { listModuleSourceCandidates } from "./module-source-candidates.ts";

const logger = serverLogger.component("browser-modules");

const SCRIPT_FILE = /\.(?:tsx?|jsx?|mjs|mdx)$/;
const IMPORTABLE_FILE = /(?<!\.d)\.(?:tsx?|jsx?|mjs|mdx|json)$/;
/** `new URL("./worker.js", import.meta.url)` */
const IMPORT_META_URL = /\bnew URL\(\s*["'`]([^"'`$\\]+)["'`]\s*,\s*import\.meta\.url/g;
/** The fixed start of `import(`../widgets/${name}.js`)` or `import("../widgets/" + name)`. */
const COMPUTED_IMPORT_START = /^\s*(?:`([^`$\\]*)\$\{|"([^"\\]*)"\s*\+)/;
/** A string that starts like a project path: `./`, `../`, `/` or `@/`. */
const MODULE_PATH_STRING = /(["'`])((?:\.{1,2}|@)?\/[^"'`$\\\n]{1,500})\1/g;
/** `import(`, `import.meta` or either with a comment or space in between. */
const IMPORT_EXPRESSION = /\bimport\s*[(./]/;
const MDX_FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[^\S\n]*(?:\n|$)/;
const FRONTMATTER_LAYOUT = /^["']?layout["']?\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#"']+))/m;
const MDX_STATEMENT = /^(?:import|export)\b/;
const LAYOUT_EXTENSIONS = ["mdx", "md", "tsx", "jsx", "ts", "js"];
const LAYOUT_FILE = /(?:^|\/)layout\.(?:mdx|md|tsx|jsx|ts|js)$/;
const APP_ROUTER_FILE =
  /(?:^|\/)(?:page|layout|template|loading|error|global-error|not-found|default)\.(?:mdx|md|tsx|jsx|ts|js)$/;
const MDX_PROJECT_DIR = "/project";
const READ_CONCURRENCY = 16;
const MAX_CACHED_FILES = 20_000;

export interface BrowserModuleSources {
  /** Every project file, relative to the project root. */
  paths: ReadonlySet<string>;
  /** Read one listed file. */
  read(path: string): Promise<string>;
}

export interface BrowserModuleInput {
  sources: BrowserModuleSources;
  config?: VeryfrontConfig;
  rscEnabled: boolean;
}

export interface BrowserModules {
  paths: ReadonlySet<string>;
  /** False when a file could not be read, so files may be missing from `paths`. */
  complete: boolean;
}

/** What one file imports, before the imports are matched to project files. */
interface FileImports {
  specifiers: readonly string[];
  /** Fixed starts of computed imports, such as `../widgets/`. */
  prefixes: readonly string[];
}

type Audience = "browser" | "server";

const NO_IMPORTS: FileImports = Object.freeze({ specifiers: [], prefixes: [] });
const fileImportsCache = new LRUCache<string, FileImports>({ maxEntries: MAX_CACHED_FILES });
registerLRUCache("browser-module-imports", fileImportsCache);

function isSourceProblem(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (
      isEsbuildSourceDiagnostic(current) || isParserSourceDiagnostic(current) ||
      isMdxSourceDiagnostic(current)
    ) return true;
    if (!(current instanceof Error)) return false;
    if (current.name === "ServerExportStripError") return true;
    current = current.cause;
  }
  return false;
}

/**
 * Take the import and export statements that open an MDX file. Returns null
 * when more may follow, because only a full compile can tell a later statement
 * from a comment, a code block or text.
 */
function readMdxStatements(source: string): string | null {
  if (IMPORT_EXPRESSION.test(source) || SERVER_ONLY_EXPORTS.some((name) => source.includes(name))) {
    return null;
  }
  const lines = source.replace(MDX_FRONTMATTER, "").split(/\r?\n/);
  let end = 0;
  let inStatement = false;
  for (; end < lines.length; end++) {
    if (lines[end]!.trim() === "") inStatement = false;
    else if (MDX_STATEMENT.test(lines[end]!)) inStatement = true;
    else if (!inStatement) break;
  }
  if (lines.slice(end).some((line) => MDX_STATEMENT.test(line))) return null;
  return lines.slice(0, end).join("\n").trim();
}

async function compileForBrowser(source: string, path: string): Promise<string> {
  // The same options as the browser pipeline: they decide which unused imports remain.
  const result = await getEsbuild().transform(source, {
    loader: getLoaderFromPath(path),
    format: "esm",
    target: "es2022",
    supported: ESBUILD_SUPPORTED_FEATURES,
    jsx: "automatic",
    jsxImportSource: "react",
    minify: true,
    treeShaking: true,
    keepNames: true,
    logLevel: "silent",
  });
  return result.code;
}

/** The MDX compiler encodes relative imports as absolute file paths. */
function decodeMdxImport(specifier: string): string {
  const encoded = /^\/_veryfront\/fs\/([\w-]+)\.js$/.exec(specifier)?.[1];
  if (encoded === undefined) return specifier;
  const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const path = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  return path.startsWith(`${MDX_PROJECT_DIR}/`)
    ? `/_vf_modules${path.slice(MDX_PROJECT_DIR.length)}`
    : specifier;
}

async function parseFileImports(code: string, path: string): Promise<FileImports> {
  const specifiers = [...code.matchAll(IMPORT_META_URL)].map((match) => match[1]!);
  const prefixes: string[] = [];
  let hasUnknownImport = false;
  for (const entry of await parseImports(code)) {
    if (entry.n !== undefined) {
      specifiers.push(decodeMdxImport(entry.n));
      continue;
    }
    if (entry.d < 0) continue;
    const prefix = COMPUTED_IMPORT_START.exec(code.slice(entry.s, entry.e));
    const start = prefix?.[1] ?? prefix?.[2] ?? "";
    if (start.includes("/")) prefixes.push(start);
    else hasUnknownImport = true;
  }
  if (hasUnknownImport) {
    // `import(path)` can load the files that this code names in a string.
    for (const match of code.matchAll(MODULE_PATH_STRING)) specifiers.push(match[2]!);
    logger.info("A computed import can only load files that the same file names", { path });
  }
  return { specifiers, prefixes };
}

async function analyzeFile(
  source: string,
  path: string,
  audience: Audience,
): Promise<FileImports> {
  const statements = path.endsWith(".mdx") ? readMdxStatements(source) : null;
  if (statements !== null) {
    if (statements === "") return NO_IMPORTS;
    try {
      return await parseFileImports(await compileForBrowser(statements, path), path);
    } catch {
      // The statements do not stand alone, so compile the whole file.
    }
  }

  let code = source;
  if (path.endsWith(".mdx")) {
    const compiled = await compileContent(
      "production",
      MDX_PROJECT_DIR,
      source,
      undefined,
      `${MDX_PROJECT_DIR}/${path}`,
      "browser",
    );
    code = compiled.compiledCode;
  }
  if (audience === "browser") {
    code = await stripServerOnlyExports(code, path, {
      // As in the browser pipeline: the compiler removes imports that only name types.
      preserveUnownedUnusedImports: /\.tsx?$/.test(path),
    });
  }
  return await parseFileImports(await compileForBrowser(code, path), path);
}

async function readFileImports(
  source: string,
  path: string,
  audience: Audience,
): Promise<FileImports> {
  // The module server refuses a file this large, so nothing is reached through it.
  if (source.length > MAX_SERVABLE_MODULE_SOURCE_BYTES) return NO_IMPORTS;
  const key = `${audience}\0${path}\0${await computeHash(source)}`;
  const cached = fileImportsCache.get(key);
  if (cached) return cached;

  let imports: FileImports;
  try {
    imports = await analyzeFile(source, path, audience);
  } catch (error) {
    if (!isSourceProblem(error)) throw error;
    // The browser cannot load this file either, so nothing is reached through it.
    logger.debug("Skipped the imports of a file that does not compile", { path });
    imports = NO_IMPORTS;
  }
  fileImportsCache.set(key, imports);
  return imports;
}

/** Files one address may be answered with: the named file and the lookup's choice. */
function resolveAddress(address: string, paths: ReadonlySet<string>): string[] {
  const path = normalizeLogicalPath(
    address.replace(/[?#].*$/s, "").replace(/^\/?_vf_modules\//, "").replace(/^\/+/, ""),
  );
  if (!path || path.startsWith("_veryfront/") || path.startsWith("_cross/")) return [];

  const found = new Set<string>();
  if (paths.has(path)) found.add(path);

  // Browsers ask for scripts by their `.js` name.
  const requested = path.endsWith(".json")
    ? path
    : `${path.replace(/\.(?:tsx?|jsx?|mjs|mdx)$/, "")}.js`;
  const { exactPath, groups } = listModuleSourceCandidates(
    requested.replace(/\.js$/, ""),
    requested,
  );
  const match = exactPath !== null && paths.has(exactPath)
    ? exactPath
    : groups.flat().find((candidate) => paths.has(candidate));
  if (match) found.add(match);
  return [...found];
}

function resolveImport(
  specifier: string,
  importer: string,
  paths: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): string[] {
  let mapped: string[] = [];
  const alias = resolveProjectImportAlias(specifier, aliases, new Set(), (address) => {
    mapped = resolveAddress(address, paths);
    return mapped[0] ?? null;
  });
  if (alias.matched) return mapped;
  const address = normalizeProjectSpecifier(specifier, importer);
  return address === null ? [] : resolveAddress(address, paths);
}

/** Files a computed import can name: those below its fixed folder. Null without one. */
function resolvePrefix(
  prefix: string,
  importer: string,
  paths: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): string[] | null {
  const folderEnd = prefix.lastIndexOf("/");
  if (folderEnd < 0) return null;
  const specifier = prefix.slice(0, folderEnd + 1);
  let mapped: string | null = null;
  const alias = resolveProjectImportAlias(specifier, aliases, new Set(), (target) => {
    mapped = target;
    return target;
  });
  const address = alias.matched ? mapped : normalizeProjectSpecifier(specifier, importer);
  const folder = address === null
    ? null
    : normalizeLogicalPath(address.replace(/^\/_vf_modules\//, "").replace(/^\/+/, ""));
  if (!folder) return null;
  const start = `${folder}/${prefix.slice(folderEnd + 1)}`;
  return [...paths].filter((path) => path.startsWith(start) && IMPORTABLE_FILE.test(path));
}

function namedLayoutPaths(name: string, paths: ReadonlySet<string>): string[] {
  const relative = name.replace(/^@components\//, "components/").replace(/^@\//, "");
  const candidates = /\.(?:mdx|md|tsx|jsx|ts|js)$/i.test(relative) ? [relative] : [
    `layouts/${relative}`,
    `components/${relative}Layout`,
    "components/Layout",
  ].flatMap((stem) => LAYOUT_EXTENSIONS.map((ext) => `${stem}.${ext}`));
  return candidates.flatMap((candidate) => {
    const path = normalizeLogicalPath(candidate);
    return path && paths.has(path) ? [path] : [];
  });
}

/** Read the layout a page names in its frontmatter or exports. */
async function readPageLayout(source: string, path: string): Promise<string | null> {
  if (!/\blayout\b/.test(source)) return null;
  if (/\.mdx?$/.test(path)) {
    const frontmatter = MDX_FRONTMATTER.exec(source)?.[1] ?? "";
    return FRONTMATTER_LAYOUT.exec(frontmatter)
      ?.slice(1).find(Boolean) ?? null;
  }
  const { extractTsxLayoutSignal } = await import(
    "#veryfront/rendering/layouts/layout-collector.ts"
  );
  const layout = await extractTsxLayoutSignal(source, path);
  return typeof layout === "string" ? layout : null;
}

/** Collect the project files that pages load in the browser. */
export async function collectBrowserModules(input: BrowserModuleInput): Promise<BrowserModules> {
  await ensureDefaultParserContracts();
  return await new BrowserModuleCollector(input).collect();
}

class BrowserModuleCollector {
  readonly #browser = new Set<string>();
  readonly #server = new Set<string>();
  readonly #contents = new Map<string, Promise<string | null>>();
  readonly #input: BrowserModuleInput;
  readonly #paths: ReadonlySet<string>;
  #aliases: ReadonlyMap<string, string> = new Map();
  #queue: Array<{ path: string; audience: Audience }> = [];
  #complete = true;

  constructor(input: BrowserModuleInput) {
    this.#input = input;
    this.#paths = input.sources.paths;
  }

  async collect(): Promise<BrowserModules> {
    const denoConfig = this.#paths.has("deno.json") ? await this.#read("deno.json") : null;
    this.#aliases = readReleaseProjectImportAliases(
      new Map(denoConfig === null ? [] : [["deno.json", denoConfig]]),
      this.#input.config ?? {},
    );
    const pages = this.#addRouteFiles();
    this.#addAppComponent();
    this.#addSharedLayouts();
    await forEachLimited(pages, (path) => this.#addPageLayout(path));

    while (this.#queue.length > 0) {
      const batch = this.#queue;
      this.#queue = [];
      await forEachLimited(batch, ({ path, audience }) => this.#follow(path, audience));
    }
    return { paths: this.#browser, complete: this.#complete };
  }

  /** Add pages and the files that routes load by name. Returns the pages. */
  #addRouteFiles(): string[] {
    const { config, rscEnabled } = this.#input;
    const directories = config?.directories;
    const pages: string[] = [];
    for (const path of this.#paths) {
      const appPath = configuredRoutePath(path, directories, "app");
      if (appPath !== null && APP_ROUTER_FILE.test(appPath)) {
        this.#add(path, rscEnabled ? "server" : "browser");
        pages.push(path);
        continue;
      }
      if (routeForConfiguredPage(path.replace(/\.md$/, ".mdx"), directories) !== null) {
        this.#add(path, "browser");
        pages.push(path);
        continue;
      }
      const isPagesLayout = LAYOUT_FILE.test(path) &&
        configuredRoutePath(path, directories, "pages") !== null;
      if (isPagesLayout || path.endsWith(".snippet.mdx")) this.#add(path, "browser");
    }
    return pages;
  }

  #addAppComponent(): void {
    const appComponent = this.#input.config?.app;
    if (appComponent === false) return;
    if (typeof appComponent !== "string") {
      for (const ext of LAYOUT_EXTENSIONS) this.#add(`components/app.${ext}`, "browser");
      return;
    }
    const configured = normalizeLogicalPath(appComponent) ?? "";
    // An absolute path ends with the project-relative one.
    const path = this.#paths.has(configured) ? configured : [...this.#paths]
      .filter((candidate) => configured.endsWith(`/${candidate}`))
      .reduce((longest, candidate) => candidate.length > longest.length ? candidate : longest, "");
    this.#add(path, "browser");
  }

  #addSharedLayouts(): void {
    for (const ext of LAYOUT_EXTENSIONS) this.#add(`components/layout.${ext}`, "browser");
    const layout = this.#input.config?.layout;
    if (typeof layout === "string") this.#addNamedLayout(layout);
  }

  #addNamedLayout(name: string): void {
    for (const path of namedLayoutPaths(name, this.#paths)) this.#add(path, "browser");
  }

  async #addPageLayout(path: string): Promise<void> {
    const source = await this.#read(path);
    const layout = source === null ? null : await readPageLayout(source, path);
    if (layout !== null) this.#addNamedLayout(layout);
  }

  #add(path: string, audience: Audience): void {
    if (!this.#paths.has(path)) return;
    const isScript = SCRIPT_FILE.test(path);
    if (audience === "server") {
      if (!isScript || this.#server.has(path)) return;
      this.#server.add(path);
    } else {
      if (this.#browser.has(path) || this.#isProtected(path)) return;
      this.#browser.add(path);
    }
    if (isScript) this.#queue.push({ path, audience });
  }

  #isProtected(path: string): boolean {
    const { config, rscEnabled } = this.#input;
    return classifyBrowserModuleSourcePath(path, { config, rscEnabled }).protectionReason !== null;
  }

  #read(path: string): Promise<string | null> {
    let content = this.#contents.get(path);
    if (!content) {
      content = this.#input.sources.read(path).catch((error) => {
        this.#reportFailure("Project file could not be read", path, error);
        return null;
      });
      this.#contents.set(path, content);
    }
    return content;
  }

  #reportFailure(message: string, path: string, error: unknown): void {
    this.#complete = false;
    logger.warn(message, { path, error: error instanceof Error ? error.message : String(error) });
  }

  /** Add the files that one file imports. */
  async #follow(path: string, audience: Audience): Promise<void> {
    const source = await this.#read(path);
    if (source === null) return;
    if (audience === "server" && hasUseClientDirective(source, path)) {
      this.#add(path, "browser");
      return;
    }
    if (audience === "browser" && hasUseServerDirective(source)) {
      this.#browser.delete(path);
      return;
    }

    let imports: FileImports;
    try {
      imports = await readFileImports(source, path, audience);
    } catch (error) {
      this.#reportFailure("Imports could not be read", path, error);
      return;
    }
    for (const specifier of imports.specifiers) {
      for (const target of resolveImport(specifier, path, this.#paths, this.#aliases)) {
        this.#add(target, audience);
      }
    }
    for (const prefix of imports.prefixes) {
      const targets = resolvePrefix(prefix, path, this.#paths, this.#aliases);
      if (targets === null) {
        logger.info("A computed import does not name a project folder", { path });
      }
      for (const target of targets ?? []) this.#add(target, audience);
    }
  }
}

async function forEachLimited<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, async () => {
      while (next < items.length) await run(items[next++]!);
    }),
  );
}
