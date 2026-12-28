/**
 * Lists the project files that pages load in the browser.
 *
 * The walk starts at the files a browser loads by itself (pages, layouts, the
 * app component and client components) and follows the imports of the code the
 * browser receives, so an import that only a removed data function used is not
 * followed.
 *
 * An import such as `import(props.path)` can load any file. A project with one
 * also gets its loose files: scripts that neither the browser code above nor
 * any server code is known to import.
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
import {
  extractFrontmatter,
  isFrontmatterSyntaxError,
} from "#veryfront/transforms/mdx/compiler/frontmatter-extractor.ts";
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
import { UnservableModuleSourceError } from "./module-source-reader.ts";
import { listModuleSourceCandidates } from "./module-source-candidates.ts";

const logger = serverLogger.component("browser-modules");

/** Plain Markdown is not one: it compiles to a template without project imports. */
const SCRIPT_FILE = /\.(?:tsx?|jsx?|mjs|mdx)$/;
/** Server code can also be in files that no browser address is answered with. */
const SERVER_SCRIPT_FILE = /\.(?:tsx?|jsx?|[cm][jt]s|mdx)$/;
const IMPORTABLE_FILE = /(?<!\.d)\.(?:tsx?|jsx?|mjs|mdx|json)$/;
/** `new URL("./worker.js", import.meta.url)` */
const IMPORT_META_URL = /\bnew URL\(\s*["'`]([^"'`$\\]+)["'`]\s*,\s*import\.meta\.url/g;
/** A module address in a string, such as `<script src="/_vf_modules/lib/start.js">`. */
const MODULE_ADDRESS = /\/_vf_modules\/[^\s"'`$\\<>?#]+/g;
/** The end of any `new URL(path, import.meta.url)`. */
const IMPORT_META_URL_BASE = /,\s*import\.meta\.url\s*,?\s*\)/g;
const IMPORT_META_PATH = /\bimport\.meta\b(?!\.(?:main|env|resolve)\b)/g;
/** `require("./a")` and `import.meta.resolve("./a")`, which only server code can use. */
const REQUIRE_CALL = /(?<![\w$])(?:require|import\.meta\.resolve)\s*\(/g;
const REQUIRE_LITERAL =
  /(?<![\w$])(?:require|import\.meta\.resolve)\s*\(\s*(["'`])([^"'`$\\]+)\1\s*\)/g;
/** The fixed start of `import(`../widgets/${name}.js`)` or `import("../widgets/" + name)`. */
const COMPUTED_IMPORT_START = /^\s*(?:`([^`$\\]*)\$\{|"([^"\\]*)"\s*\+)/;
/** A string that starts like a project path: `./`, `../`, `/` or `@/`. */
const MODULE_PATH_STRING = /(["'`])((?:\.{1,2}|@)?\/[^"'`$\\\n]{1,500})\1/g;
/** `import(`, `import.meta` or either with a comment or space in between. */
const IMPORT_EXPRESSION = /\bimport\s*[(./]/;
const MDX_FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[^\S\n]*(?:\n|$)/;
const MDX_STATEMENT = /^(?:import|export)\b/;
const LAYOUT_EXTENSIONS = ["mdx", "md", "tsx", "jsx", "ts", "js"];
const LAYOUT_FILE = /(?:^|\/)layout\.(?:mdx|md|tsx|jsx|ts|js)$/;
const APP_ROUTER_FILE =
  /(?:^|\/)(?:page|layout|template|loading|error|global-error|not-found|default)\.(?:mdx|md|tsx|jsx|ts|js)$/;
const MDX_PROJECT_DIR = "/project";
/** App Router files that only the server runs. */
const APP_METADATA_FILE =
  /(?:^|\/)(?:sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\d*\.(?:tsx?|jsx?)$/;
/** Tests, configuration, type declarations and MDX are never loose files. */
const NEVER_LOOSE_FILE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__)\/|\.(?:test|spec|config)\.[^/]+$|\.d\.ts$|\.mdx$/;
const READ_CONCURRENCY = 16;
const MAX_CACHED_FILES = 20_000;

export interface BrowserModuleSources {
  /** Every project file, relative to the project root. */
  paths: ReadonlySet<string>;
  /** Read one listed file. Fails with `UnservableModuleSourceError` when it is too large. */
  read(path: string): Promise<string>;
}

export interface BrowserModuleInput {
  sources: BrowserModuleSources;
  config?: VeryfrontConfig;
  rscEnabled: boolean;
  /** The project's last list. Keeps its loose files while a server file does not compile. */
  previous?: BrowserModules;
}

export interface BrowserModules {
  paths: ReadonlySet<string>;
  /** The files in `paths` that are listed only because of a computed import. */
  loose: ReadonlySet<string>;
  /** False when a file could not be read, so files may be missing from `paths`. */
  complete: boolean;
}

/** What one file imports, before the imports are matched to project files. */
interface FileImports {
  specifiers: readonly string[];
  /** Paths in strings and `new URL()` calls. They may name something else than a project file. */
  named: readonly string[];
  /** Browser addresses written in strings. The browser loads them, also from server code. */
  addresses: readonly string[];
  /** Fixed starts of computed imports, such as `../widgets/`. */
  prefixes: readonly string[];
  /** Number of computed imports without any fixed start. */
  unknown: number;
  /** Uses of `import.meta` that can build a path to another file. */
  metaPaths: number;
  /** True when the file does not compile, so what it imports is not known. */
  unread?: boolean;
}

type Audience = "browser" | "server";

const NO_IMPORTS: FileImports = Object.freeze({
  specifiers: [],
  named: [],
  addresses: [],
  prefixes: [],
  unknown: 0,
  metaPaths: 0,
});
const UNREAD_IMPORTS: FileImports = Object.freeze({ ...NO_IMPORTS, unread: true });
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
  if (
    IMPORT_EXPRESSION.test(source) || source.includes("/_vf_modules/") ||
    SERVER_ONLY_EXPORTS.some((name) => source.includes(name))
  ) {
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
    loader: getLoaderFromPath(path.replace(/\.[cm]ts$/, ".ts")),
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

function findModuleAddresses(text: string): string[] {
  // An address that ends in a folder or a variable names no file.
  return [...text.matchAll(MODULE_ADDRESS)]
    .filter(({ 0: address, index }) =>
      !address.endsWith("/") && text[index + address.length] !== "$"
    )
    .map(([address]) => address);
}

async function parseFileImports(code: string, audience: Audience): Promise<FileImports> {
  const specifiers: string[] = [];
  const named = [...code.matchAll(IMPORT_META_URL)].map((match) => match[1]!);
  const prefixes: string[] = [];
  let unknown = Math.max(0, [...code.matchAll(IMPORT_META_URL_BASE)].length - named.length);
  for (const entry of await parseImports(code)) {
    if (entry.n !== undefined) {
      specifiers.push(decodeMdxImport(entry.n));
      continue;
    }
    if (entry.d < 0) continue;
    const prefix = COMPUTED_IMPORT_START.exec(code.slice(entry.s, entry.e));
    const start = prefix?.[1] ?? prefix?.[2] ?? "";
    if (start.includes("/")) prefixes.push(start);
    else unknown++;
  }
  if (audience === "server") {
    const literals = [...code.matchAll(REQUIRE_LITERAL)].map((match) => match[2]!);
    specifiers.push(...literals);
    unknown += [...code.matchAll(REQUIRE_CALL)].length - literals.length;
    if (code.includes("createRequire")) unknown++;
  }
  if (unknown > 0) {
    // `import(path)` often loads the files that this code names in a string.
    for (const match of code.matchAll(MODULE_PATH_STRING)) named.push(match[2]!);
  }
  const metaPaths = [...code.matchAll(IMPORT_META_PATH)].length -
    [...code.matchAll(IMPORT_META_URL)].length;
  return {
    specifiers,
    named,
    addresses: findModuleAddresses(code),
    prefixes,
    unknown,
    metaPaths,
  };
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
      return await parseFileImports(await compileForBrowser(statements, path), audience);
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
  const imports = await parseFileImports(await compileForBrowser(code, path), audience);
  if (!path.endsWith(".mdx")) return imports;
  // The MDX compiler also turns imports in code blocks into addresses.
  const written = new Set(findModuleAddresses(source));
  return { ...imports, addresses: imports.addresses.filter((address) => written.has(address)) };
}

async function readFileImports(
  source: string,
  path: string,
  audience: Audience,
): Promise<FileImports> {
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
    imports = UNREAD_IMPORTS;
  }
  fileImportsCache.set(key, imports);
  return imports;
}

/** Files one address may be answered with: the named file and the lookup's choice. */
function resolveAddress(address: string, paths: ReadonlySet<string>): string[] {
  const name = address.replace(/[?#].*$/s, "").replace(/^\/?_vf_modules\//, "")
    .replace(/^\/+/, "");
  // A name that ends in a slash is a folder, even next to a file with the same name.
  const path = normalizeLogicalPath(/[^/]\/$/.test(name) ? `${name}index` : name);
  if (!path || path.startsWith("_veryfront/") || path.startsWith("_cross/")) return [];

  const found = new Set<string>();
  if (paths.has(path)) found.add(path);

  // Browsers ask for scripts by their `.js` name, except for `.mjs` imports.
  const requested = /\.(?:json|mjs)$/.test(path)
    ? path
    : `${path.replace(/\.(?:tsx?|jsx?|mdx)$/, "")}.js`;
  const { exactPath, groups } = listModuleSourceCandidates(
    requested.replace(/\.m?js$/, ""),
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

const EXTERNAL_ADDRESS = /^(?:(?:https?|npm|node|jsr|data|bun):|\/\/)/i;
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/|$)/i;

/** True for packages and other sites. Project aliases such as `#db` are not external. */
function isExternalSpecifier(specifier: string): boolean {
  return EXTERNAL_ADDRESS.test(specifier) || PACKAGE_NAME.test(specifier);
}

/** Files that hold import aliases for server code. */
const ALIAS_FILE =
  /(?:^|\/)(?:deno\.jsonc?|import_?map\.json|package\.json|[jt]sconfig[^/]*\.json)$/;
/** A dependency's version in package.json. Local folders are not versions. */
const PACKAGE_VERSION = /^(?:npm:|[\^~<>=v\s]*\d|\*|latest$|next$)/;
const FRAMEWORK_PACKAGE = /^(?:veryfront|@veryfront\/.+|react|react-dom)$/;
/** Settings that can declare aliases in files or ways this module does not read. */
const INDIRECT_ALIASES = /"(?:extends|workspaces?|links|references)"\s*:|\\u/;
const ALIAS_ENTRY = /"([^"\n]+)"\s*:\s*(?:\[\s*)?"([^"\n]+)"/g;

interface ServerAlias {
  key: string;
  target: string;
  /** Folder of the file that declares the alias, with a trailing slash. */
  base: string;
}

/** Read every pair that can be an alias, in any section and with or without comments. */
function readServerAliases(source: string, path: string): ServerAlias[] {
  const base = path.slice(0, path.lastIndexOf("/") + 1);
  return [...source.matchAll(ALIAS_ENTRY)].map((match) => ({
    key: match[1]!,
    target: match[2]!,
    base,
  }));
}

/** Apply one alias. Returns null when it does not cover the specifier. */
function applyServerAlias(alias: ServerAlias, specifier: string): string | null {
  const [start, end] = alias.key.split("*") as [string, string?];
  if (end !== undefined) {
    if (!specifier.startsWith(start) || !specifier.endsWith(end)) return null;
    const rest = specifier.slice(start.length, specifier.length - end.length);
    return alias.target.replaceAll("*", () => rest);
  }
  if (specifier === alias.key) return alias.target;
  return alias.key.endsWith("/") && specifier.startsWith(alias.key)
    ? alias.target + specifier.slice(alias.key.length)
    : null;
}

/**
 * Files a computed import can name: those below its fixed folder. Null when it
 * loads project files but has no fixed folder.
 */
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
  const address: string | null = alias.matched
    ? mapped
    : normalizeProjectSpecifier(specifier, importer);
  if (address === null) return isExternalSpecifier(specifier) ? [] : null;
  const folder = normalizeLogicalPath(address.replace(/^\/_vf_modules\//, "").replace(/^\/+/, ""));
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
    try {
      const { layout } = extractFrontmatter(source).frontmatter;
      return typeof layout === "string" ? layout.trim() : null;
    } catch (error) {
      // The page can't be rendered either.
      if (isFrontmatterSyntaxError(error)) return null;
      throw error;
    }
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

interface ServerFiles {
  paths: Set<string>;
  /** Sources that do not compile, so what they import is not known. */
  unread: string[];
  computed: boolean;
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
  /** True when a file was too large to read, so what it imports is not known. */
  #hasUnservableFile = false;
  /** Computed imports that no fixed folder limits, by browser file. */
  readonly #computed = new Map<string, number>();
  /** Imports that name no known file, by browser file. */
  readonly #unresolved = new Map<string, ReadonlySet<string>>();
  #serverAliases: readonly ServerAlias[] = [];
  readonly #serverNames = {
    /** Packages that package.json declares. */
    packages: new Set<string>(),
    /** Names of every folder and file, without extensions. */
    files: new Set<string>(),
    /** Text of every file that can declare aliases. */
    config: "",
    /** Files by the end of their path. */
    matches: new Map<string, readonly string[]>(),
  };
  /** Files that must not be added as loose files. Null while entries are followed. */
  #notLoose: ReadonlySet<string> | null = null;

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
    const entries = this.#queue.map(({ path }) => path);
    await this.#followQueue();

    const linked = new Set(this.#browser);
    if (this.#computed.size > 0) await this.#addLooseFiles(entries);
    const loose = new Set([...this.#browser].filter((path) => !linked.has(path)));
    return { paths: this.#browser, loose, complete: this.#complete };
  }

  async #followQueue(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue;
      this.#queue = [];
      await forEachLimited(batch, ({ path, audience }) => this.#follow(path, audience));
    }
  }

  async #addLooseFiles(entries: readonly string[]): Promise<void> {
    const server = await this.#collectServerFiles(entries);
    let candidates = [...this.#paths].filter((path) =>
      SCRIPT_FILE.test(path) && !NEVER_LOOSE_FILE.test(path)
    );
    if (server.unread.length > 0) {
      const previous = this.#input.previous?.loose;
      if (!previous) logger.warn("A server file does not compile, so computed imports may fail");
      // A broken file may have just started to import a file that was loose before.
      candidates = candidates.filter((path) => {
        const name = path.slice(path.lastIndexOf("/") + 1).replace(SCRIPT_FILE, "");
        return previous?.has(path) && !server.unread.some((source) => source.includes(name));
      });
    }
    if (server.computed || this.#hasUnservableFile || !this.#complete) candidates = [];
    this.#notLoose = server.paths;
    for (const path of candidates) this.#add(path, "browser");
    await this.#followQueue();
    logger.info("Listed files for computed imports", { files: candidates.length });
  }

  /**
   * Collect every file that server code imports, including through data
   * functions. `computed` is true when some of them can't be known.
   */
  async #collectServerFiles(entries: readonly string[]): Promise<ServerFiles> {
    const files: ServerFiles = { paths: new Set(), unread: [], computed: false };
    const scripts = [...this.#paths].filter((path) => SERVER_SCRIPT_FILE.test(path));
    await this.#readServerAliases();

    const roots = new Set<string>();
    await forEachLimited(scripts, async (path) => {
      const source = await this.#read(path);
      if (source === null) return;
      const isServerFile = (this.#isProtected(path) && !path.endsWith(".mdx")) ||
        APP_METADATA_FILE.test(path) || hasUseServerDirective(source);
      if (isServerFile) {
        roots.add(path);
      } else if (SERVER_ONLY_EXPORTS.some((name) => source.includes(name))) {
        const inBrowser = await this.#loadTargets(path, "browser", files, false);
        for (const target of await this.#loadTargets(path, "server", files, false)) {
          if (!inBrowser.has(target)) roots.add(target);
        }
      }
    });
    await this.#walkServerFiles(roots, files, true);
    // The server also renders pages, whose computed imports are the browser's own.
    await this.#walkServerFiles(entries, files, false);
    return files;
  }

  async #walkServerFiles(
    roots: Iterable<string>,
    files: ServerFiles,
    serverOnly: boolean,
  ): Promise<void> {
    const reached = new Set(roots);
    let queue = [...reached];
    while (queue.length > 0) {
      const batch = queue.filter((path) => SERVER_SCRIPT_FILE.test(path));
      queue = [];
      await forEachLimited(batch, async (path) => {
        for (const target of await this.#loadTargets(path, "server", files, serverOnly)) {
          if (reached.has(target)) continue;
          reached.add(target);
          queue.push(target);
        }
      });
    }
    for (const path of reached) files.paths.add(path);
  }

  async #loadTargets(
    path: string,
    audience: Audience,
    files: ServerFiles,
    serverOnly: boolean,
  ): Promise<Set<string>> {
    const source = await this.#read(path);
    const imports = source === null ? null : await this.#readImports(source, path, audience);
    if (source === null || !imports) return new Set();
    const { targets, computed, unresolved } = this.#resolveImports(imports, path);
    if (audience === "browser") return targets;
    if (imports.unread) {
      files.unread.push(source);
      this.#addNamedFiles(source, path, targets);
    }

    const missing = imports.specifiers.filter((specifier) =>
      !this.#addServerTargets(specifier, targets) && unresolved.has(specifier) &&
      !this.#isPackage(specifier)
    );
    // A page may contain the same computed imports as its browser code.
    const known = serverOnly ? undefined : this.#unresolved.get(path);
    const unknown = missing.find((specifier) => !known?.has(specifier));
    const hasUnknownPath = serverOnly
      ? computed + imports.metaPaths > 0
      : computed > (this.#computed.get(path) ?? 0);
    if (hasUnknownPath || unknown !== undefined) {
      files.computed = true;
      logger.warn("Computed imports can only load listed files because of a server file", {
        path,
        specifier: unknown ?? null,
      });
    }
    return targets;
  }

  /** Any string in a file that does not compile may be an import. */
  #addNamedFiles(source: string, path: string, targets: Set<string>): void {
    for (const [, , text] of source.matchAll(/(["'`])([^"'`\n]{1,500})\1/g)) {
      for (const file of resolveImport(text!, path, this.#paths, this.#aliases)) {
        targets.add(file);
      }
      this.#resolveServerAliases(text!, targets);
    }
  }

  /** Add the files a server import can name besides the usual lookup. Returns true for an alias. */
  #addServerTargets(specifier: string, targets: Set<string>): boolean {
    const hasAlias = this.#resolveServerAliases(specifier, targets);
    const isRelative = /^\.{0,2}\//.test(specifier);
    if (!isRelative && specifier.includes("/") && !this.#isPackage(specifier)) {
      const name = specifier.slice(specifier.indexOf("/") + 1);
      for (const file of this.#findByName(name)) targets.add(file);
    }
    return hasAlias;
  }

  async #readServerAliases(): Promise<void> {
    const configured = this.#input.config?.resolve?.importMap;
    const aliases: ServerAlias[] = [
      configured?.imports ?? {},
      ...Object.values(configured?.scopes ?? {}),
    ].flatMap((imports) =>
      Object.entries(imports).map(([key, target]) => ({ key, target, base: "" }))
    );
    const texts: string[] = [];
    const readAliasFile = async (path: string) => {
      const source = await this.#read(path);
      if (source === null) return;
      texts.push(source);
      aliases.push(...readServerAliases(source, path));
      const { packages } = this.#serverNames;
      for (const [, name, version] of source.matchAll(ALIAS_ENTRY)) {
        if (/(?:^|\/)package\.json$/.test(path) && PACKAGE_VERSION.test(version!)) {
          packages.add(name!);
        }
      }
    };
    for (const path of this.#paths) if (ALIAS_FILE.test(path)) await readAliasFile(path);
    // `"importMap": "./maps/server.json"` names one more file.
    const importMaps = aliases.filter(({ key }) => key === "importMap");
    for (const { target, base } of importMaps) {
      const path = normalizeLogicalPath(base + target);
      if (path && this.#paths.has(path)) await readAliasFile(path);
    }
    for (const path of this.#paths) {
      if (path.startsWith("veryfront.config.")) texts.push(await this.#read(path) ?? "");
      for (const name of path.split("/")) this.#serverNames.files.add(name.replace(/\..*$/, ""));
    }
    this.#serverAliases = aliases;
    this.#serverNames.config = texts.join("\n");
  }

  /**
   * Add the files that aliases map a specifier to. An alias can depend on the
   * importing file, so every match counts. Returns false when none is found.
   */
  #resolveServerAliases(specifier: string, targets: Set<string>): boolean {
    let found = false;
    for (const alias of this.#serverAliases) {
      const target = applyServerAlias(alias, specifier);
      if (target === null) continue;
      const path = /^(?:@?\/|_vf_modules\/)/.test(target)
        ? target.replace(/^@/, "")
        : alias.base + target;
      // `baseUrl` can move the target to another folder.
      if (!/^(?:npm|jsr|node|https?|data):/.test(target)) {
        const name = target.replace(/^(?:\.{0,2}\/)+/, "");
        for (const file of this.#findByName(name)) targets.add(file);
      }
      for (const file of resolveAddress(path, this.#paths)) {
        targets.add(file);
        found = true;
      }
    }
    return found;
  }

  /**
   * Every file whose path ends with this one. An alias may stand for a
   * different folder than the one a lookup finds first.
   */
  #findByName(path: string): readonly string[] {
    const name = path.replace(SERVER_SCRIPT_FILE, "");
    if (name === "") return [];
    let files = this.#serverNames.matches.get(name);
    if (!files) {
      files = [...this.#paths].filter((path) => {
        const stem = `/${path.replace(SERVER_SCRIPT_FILE, "")}`;
        return stem.endsWith(`/${name}`) || stem.endsWith(`/${name}/index`);
      });
      this.#serverNames.matches.set(name, files);
    }
    return files;
  }

  /** True when a specifier is known not to name a project file. */
  #isPackage(specifier: string): boolean {
    if (/^(?:(?:https?|npm|node|jsr|data|bun):|\/\/)/.test(specifier)) return true;
    const targets = this.#serverAliases.flatMap((alias) =>
      applyServerAlias(alias, specifier) ?? []
    );
    if (targets.some((target) => /^(?:\.{0,2}\/|@\/|file:)/.test(target))) return false;
    if (targets.some((target) => /^(?:npm|jsr|node|https?):/.test(target))) return true;
    if (!isExternalSpecifier(specifier)) return false;

    const parts = specifier.split("/");
    const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const { packages, files, config } = this.#serverNames;
    if (packages.has(name) || FRAMEWORK_PACKAGE.test(name)) return true;
    // Without a declaration, nothing in the project may hint at an alias or folder.
    return !files.has(parts[0]!.replace(/^@/, "")) && !config.includes(parts[0]!) &&
      !INDIRECT_ALIASES.test(config);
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
    if (this.#notLoose?.has(path)) return;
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
      content = this.#readSource(path);
      this.#contents.set(path, content);
    }
    return content;
  }

  async #readSource(path: string): Promise<string | null> {
    try {
      const source = await this.#input.sources.read(path);
      if (source.length <= MAX_SERVABLE_MODULE_SOURCE_BYTES) return source;
      this.#skipUnservableFile(path);
    } catch (error) {
      if (error instanceof UnservableModuleSourceError) this.#skipUnservableFile(path);
      else this.#reportFailure("Project file could not be read", path, error);
    }
    return null;
  }

  /** The module server refuses this file, so nothing is reached through it. */
  #skipUnservableFile(path: string): void {
    this.#hasUnservableFile = true;
    logger.warn("Skipped a file that is too large or not UTF-8", { path });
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

    const imports = await this.#readImports(source, path, audience);
    if (!imports) return;
    const { targets, computed, unresolved } = this.#resolveImports(imports, path);
    if (audience === "browser") {
      if (computed > 0) this.#computed.set(path, computed);
      if (unresolved.size > 0) this.#unresolved.set(path, unresolved);
    }
    for (const target of targets) this.#add(target, audience);
    for (const address of imports.addresses) {
      for (const target of resolveAddress(address, this.#paths)) this.#add(target, "browser");
    }
  }

  async #readImports(
    source: string,
    path: string,
    audience: Audience,
  ): Promise<FileImports | null> {
    try {
      return await readFileImports(source, path, audience);
    } catch (error) {
      this.#reportFailure("Imports could not be read", path, error);
      return null;
    }
  }

  #resolveImports(
    imports: FileImports,
    path: string,
  ): { targets: Set<string>; computed: number; unresolved: Set<string> } {
    const targets = new Set<string>();
    const unresolved = new Set<string>();
    for (const specifier of imports.specifiers) {
      const files = resolveImport(specifier, path, this.#paths, this.#aliases);
      if (files.length === 0) unresolved.add(specifier);
      for (const file of files) targets.add(file);
    }
    for (const specifier of imports.named) {
      for (const file of resolveImport(specifier, path, this.#paths, this.#aliases)) {
        targets.add(file);
      }
    }
    let computed = imports.unknown;
    for (const prefix of imports.prefixes) {
      const files = resolvePrefix(prefix, path, this.#paths, this.#aliases);
      if (files === null) computed++;
      for (const file of files ?? []) targets.add(file);
    }
    return { targets, computed, unresolved };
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
