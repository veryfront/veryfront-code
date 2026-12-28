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
const LAYOUT_EXTENSIONS = ["mdx", "md", "tsx", "jsx", "ts", "js"];
const LAYOUT_FILE = /(?:^|\/)layout\.(?:mdx|md|tsx|jsx|ts|js)$/;
const APP_ROUTER_FILE =
  /(?:^|\/)(?:page|layout|template|loading|error|global-error|not-found|default)\.(?:mdx|md|tsx|jsx|ts|js)$/;
const SNIPPET_FILE = /\.snippet\.mdx$/;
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
 * Collect the imports of an MDX file from its import and export statements.
 * Returns null when only a full compile can tell which imports remain.
 */
function readMdxStatements(source: string): string | null {
  if (IMPORT_EXPRESSION.test(source) || SERVER_ONLY_EXPORTS.some((name) => source.includes(name))) {
    return null;
  }
  const statements: string[] = [];
  let fence: string | null = null;
  let inStatement = false;
  for (const line of source.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence !== null) {
      if (marker?.startsWith(fence)) fence = null;
      continue;
    }
    if (marker && !inStatement) {
      fence = marker;
      continue;
    }
    if (line.trim() === "") inStatement = false;
    else if (/^(?:import|export)\b/.test(line)) inStatement = true;
    if (inStatement) statements.push(line);
  }
  return statements.join("\n");
}

async function compileForBrowser(source: string, path: string): Promise<string> {
  const esbuild = await getEsbuild();
  // The same options as the browser pipeline: they decide which unused imports remain.
  const result = await esbuild.transform(source, {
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
  const encoded = specifier.match(/^\/_veryfront\/fs\/([\w-]+)\.js$/)?.[1];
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
    const prefix = code.slice(entry.s, entry.e).match(COMPUTED_IMPORT_START);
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
  if (audience === "browser") code = await stripServerOnlyExports(code, path);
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

/** Files a computed import can name: those below its fixed folder. */
function resolvePrefix(
  prefix: string,
  importer: string,
  paths: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): string[] {
  const folderEnd = prefix.lastIndexOf("/");
  if (folderEnd < 0) return [];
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
  if (!folder) return [];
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
    const frontmatter = source.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
    return frontmatter.match(/^["']?layout["']?\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#"']+))/m)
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
  const { sources, config, rscEnabled } = input;
  const { paths } = sources;
  const directories = config?.directories;
  await ensureDefaultParserContracts();

  const protectedPaths = new Map<string, boolean>();
  const isProtected = (path: string): boolean => {
    let result = protectedPaths.get(path);
    if (result === undefined) {
      result = classifyBrowserModuleSourcePath(path, { config, rscEnabled }).protectionReason !==
        null;
      protectedPaths.set(path, result);
    }
    return result;
  };

  let complete = true;
  const contents = new Map<string, Promise<string | null>>();
  const read = (path: string): Promise<string | null> => {
    let content = contents.get(path);
    if (!content) {
      content = sources.read(path).catch((error) => {
        complete = false;
        logger.warn("Project file could not be read", {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      contents.set(path, content);
    }
    return content;
  };

  let aliases: ReadonlyMap<string, string> = new Map();
  const denoConfig = paths.has("deno.json") ? await read("deno.json") : null;
  aliases = readReleaseProjectImportAliases(
    new Map(denoConfig === null ? [] : [["deno.json", denoConfig]]),
    config ?? {},
  );

  const browser = new Set<string>();
  const server = new Set<string>();
  let queue: Array<{ path: string; audience: Audience }> = [];
  const add = (path: string, audience: Audience) => {
    if (!paths.has(path)) return;
    if (audience === "server") {
      if (server.has(path) || !SCRIPT_FILE.test(path)) return;
      server.add(path);
    } else {
      if (browser.has(path) || isProtected(path)) return;
      browser.add(path);
      if (!SCRIPT_FILE.test(path)) return;
    }
    queue.push({ path, audience });
  };

  const pages: string[] = [];
  for (const path of paths) {
    const appPath = configuredRoutePath(path, directories, "app");
    if (appPath !== null && APP_ROUTER_FILE.test(appPath)) {
      add(path, rscEnabled ? "server" : "browser");
      pages.push(path);
    } else if (routeForConfiguredPage(path.replace(/\.md$/, ".mdx"), directories) !== null) {
      add(path, "browser");
      pages.push(path);
    } else if (
      SNIPPET_FILE.test(path) ||
      (configuredRoutePath(path, directories, "pages") !== null && LAYOUT_FILE.test(path))
    ) {
      add(path, "browser");
    }
  }

  const appComponent = config?.app;
  if (typeof appComponent === "string") {
    const configured = normalizeLogicalPath(appComponent) ?? "";
    // An absolute path ends with the project-relative one.
    const path = paths.has(configured) ? configured : [...paths]
      .filter((candidate) => configured.endsWith(`/${candidate}`))
      .reduce((longest, candidate) => candidate.length > longest.length ? candidate : longest, "");
    add(path, "browser");
  } else if (appComponent !== false) {
    for (const ext of LAYOUT_EXTENSIONS) add(`components/app.${ext}`, "browser");
  }
  for (const ext of LAYOUT_EXTENSIONS) add(`components/layout.${ext}`, "browser");
  if (typeof config?.layout === "string") {
    for (const path of namedLayoutPaths(config.layout, paths)) add(path, "browser");
  }
  await forEachLimited(pages, async (path) => {
    const source = await read(path);
    const layout = source === null ? null : await readPageLayout(source, path);
    if (layout === null) return;
    for (const layoutPath of namedLayoutPaths(layout, paths)) add(layoutPath, "browser");
  });

  while (queue.length > 0) {
    const batch = queue;
    queue = [];
    await forEachLimited(batch, async ({ path, audience }) => {
      const source = await read(path);
      if (source === null) return;
      if (audience === "server" && hasUseClientDirective(source, path)) {
        add(path, "browser");
        return;
      }
      if (audience === "browser" && hasUseServerDirective(source)) {
        browser.delete(path);
        return;
      }

      let imports: FileImports;
      try {
        imports = await readFileImports(source, path, audience);
      } catch (error) {
        complete = false;
        logger.warn("Imports could not be read", {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      for (const specifier of imports.specifiers) {
        for (const target of resolveImport(specifier, path, paths, aliases)) add(target, audience);
      }
      for (const prefix of imports.prefixes) {
        for (const target of resolvePrefix(prefix, path, paths, aliases)) add(target, audience);
      }
    });
  }

  return { paths: browser, complete };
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
