/**
 * Lists the project files that pages load in the browser.
 *
 * The walk starts at the files a browser loads by itself (pages, layouts, the
 * app component and client components) and follows the imports of the code the
 * browser receives, so an import that only a removed data function used is not
 * followed.
 *
 * A computed import, such as `import(props.path)`, can load files that are not
 * on the list. A preview with one also lists its loose files: scripts that no
 * server code is known to import.
 *
 * @module modules/server/browser-modules
 */

import { SERVER_MARKER } from "#veryfront/transforms/shared/package-specifier.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { getEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import {
  normalizeLogicalPath,
  normalizeProjectSpecifier,
  readReleaseProjectImportAliases,
  resolveProjectImportAlias,
} from "#veryfront/release-assets/project-imports.ts";
import type { ModuleLinks } from "#veryfront/release-assets/client-module-map.ts";
import {
  configuredRoutePath,
  isPrivateRouteFolder,
  pathBelowRoot,
  routeForConfiguredPage,
} from "#veryfront/release-assets/route-path.ts";
import {
  hasUseClientDirective,
  hasUseServerDirective,
} from "#veryfront/rendering/rsc/page-island.ts";
import { parseMaskedImports } from "#veryfront/transforms/esm/lexer.ts";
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
  stripServerOnlyExportsWhereSupported,
} from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import {
  isEsbuildSourceDiagnostic,
  isMdxSourceDiagnostic,
  isParserSourceDiagnostic,
} from "#veryfront/transforms/shared/source-diagnostics.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { serverLogger } from "#veryfront/utils";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { isAppPageStem } from "#veryfront/utils/route-path-utils.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { registerLRUCache } from "#veryfront/cache";
import { isVeryfrontError, SERVER_ONLY_IN_CLIENT } from "#veryfront/errors";
import { classifyBrowserModuleSourcePath } from "./browser-module-admission.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "./module-limits.ts";
import { inlineConstants, parseCode } from "./module-path-constants.ts";
import { CodeValues, readJsonTexts, type TextSource, toScript } from "./module-path-values.ts";
import { UnservableModuleSourceError } from "./module-source-reader.ts";
import {
  hasComputedCall,
  keepDataFunctions,
  readServerCode,
  type ServerCode,
} from "./server-code.ts";
import { ServerImportNames } from "./server-import-names.ts";
import {
  listModuleSourceCandidates,
  listModuleSourceStems,
  readModuleSourceStem,
} from "./module-source-candidates.ts";

const logger = serverLogger.component("browser-modules");

/** Plain Markdown is not one: it compiles to a template without project imports. */
const SCRIPT_FILE = /\.(?:tsx?|jsx?|mjs|mdx)$/;
/** Only server code can import these without naming the extension. */
const SERVER_ONLY_EXTENSIONS = [".mts", ".cts", ".cjs"];
/** Server code can also import these, and reach client components through them. */
const SERVER_SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|mdx)$/;
const IMPORTABLE_FILE = /(?<!\.d)\.(?:tsx?|jsx?|mjs|mdx|json)$/;
/** Tests, configuration, type declarations and plain Markdown are never browser code. */
export const NEVER_BROWSER_FILE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__)\/|\.(?:test|spec|config)\.[^/]+$|\.d\.ts$|\.md$/;
const TEST_SCRIPT = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** App Router files that only the server runs. */
const APP_METADATA_FILE =
  /(?:^|\/)(?:sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\d*\.(?:tsx?|jsx?)$/;
/** The code before `import.meta.url` in `new URL("./worker.js", import.meta.url)`. */
const NEW_URL_START = /\bnew URL\(\s*(["'`])([^"'`$\\]{1,1000})\1\s*,\s*$/;
/** The code after `import.meta` in `import.meta.resolve("@/lib/worker.js")`. */
const META_RESOLVE = /^\s*\.\s*resolve\b\s*(?:\?\.\s*)?/;
const RESOLVED_PATH = /^\(\s*(["'`])([^"'`$\\]{1,1000})\1\s*[,)]/;
/** A module address in a string, such as `<script src="/_vf_modules/lib/start.js">`. */
const MODULE_ADDRESS = /\/_vf_modules\/[^\s"'`$\\<>?#]*/g;
/** Space and a few short comments between the parts of an import. The limits keep it fast. */
const IMPORT_GAP = String.raw`\s*(?:(?:/\*(?:[^*]|\*(?!/)){0,500}\*/|//[^\n]{0,500}\n)\s*){0,5}`;
/**
 * An import in the text of a script element. The import map of a page holds `@/`, but
 * no aliases or scopes of the project.
 */
const SCRIPT_TEXT_IMPORT = new RegExp(
  String.raw`\b(?:from|import)${IMPORT_GAP}(?:\(${IMPORT_GAP})?\\?(["'\x60])` +
    String.raw`@/([^\s"'\x60$\\<>?#]*)(?:[?#][^\s"'\x60$\\]*)?\\?(?:\1|\$)`,
  "g",
);
/** How many different addresses that code completes are matched exactly. */
const MAX_ADDRESS_PATTERNS = 200;
/** The same for folders in which the module server looks next. */
const MAX_NEXT_FOLDER_PATTERNS = 50;
/** Longer import paths name no project file. */
const MAX_SPECIFIER_LENGTH = 2_000;
/** A script element in HTML text, up to its end tag. */
const HTML_SCRIPT = /<script\b/gi;
const HTML_SCRIPT_END = /<\\?\/script/gi;
/** A compiled script element, up to its properties. */
const JSX_SCRIPT = /["'`]script["'`]\s*,\s*(?=\{)/g;
/** Text of a script in page metadata, or of one that code creates. */
const SCRIPT_TEXT = /\b(?:content|textContent|innerHTML)["']?\s*[:=]\s*/g;
/** A string, up to the end of the text when its quote is not closed, so no part is read twice. */
const STRING_LITERAL = /"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)/gs;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const ASSIGNMENT = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
/** How much is searched for imports when the end of such a text is not found. */
const MAX_UNREAD_SCRIPT_LENGTH = 10_000;
/** The start of a module address without a folder, as in `const root = "/_vf_modules"`. */
const MODULE_ROOT_TEXT = /["'`]\/_vf_modules\/?(?:["'`]|\\?\$\{)/;
const STORED_MODULE_ROOT =
  /(?<![\w$])([A-Za-z_$][\w$]*)\s{0,20}=\s{0,20}["'`]\/_vf_modules\/?["'`]/g;
const MAX_ROOTED_PATHS = 1_000;
/** What starts with a stored root, as in `root + "/lib/a.js"` or `${root}/lib/a.js`. */
const ROOTED_PATH =
  /(?:(?<![\w$.])([A-Za-z_$][\w$]*)\s{0,20}\+\s{0,20}["'`]|`\$\{([A-Za-z_$][\w$]*)\})\/?([^\s"'`$\\<>?#]+)/g;
const TOO_DEEP = /call stack/i;
/** The MDX compiler refuses these files, so the browser cannot load them either. */
const MDX_LIMIT_ERROR = /\bMDX (?:source|document) exceeds \d+ (?:characters|nodes)\b/;
/** Logging the address of a file loads nothing. */
const LOG_CALL = /\bconsole\.\w+\((?:[^()]*,)?\s*$/;
/** The fixed start of `import(`../widgets/${name}.js`)` or `import("../widgets/" + name)`. */
const COMPUTED_IMPORT_START = /^\s*(?:`([^`$\\]*)\$\{|"([^"\\]*)"\s*\+)/;
/** `import(`, `import.meta` or either with a comment or space in between. */
const IMPORT_EXPRESSION = /\bimport\s*[(./]/;
const MDX_FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[^\S\n]*(?:\n|$)/;
const MDX_STATEMENT = /^(?:import|export)\b/;
const LAYOUT_EXTENSIONS = ["mdx", "md", "tsx", "jsx", "ts", "js"];
const LAYOUT_FILE = /(?:^|\/)layout\.(?:mdx|md|tsx|jsx|ts|js)$/;
const APP_ROUTER_FILE =
  /(?:^|\/)(?:page|layout|template|loading|error|global-error|not-found|default)\.(?:mdx|md|tsx|jsx|ts|js)$/;
const MDX_PROJECT_DIR = "/project";

type AppRouterRole = "reserved" | "named" | "shared";

/** Whether the Pages Router opens a file of the app directory. */
function isInPagesDirectory(path: string, config?: VeryfrontConfig): boolean {
  const { app = "app", pages = "pages" } = config?.directories ?? {};
  if (pathBelowRoot(path, pages) === null) return false;
  // A pages directory inside the app directory needs no setting. In one directory for
  // both routers, the files don't tell which router opens them.
  return config?.router === "pages" || Boolean(pathBelowRoot(pages, app));
}

/**
 * How the App Router uses a file: `reserved` for `page.tsx`, `layout.tsx` and the like,
 * `named` for a page such as `app/about.tsx` or `app/about/index.tsx`, and `shared` for
 * such a file when it is also in the directory of the Pages Router. Null for files
 * outside the app directory and for files that it doesn't open there.
 */
export function getAppRouterRole(path: string, config?: VeryfrontConfig): AppRouterRole | null {
  const appPath = configuredRoutePath(path, config?.directories, "app");
  if (appPath === null || appPath.split("/").slice(0, -1).some(isPrivateRouteFolder)) return null;
  if (APP_ROUTER_FILE.test(appPath)) return "reserved";
  const extension = /\.(?:mdx?|[jt]sx?)$/.exec(appPath)?.[0];
  if (extension === undefined || NEVER_BROWSER_FILE.test(appPath.replace(/\.md$/, ".mdx"))) {
    return null;
  }
  if (!isAppPageStem(appPath.slice("app/".length, -extension.length))) return null;
  return isInPagesDirectory(path, config) ? "shared" : "named";
}

/** Whether a file can be a page, whatever its name. Every page has a default export. */
function canBePage(path: string, source: string): boolean {
  return path.endsWith(".mdx") || /\b(?:default|exports)\b/.test(source);
}

/** Whether a script has no markup. In the app directory, such files are often helpers. */
export function isPlainScript(path: string): boolean {
  return /\.[jt]s$/.test(path);
}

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
  /**
   * What makes loose files part of the list: a computed import, or also an address
   * that code completes without a fixed folder. Releases have no loose files.
   */
  looseFilesFor?: "imports" | "addresses";
  /** True for a hosted release, which looks files up in its own folder order. */
  hostedRelease?: boolean;
  /** Keeps checks that did not finish apart, so that no project waits for another. */
  projectId?: string;
  /** Also collect `addressed`, `links` and `findFile`, for pages that list only their own files. */
  withPageFiles?: boolean;
  /** The project's last list. Keeps its loose files while a server file does not compile. */
  previous?: BrowserModules;
}

export interface BrowserModules {
  paths: ReadonlySet<string>;
  /** The files in `paths` that are listed only because code can name any file. */
  loose: ReadonlySet<string>;
  /** The files that project code names by a module address. Empty without `withPageFiles`. */
  addressed: ReadonlySet<string>;
  /** What each file imports. Empty without `withPageFiles`. */
  links: ModuleLinks;
  /** The file that the module server sends for an address. */
  findFile: (address: string) => string | undefined;
  /** The files that the bundle of a loose file may contain. */
  bundleable: ReadonlySet<string>;
  /** False when a file could not be read, so files may be missing from `paths`. */
  complete: boolean;
  /** True when the check of a file did not finish. A later list can hold what it imports. */
  provisional: boolean;
  /** True when a file's own code imports `veryfront/mdx`, and so can provide components to MDX. */
  usesMdxProvider: boolean;
}

/** What one file imports, before the imports are matched to project files. */
interface FileImports {
  specifiers: readonly string[];
  /** Paths in strings and `new URL()` calls. They may name something else than a project file. */
  named: readonly string[];
  /**
   * Browser addresses written in strings, and what script elements import. The
   * browser loads them, also from server code.
   */
  addresses: readonly string[];
  /** Such addresses that code completes. `COMPUTED_PART` stands for each part it adds. */
  addressPatterns: readonly string[];
  /** Fixed starts of computed imports, such as `../widgets/`. */
  prefixes: readonly string[];
  /** Number of computed imports without any fixed start. */
  unknown: number;
  /** What only server code can load. */
  server?: ServerCode;
  /** True when the file does not compile, so what it imports is not known. */
  unread?: boolean;
  /** Addresses with the texts of constants. In browser code also with those that calls pass. */
  passed: Addresses;
  /** Addresses that code puts together from paths in the same file. */
  completed: readonly string[];
  /** Paths in the same file that a computed import can load. */
  importPaths: readonly string[];
  /** Imported values that a script uses as its text. */
  textSources: readonly TextSource[];
  /** Addresses that only the data functions of a page name. */
  data?: DataAddresses;
}

type DataAddresses = Pick<FileImports, "addresses" | "addressPatterns" | "passed">;
type PathFilter = (path: string) => boolean;
type Audience = "browser" | "server";
/** What a file is read as: `data` stands for its data functions and what they use. */
type Reading = Audience | "data";

/** Folders that only an address with the folder written in it can open. */
const WRITTEN_ONLY_FOLDER = /(?:^|\/)(?:server|middleware|_private)\//i;
const isOpenFolder: PathFilter = (path) => !WRITTEN_ONLY_FOLDER.test(path);

const NO_ADDRESSES: Addresses = Object.freeze({ addresses: [], addressPatterns: [] });
const NO_IMPORTS: FileImports = Object.freeze({
  specifiers: [],
  named: [],
  addresses: [],
  addressPatterns: [],
  prefixes: [],
  unknown: 0,
  passed: NO_ADDRESSES,
  completed: [],
  importPaths: [],
  textSources: [],
});
const UNREAD_IMPORTS: FileImports = Object.freeze({ ...NO_IMPORTS, unread: true });
const fileImportsCache = new LRUCache<string, FileImports>({ maxEntries: MAX_CACHED_FILES });
registerLRUCache("browser-module-imports", fileImportsCache);

/** How soon a file is read again after its check did not finish. */
export const UNCHECKED_FILE_RETRY_MS = 60_000;
/** Files whose check did not finish, with the time of the last attempt. */
const uncheckedFiles = new LRUCache<string, number>({ maxEntries: MAX_CACHED_FILES });
registerLRUCache("browser-module-unchecked-files", uncheckedFiles);

/** The check of a very large file did not finish, which says nothing about its source. */
class UncheckedFileError extends Error {}

function isUncheckedFile(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    if (current.name === "SourceCheckError") return !isEsbuildSourceDiagnostic(current);
    current = current.cause;
  }
  return false;
}

/** The data functions of a file cannot be taken out of its code. */
function isInseparableCode(error: Error): boolean {
  return error.name === "ServerExportStripError" ||
    (isVeryfrontError(error) && error.slug === SERVER_ONLY_IN_CLIENT.slug);
}

/** The browser cannot load the code either, as other errors than a syntax error say. */
function isUnloadableCode(error: Error): boolean {
  return isInseparableCode(error) ||
    // Code nested too deeply for the module lexer, which reports a position, or the parser.
    typeof (error as { idx?: unknown }).idx === "number" ||
    (error instanceof RangeError && TOO_DEEP.test(error.message)) ||
    MDX_LIMIT_ERROR.test(error.message);
}

function isSourceProblem(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (
      isEsbuildSourceDiagnostic(current) || isParserSourceDiagnostic(current) ||
      isMdxSourceDiagnostic(current)
    ) return true;
    if (!(current instanceof Error)) return false;
    if (isUnloadableCode(current)) return true;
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
    /<script\b/i.test(source) ||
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

/** Remove code blocks, whose content is only shown. */
function removeMdxCodeBlocks(source: string): string {
  let fence: string | null = null;
  const lines: string[] = [];
  for (const line of source.split("\n")) {
    const mark = /^\s*(`{3,}(?![^`]*`)|~{3,})/.exec(line)?.[1];
    if (fence === null && !mark) lines.push(line);
    else if (fence === null) fence = mark!;
    else if (mark?.startsWith(fence)) fence = null;
  }
  return lines.join("\n");
}

async function compileForBrowser(
  source: string,
  path: string,
  keepNames = true,
  output: { charset?: "utf8"; legalComments?: "none" } = {},
): Promise<string> {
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
    keepNames,
    ...output,
    logLevel: "silent",
  });
  return result.code;
}

/** Stands for any file, when code completes an address in a way that is not read. */
const isAnyFile = (pattern: string) => pattern === MODULE_ROOT + COMPUTED_PART;

/**
 * Find such addresses in a file. A comment that only names the folder opens nothing, so
 * that is read from compiled code, which has no comments but can join an address with other text.
 */
async function readOtherAddresses(source: string, path: string): Promise<Addresses> {
  const found = findOtherAddresses(source);
  if (!found.addressPatterns.some(isAnyFile) || /\.(?:mdx?|json)$/.test(path)) return found;
  try {
    const code = await compileForBrowser(source, path, true, {
      charset: "utf8",
      legalComments: "none",
    });
    const addressPatterns = found.addressPatterns.filter((pattern) => !isAnyFile(pattern));
    // The compiler can complete the address, or leave it open when code really does.
    return joinAddresses(
      { ...found, addressPatterns },
      findOtherAddresses(code, COMPILED_ADDRESS_START),
    );
  } catch {
    return found;
  }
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

const MODULE_ROOT = "/_vf_modules/";
/** What stands before a module address, with any folders that lead to it. */
const ADDRESS_START = /(["'`=(])((?:\.{0,2}\/)*)(?=_vf_modules\/)/g;
/** The same in compiled code, where joined texts can put anything before an address. */
const COMPILED_ADDRESS_START =
  /(["'`]|(?<![/"'`])(?=_vf_modules\/))((?:\.{0,2}\/)*)(?=_vf_modules\/)/g;
const ADDRESS_TEXT: Record<string, RegExp> = {
  '"': /[^\s"$\\<>?#]*/y,
  "'": /[^\s'$\\<>?#]*/y,
  "`": /[^\s`$\\<>?#]*/y,
};
const TEXT_UP_TO_ANY_QUOTE = /[^\s"'`$\\<>?#]*/y;
/** Ends where another address starts, so that a text with many of them is read once. */
const UNQUOTED_ADDRESS_TEXT = /_vf_modules\/(?:(?!_vf_modules\/)[^\s"'`$\\<>?#)])*/y;
/** The same up to any quote, for a name with such a character in it. Long texts stay cheap. */
const MAX_UNQUOTED_LENGTH = 300;
const SHORT_TEXT_UP_TO_ANY_QUOTE = new RegExp(
  `[^\\s"'\`$\\\\<>?#]{0,${MAX_UNQUOTED_LENGTH}}`,
  "y",
);

/**
 * Find the addresses that `findModuleAddresses` does not read whole: those without a leading
 * slash, as in `<script src="_vf_modules/a.js">`, and those with a quote in a file name.
 */
function findOtherAddresses(text: string, addressStart = ADDRESS_START): Addresses {
  if (!text.includes("_vf_modules/")) return NO_ADDRESSES;
  const found: [address: string, end: number][] = [];
  for (const { 0: start, 1: quote, 2: folders, index } of text.matchAll(addressStart)) {
    const from = index + start.length;
    const read = (pattern: RegExp) => {
      pattern.lastIndex = from;
      return pattern.exec(text)?.[0] ?? "";
    };
    // Another quote can belong to the name or end the text, as in `'<a href="_vf_modules/' + name`.
    const quoted = ADDRESS_TEXT[quote!];
    const upToAnyQuote = read(quoted ? TEXT_UP_TO_ANY_QUOTE : UNQUOTED_ADDRESS_TEXT);
    const whole = read(quoted ?? SHORT_TEXT_UP_TO_ANY_QUOTE);
    const addresses = folders === "/" ? [] : [upToAnyQuote];
    const isCut = !quoted && whole.length === MAX_UNQUOTED_LENGTH;
    if (whole !== upToAnyQuote && !isCut) addresses.push(whole);
    for (const address of addresses) found.push([`/${address}`, from + address.length]);
  }
  return sortAddresses(text, found);
}

/** Write an address as the module server reads it, which leaves out `@/` and a repeated root. */
function plainAddress(address: string): { address: string; isAliased: boolean } {
  const pattern = address.replace(/[?#].*$/s, "");
  const nameStart = fixedStart(pattern).lastIndexOf("/") + 1;
  const folder = normalizeLogicalPath(
    pattern.slice(0, nameStart).replace(/^\/?_vf_modules\//, ""),
  );
  const path = (folder === null ? "" : `${folder}/`) + pattern.slice(nameStart);
  const plain = path.replace(/^_vf_modules\//, "").replace(/^@(?:\/|$)/, "");
  return {
    address: MODULE_ROOT + plain.replace(/\.js$/i, ".js"),
    isAliased: /^(?:_vf_modules\/)?@\//.test(path),
  };
}
/** How many named addresses are looked up before other work gets its turn. */
const NAMED_PER_TURN = 1_000;
const LAST_EXTENSION = /\.[^./]+$/;
/** A path that `import()` reads as a project file. */
const IMPORT_PATH = /^(?:\.{1,2}|@|\/_vf_modules)\//;
/** How many completed addresses of a project are looked up. */
const MAX_COMPLETED_ADDRESSES = 50_000;
/** How many imported texts of a project are followed, and how deep in their values. */
const MAX_TEXT_SOURCES = 1_000;
const MAX_TEXT_PATH = 20;
/** Code that puts addresses or scripts together. */
const USES_VALUES = /_vf_modules|["'`<]script\b|\bscripts\b/;
const COMPLETE_ADDRESS = /\.(?:m?js|jsx|tsx?|mdx?|json|css)$/;
/** Stands for a part of an address that is only known when the code runs. */
const COMPUTED_PART = "\0";
/** Stands for the rest of an address when the code that completes it is not read. */
const UNREAD_REST = "\x01";
/** What follows the fixed start in `"/_vf_modules/lib/" + name` or a template. */
const ADDRESS_IS_JOINED = /^(?:\\?\$|["'`]\s{0,20}\+)/;
/** How much of the code that completes an address is read. */
const MAX_JOINED_LENGTH = 1_000;
/** A plain value in a template, such as `${item.name}`. */
const TEMPLATE_NAME = /^\$\{[\w.]+\}/;
const TEMPLATE_TEXT = /^[^\s"'`$\\<>?#]*/;
const JOIN = /^\s{0,20}\+\s{0,20}/;
const QUOTED_TEXT = /^(["'`])([^\s"'`$\\<>?#]*)/;
/** A method or property changes the text before it, as in `"Tabs".toLowerCase()`. */
const MEMBER_ACCESS = /^\s{0,20}(?:\?\.|[.[])/;

/** The end of the value that starts `code`, such as `names[0].trim()`. Null when it is not found. */
function findValueEnd(code: string): number | null {
  let depth = 0;
  let quote = "";
  const tokens = /\\.|["'`()[\]{}+,;:<>=|&/]|\?(?!\.)|\n(?!\s*[+.?])/gs;
  for (const { 0: token, index } of code.matchAll(tokens)) {
    if (token.startsWith("\\")) continue;
    if (quote) {
      if (token === quote) quote = "";
    } else if (token === "/") return null; // It can start a regular expression.
    else if (/["'`]/.test(token)) quote = token;
    else if (/[([{]/.test(token)) depth++;
    else if (depth === 0) return index;
    else if (/[)\]}]/.test(token)) depth--;
  }
  return null;
}

const REG_EXP = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//y;

/** Read what a `/` starts. Null when it can hold a quote or brace that is plain text. */
function readSlash(code: string, start: number): string | null {
  // After a value, it divides.
  if (/[\w$)\]]$/.test(code.slice(Math.max(0, start - 20), start).trimEnd())) {
    return /^\/[/*]/.test(code.slice(start, start + 2)) ? null : "/";
  }
  REG_EXP.lastIndex = start;
  const literal = REG_EXP.exec(code)?.[0] ?? null;
  // Braces in pairs, as in `x{2}` and `\p{L}`, close themselves.
  const text = literal?.replace(/\\./g, "").replace(/\{[^{}"'`]*\}/g, "") ?? "";
  return /["'`{}]/.test(text) ? null : literal;
}

/** Whether a regular expression or a comment in code can hold a quote or brace. */
function hasPlainQuotes(code: string): boolean {
  const tokens = /\\.|["'`/]/gs;
  let quote = "";
  for (let match = tokens.exec(code); match; match = tokens.exec(code)) {
    const { 0: token, index } = match;
    if (quote) {
      if (token === quote) quote = "";
    } else if (token === "/") {
      const text = readSlash(code, index);
      if (text === null) return true;
      tokens.lastIndex = index + text.length;
    } else if (!token.startsWith("\\")) quote = token;
  }
  return false;
}

/**
 * Read what a template adds to an address, such as `${name}.js`. Null when a method
 * changes the template.
 */
function readTemplateEnd(code: string): string | null {
  let end = "";
  let rest = code;
  while (rest.startsWith("${")) {
    const name = TEMPLATE_NAME.exec(rest);
    const close = name ? name[0].length - 1 : findObjectEnd(rest, 1);
    if (close === 1 || (!name && hasPlainQuotes(rest.slice(2, close)))) return end + UNREAD_REST;
    const text = TEMPLATE_TEXT.exec(rest.slice(close + 1))![0];
    end += COMPUTED_PART + text;
    rest = rest.slice(close + 1 + text.length);
  }
  if (rest.startsWith("`")) {
    if (MEMBER_ACCESS.test(rest.slice(1))) return null;
    end += readJoinedEnd(rest.slice(1));
  }
  return end || COMPUTED_PART;
}

interface JoinedText {
  text: string;
  rest: string;
  /** False when the string goes on with something that is not part of an address name. */
  isClosed: boolean;
}

/** Read a string that is joined as it is. Null for other values. */
function readJoinedText(code: string): JoinedText | null {
  const match = QUOTED_TEXT.exec(code);
  if (!match) return null;
  const text = match[2]!;
  const rest = code.slice(match[0].length);
  if (!rest.startsWith(match[1]!)) return { text, rest, isClosed: false };
  const after = rest.slice(1);
  return MEMBER_ACCESS.test(after) ? null : { text, rest: after, isClosed: true };
}

/** Read the end of an address in a string that goes on after its fixed text. */
function readOpenText({ text, rest }: JoinedText): string {
  if (rest.startsWith("${")) {
    const template = readTemplateEnd(rest);
    return template === null ? UNREAD_REST : text + template;
  }
  // An address ends at a query, a space, a quote or a tag.
  return text + (/^[?#\s"'`<>]/.test(rest) ? "" : UNREAD_REST);
}

/** Read what `+` adds to an address, such as `+ name + ".js"`. */
function readJoinedEnd(code: string): string {
  let end = "";
  let rest = code;
  for (let join = JOIN.exec(rest); join; join = JOIN.exec(rest)) {
    rest = rest.slice(join[0].length);
    const text = readJoinedText(rest);
    if (text) {
      if (!text.isClosed) return end + readOpenText(text);
      end += text.text;
      rest = text.rest;
      continue;
    }
    const valueEnd = findValueEnd(rest);
    if (valueEnd === null) return end + UNREAD_REST;
    end += COMPUTED_PART;
    rest = rest.slice(valueEnd);
  }
  return end;
}

type Addresses = Pick<FileImports, "addresses" | "addressPatterns">;

/** Tell addresses of files from those that code completes. `end` is the position after each. */
function sortAddresses(
  code: string,
  found: readonly (readonly [address: string, end: number])[],
): { addresses: string[]; addressPatterns: string[] } {
  const addresses: string[] = [];
  const addressPatterns: string[] = [];
  for (const [address, end] of found) {
    if (COMPLETE_ADDRESS.test(address)) {
      addresses.push(address);
    } else if (ADDRESS_IS_JOINED.test(code.slice(end, end + 30))) {
      const isWhole = end + MAX_JOINED_LENGTH >= code.length;
      const rest = code.slice(end, end + MAX_JOINED_LENGTH).replace(/\\(["'`$])/g, "$1") +
        (isWhole ? ";" : "");
      const added = rest.startsWith("$") ? readTemplateEnd(rest) : readJoinedEnd(rest.slice(1));
      addressPatterns.push(address + (added ?? UNREAD_REST));
    } else if (address.endsWith("/")) {
      // Code completes it in a way that is not read, so it can be any file.
      addressPatterns.push(MODULE_ROOT + COMPUTED_PART);
    } else {
      addresses.push(address);
    }
  }
  return { addresses, addressPatterns };
}

function findModuleAddresses(text: string): Addresses {
  const found = [...text.matchAll(MODULE_ADDRESS)]
    .map(({ 0: address, index }) => [address, index + address.length] as const);
  if (!MODULE_ROOT_TEXT.test(text)) return sortAddresses(text, found);
  const roots = new Set(Array.from(text.matchAll(STORED_MODULE_ROOT), (match) => match[1]));
  if (roots.size > 0) {
    let count = 0;
    for (const match of text.matchAll(ROOTED_PATH)) {
      if (!roots.has(match[1] ?? match[2])) continue;
      if (++count > MAX_ROOTED_PATHS) break;
      found.push([MODULE_ROOT + match[3], match.index + match[0].length]);
    }
  }
  const addresses = sortAddresses(text, found);
  // Code can also add a path that is not read, so it can be any file.
  addresses.addressPatterns.push(MODULE_ROOT + COMPUTED_PART);
  return addresses;
}

function joinAddresses(a: Addresses, b: Addresses): Addresses {
  return {
    addresses: [...a.addresses, ...b.addresses],
    addressPatterns: [...a.addressPatterns, ...b.addressPatterns],
  };
}

function fixedStart(pattern: string): string {
  return pattern.split(COMPUTED_PART, 1)[0]!.split(UNREAD_REST, 1)[0]!;
}

type Range = readonly [start: number, end: number];

/** The end of the object literal that starts at `start`. */
function findObjectEnd(code: string, start: number): number {
  let depth = 0;
  let quote = "";
  // Escaped characters match as a pair, so an escaped quote is skipped.
  for (const { 0: token, index } of code.slice(start).matchAll(/\\.|["'`{}]/gs)) {
    if (quote) {
      if (token === quote) quote = "";
    } else if (/["'`]/.test(token)) quote = token;
    else if (token === "{") depth++;
    else if (token === "}" && --depth === 0) return start + index;
  }
  return start;
}

/** Find the values that follow each match of a pattern. */
function findValues(code: string, pattern: RegExp, accepts?: (name: string) => boolean): Range[] {
  const values: Range[] = [];
  let searched = 0;
  let isReadable = true;
  for (const { 0: match, 1: name, index } of code.matchAll(pattern)) {
    if (index < searched || (accepts && !accepts(name!))) continue;
    const start = index + match.length;
    // One value without an end is enough to know that later ones cannot be read whole either.
    let end = isReadable ? findExpressionEnd(code, start) : null;
    if (end === null) {
      isReadable = false;
      end = Math.min(code.length, start + MAX_UNREAD_SCRIPT_LENGTH);
    }
    values.push([start, end]);
    searched = end;
  }
  return values;
}

/** Find the values of the names that scripts use, as in `const start = "..."`. */
function findNamedValues(code: string, scripts: readonly Range[]): Range[] {
  const names = new Set<string>();
  for (const [start, end] of scripts) {
    const used = code.slice(start, end).replace(STRING_LITERAL, " ").match(IDENTIFIER) ?? [];
    for (const name of used) names.add(name);
  }
  return names.size === 0 ? [] : findValues(code, ASSIGNMENT, (name) => names.has(name));
}

/** The end of the value that starts at `start`. Null when a quote or bracket is not closed. */
function findExpressionEnd(code: string, start: number): number | null {
  let depth = 0;
  let quote = "";
  // Escaped characters match as a pair, so an escaped quote is skipped.
  for (const { 0: token, index } of code.slice(start).matchAll(/\\.|["'`()[\]{},;]/gs)) {
    if (quote) {
      if (token === quote) quote = "";
    } else if (/["'`]/.test(token)) quote = token;
    else if (/[([{]/.test(token)) depth++;
    else if (/[)\]}]/.test(token)) {
      if (depth-- === 0) return start + index;
    } else if (depth === 0 && /[,;]/.test(token)) return start + index;
  }
  return null;
}

/** Find the text of script elements in HTML strings, compiled JSX and page metadata. */
function findScripts(code: string): Range[] {
  const scripts: Range[] = [];
  // Each part of the code is searched once: an element without an end is the last one.
  let searched = 0;
  for (const { index } of code.matchAll(HTML_SCRIPT)) {
    if (index < searched) continue;
    HTML_SCRIPT_END.lastIndex = index;
    const end = HTML_SCRIPT_END.exec(code)?.index;
    if (end === undefined) break;
    scripts.push([index, end]);
    searched = end;
  }
  searched = 0;
  for (const { 0: match, index } of code.matchAll(JSX_SCRIPT)) {
    if (index < searched) continue;
    const start = index + match.length;
    const end = findObjectEnd(code, start);
    if (end === start) break;
    scripts.push([start, end]);
    searched = end;
  }
  if (/\bscripts\b|["'`]script["'`]/.test(code)) scripts.push(...findValues(code, SCRIPT_TEXT));
  return [...scripts, ...findNamedValues(code, scripts)];
}

/** Check positions against ranges. Positions must be given in increasing order. */
function createRangeCheck(ranges: readonly Range[]): (index: number) => boolean {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let next = 0;
  let reach = -1;
  return (index) => {
    while (next < sorted.length && sorted[next]![0] <= index) {
      reach = Math.max(reach, sorted[next++]![1]);
    }
    return index < reach;
  };
}

/** Find what the text of script elements imports, such as `import "@/lib/start.js"`. */
function findScriptTextImports(code: string, statements: readonly Range[]): Addresses {
  const scripts = findScripts(code);
  if (scripts.length === 0) return sortAddresses(code, []);
  const isInScript = createRangeCheck(scripts);
  const isInStatement = createRangeCheck(statements);
  const found = [...code.matchAll(SCRIPT_TEXT_IMPORT)]
    .filter(({ index }) => {
      const isStatement = isInStatement(index);
      return isInScript(index) && !isStatement;
    })
    .map((match) => [MODULE_ROOT + match[2], match.index + match[0].length - 1] as const);
  return sortAddresses(code, found);
}

/**
 * Read the path of a `new URL(path, import.meta.url)`. Null when it is computed,
 * and undefined for other uses of `import.meta`.
 */
function readMetaUrlPath(code: string, start: number, end: number): string | null | undefined {
  if (!/^\s*\.\s*url\s*,?\s*\)/.test(code.slice(end, end + 100))) return undefined;
  const before = code.slice(Math.max(0, start - 1100), start);
  if (LOG_CALL.test(before)) return undefined;
  return NEW_URL_START.exec(before)?.[2] ?? (/,\s*$/.test(before) ? null : undefined);
}

/** The fixed start of a computed path. Empty unless it names a folder. */
function readComputedStart(code: string, unmask: (text: string) => string): string {
  const match = COMPUTED_IMPORT_START.exec(code);
  const masked = match?.[1] ?? match?.[2];
  const start = masked ? unmask(masked) : "";
  return start.includes("/") ? start : "";
}

/** Read what an `import.meta` loads. Null when it loads nothing. */
function readMetaImport(
  code: string,
  start: number,
  end: number,
  unmask: (text: string) => string,
): { path?: string; computedStart?: string } | null {
  const after = code.slice(end, end + 1_200);
  const resolve = META_RESOLVE.exec(after);
  if (resolve) {
    const call = after.slice(resolve[0].length);
    const path = RESOLVED_PATH.exec(call)?.[2];
    // A masked path belongs to another site and names no project file.
    return path ? { path } : { computedStart: readComputedStart(call.slice(1), unmask) };
  }
  const path = readMetaUrlPath(code, start, end);
  if (path === undefined) return null;
  return path === null ? { computedStart: "" } : { path };
}

/**
 * Find what a file imports and which module addresses it names. For server code
 * that is only what stands in the code itself, with constants in their place.
 */
async function parseFileImports(source: string, audience: Audience): Promise<FileImports> {
  // Every position below belongs to the masked code.
  const { masked: code, imports, unmask } = await parseMaskedImports(source);
  const specifiers: string[] = [];
  const named: string[] = [];
  const prefixes: string[] = [];
  const statements: Range[] = [];
  let unknown = 0;
  const addComputed = (start: string) => {
    if (start) prefixes.push(start);
    else unknown++;
  };
  for (const entry of imports) {
    statements.push([entry.ss, entry.se]);
    if (entry.d === -2) {
      const meta = readMetaImport(code, entry.ss, entry.se, unmask);
      if (meta?.path) named.push(meta.path);
      else if (meta) addComputed(meta.computedStart ?? "");
      continue;
    }
    if (entry.n !== undefined) {
      specifiers.push(decodeMdxImport(unmask(entry.n)));
      continue;
    }
    addComputed(readComputedStart(code.slice(entry.s, entry.e), unmask));
  }
  const found = joinAddresses(
    findModuleAddresses(source),
    findScriptTextImports(code, statements),
  );
  const findAddresses = (texts: readonly string[]) =>
    findModuleAddresses(texts.map((text) => `${text};`).join("\n"));
  const isBrowser = audience === "browser";
  const usesValues = isBrowser
    ? unknown > 0 || USES_VALUES.test(source)
    : source.includes("/_vf_modules");
  const program = usesValues ? await parseCode(source) : null;
  const inlined = program ? findAddresses(inlineConstants(program, source)) : NO_ADDRESSES;
  const written = { specifiers, named, prefixes, unknown, ...found, passed: inlined };
  const values = program && isBrowser ? CodeValues.from(program, source) : null;
  if (!values) return { ...NO_IMPORTS, ...written };
  const { scripts, passed, ...paths } = values.readModulePaths();
  return {
    ...written,
    ...joinAddresses(written, findScriptTextImports(scripts.join("\n"), [])),
    passed: joinAddresses(inlined, findAddresses(passed)),
    ...paths,
  };
}

/** Find the addresses that the data functions of a page name, which its script elements can use. */
async function readDataAddresses(code: string, path: string): Promise<DataAddresses | undefined> {
  if (!SERVER_ONLY_EXPORTS.some((name) => code.includes(name))) return undefined;
  const { addresses, addressPatterns, passed } = await parseFileImports(
    await compileForBrowser(code, path),
    "server",
  );
  return { addresses, addressPatterns, passed };
}

/**
 * Take the server data functions out of browser code. Null when that is not possible.
 * Then the browser can get the code only in a client bundle.
 */
async function stripForBrowser(code: string, path: string): Promise<string | null> {
  try {
    return await stripServerOnlyExports(code, path, {
      // As in the browser pipeline: the compiler removes imports that only name types.
      preserveUnownedUnusedImports: /\.tsx?$/.test(path),
    });
  } catch (error) {
    // Code that is nested too deeply to be parsed is not compiled either.
    if (error instanceof Error && isInseparableCode(error) && !TOO_DEEP.test(error.message)) {
      return null;
    }
    throw error;
  }
}

/** The code of a file as a client bundle holds it. */
function stripForBundle(code: string, path: string): Promise<string> {
  return stripServerOnlyExportsWhereSupported(code, path, {
    preserveUnownedUnusedImports: /\.[cm]?tsx?$/i.test(path),
    dropServerDestructuring: true,
  });
}

async function analyzeFile(
  source: string,
  path: string,
  reading: Reading,
): Promise<FileImports> {
  const audience = reading === "browser" ? "browser" : "server";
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
    const { compiledCode } = await compileContent(
      "production",
      MDX_PROJECT_DIR,
      source,
      undefined,
      `${MDX_PROJECT_DIR}/${path}`,
      "browser",
    );
    code = compiledCode;
  }
  const stripped = audience === "browser" ? await stripForBrowser(code, path) : code;
  const compiled = reading === "data"
    // Kept names are calls, which would keep the code of the page.
    ? await keepDataFunctions(await compileForBrowser(code, path, false))
    : await compileForBrowser(stripped ?? await stripForBundle(code, path), path);
  let imports = await parseFileImports(compiled, audience);
  if (stripped === null) {
    // The bundle also holds the imports, so the browser asks only for addresses.
    const { addresses, addressPatterns, passed, completed } = imports;
    imports = { ...NO_IMPORTS, addresses, addressPatterns, passed, completed };
  }
  if (audience === "browser") imports = { ...imports, data: await readDataAddresses(code, path) };
  if (audience === "server") {
    const server = await readServerCode(compiled);
    imports = {
      ...imports,
      specifiers: [...imports.specifiers, ...server.specifiers],
      unknown: imports.unknown + server.unknown,
      server,
    };
  }
  if (!path.endsWith(".mdx")) return imports;
  // The MDX compiler also turns imports in code blocks into addresses.
  const text = removeMdxCodeBlocks(source);
  const written = joinAddresses(findModuleAddresses(text), findScriptTextImports(text, []));
  const addresses = new Set(written.addresses);
  const starts = new Set(written.addressPatterns.map(fixedStart));
  // The compiler joins fixed texts, as in `"/_vf_modules/lib/" + "a.js"`.
  const startLengths = [...new Set([...starts].map((start) => start.length))];
  const isJoined = (address: string) =>
    startLengths.some((length) => starts.has(address.slice(0, length)));
  const keepWritten = <T extends Addresses>(found: T): T => ({
    ...found,
    addresses: found.addresses.filter((address) => addresses.has(address) || isJoined(address)),
    addressPatterns: found.addressPatterns.filter((pattern) => starts.has(fixedStart(pattern))),
  });
  return { ...keepWritten(imports), data: imports.data && keepWritten(imports.data) };
}

/** Null when the file does not compile. A check that did not finish is not repeated at once. */
async function checkFile<T>(
  path: string,
  hash: string,
  check: () => Promise<T>,
  projectId = "",
): Promise<T | null> {
  const file = `${projectId}\0${path}\0${hash}`;
  if (Date.now() - (uncheckedFiles.get(file) ?? -Infinity) < UNCHECKED_FILE_RETRY_MS) {
    throw new UncheckedFileError();
  }
  try {
    return await check();
  } catch (error) {
    if (isUncheckedFile(error)) {
      uncheckedFiles.set(file, Date.now());
      logger.warn("Skipped the imports of a file whose check did not finish", { path });
      throw new UncheckedFileError();
    }
    if (!isSourceProblem(error)) throw error;
    // The browser cannot load this file either, so nothing is reached through it.
    logger.debug("Skipped the imports of a file that does not compile", { path });
    return null;
  }
}

async function readFileImports(
  source: string,
  path: string,
  reading: Reading,
  projectId?: string,
): Promise<FileImports> {
  const hash = await computeHash(source);
  const key = `${reading}\0${path}\0${hash}`;
  const cached = fileImportsCache.get(key);
  if (cached) return cached;
  const imports =
    await checkFile(path, hash, () => analyzeFile(source, path, reading), projectId) ??
      UNREAD_IMPORTS;
  fileImportsCache.set(key, imports);
  return imports;
}

interface ResolvedAddress {
  files: string[];
  /** The folder of the address. A file can be found in another folder than the address names. */
  folder: string;
}

const NO_ALIASES: ReadonlyMap<string, string> = new Map();
const NO_FILES: ResolvedAddress = Object.freeze({ files: [], folder: "" });

function parentFolder(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * Files one address may be answered with: the named file and the lookup's choice.
 * Browsers read a name that ends in a slash as a folder, even next to a file with
 * the same name. Server loaders can pick either, so both count.
 */
function resolveAddress(
  address: string,
  project: ProjectFiles,
  audience: Audience,
): ResolvedAddress {
  const name = address.replace(/[?#].*$/s, "").replace(/^\/?_vf_modules\//, "")
    .replace(/^\/+/, "");
  const path = normalizeLogicalPath(name);
  if (!path || path.startsWith("_veryfront/") || path.startsWith("_cross/")) return NO_FILES;
  if (!/(?:^|\/)\.{0,2}$/.test(name)) {
    return { files: findFiles(path, project, audience), folder: parentFolder(path) };
  }

  const files = findFiles(`${path}/index`, project, audience);
  return {
    files: audience === "server" ? [...files, ...findFiles(path, project, audience)] : files,
    folder: path,
  };
}

interface ProjectFiles {
  paths: ReadonlySet<string>;
  /** The paths without their extensions. */
  stems: ReadonlySet<string>;
  hostedRelease: boolean;
  /** Files found so far, by the path that names them. */
  found: Record<Audience, Map<string, string[]>>;
}

function readProjectFiles(paths: ReadonlySet<string>, hostedRelease = false): ProjectFiles {
  // Embedded sources have two extensions, such as `.tsx.src`.
  const stems = [...paths].map((path) => path.replace(/\.[^./]+(?:\.src)?$/, ""));
  return {
    paths,
    stems: new Set(stems),
    hostedRelease,
    found: { browser: new Map(), server: new Map() },
  };
}

function findFiles(path: string, project: ProjectFiles, audience: Audience): string[] {
  const cached = project.found[audience].get(path);
  if (cached) return cached;
  const files = searchFiles(path, project, audience);
  if (files.length > 0) project.found[audience].set(path, files);
  return files;
}

function listServerHelpers(basePath: string): string[] {
  return SERVER_ONLY_EXTENSIONS.flatMap((ext) => [basePath + ext, `${basePath}/index${ext}`]);
}

function searchFiles(path: string, project: ProjectFiles, audience: Audience): string[] {
  const { paths, stems, hostedRelease } = project;
  const found = new Set<string>();
  if (paths.has(path)) found.add(path);

  // Browsers ask for scripts by their `.js` name, except for `.mjs` imports.
  const requested = /\.(?:json|mjs)$/.test(path)
    ? path
    : `${path.replace(/\.(?:tsx?|jsx?|mdx)$/, "")}.js`;
  const basePath = requested.replace(/\.m?js$/, "");
  // Most addresses in text name no file. Listing every candidate for them is slow.
  const canExist = paths.has(basePath) ||
    listModuleSourceStems(readModuleSourceStem(basePath), hostedRelease).some((stem) =>
      stems.has(stem)
    );
  if (!canExist) return [...found];
  const { exactPath, groups } = listModuleSourceCandidates(basePath, requested, hostedRelease);
  if (exactPath !== null && paths.has(exactPath)) return [...found.add(exactPath)];
  const matches = groups.map((group) => group.filter((candidate) => paths.has(candidate)))
    .find((group) => group.length > 0) ?? [];
  // An address that keeps its ending names that file first, also under `src/`.
  const exactInSource = `src/${path}`;
  if (!hostedRelease && matches[0]?.startsWith("src/") && paths.has(exactInSource)) {
    found.add(exactInSource);
  }
  // Server loaders prefer other extensions than the module server, so each can be the one.
  for (const match of audience === "server" ? matches : matches.slice(0, 1)) found.add(match);
  const helpers = audience === "server" ? listServerHelpers(basePath) : [];
  for (const helper of helpers) if (paths.has(helper)) found.add(helper);
  return [...found];
}

function resolveImport(
  specifier: string,
  importer: string,
  project: ProjectFiles,
  aliases: ReadonlyMap<string, string>,
  audience: Audience,
): ResolvedAddress {
  if (specifier.length > MAX_SPECIFIER_LENGTH) return NO_FILES;
  let mapped = NO_FILES;
  const alias = resolveProjectImportAlias(specifier, aliases, new Set(), (address) => {
    mapped = resolveAddress(address, project, audience);
    return mapped.files[0] ?? null;
  });
  if (alias.matched) return mapped;
  const address = normalizeProjectSpecifier(specifier, importer);
  return address === null ? NO_FILES : resolveAddress(address, project, audience);
}

const EXTERNAL_ADDRESS = /^(?:(?:https?|npm|node|jsr|data|bun):|\/\/)/i;
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/|$)/i;

function isAlias(specifier: string, aliases: ReadonlyMap<string, string>): boolean {
  return specifier.length <= MAX_SPECIFIER_LENGTH &&
    resolveProjectImportAlias(specifier, aliases, new Set(), (target) => target).matched;
}

/** True for packages and other sites. Project aliases such as `#db` are not external. */
function isExternalSpecifier(specifier: string): boolean {
  return EXTERNAL_ADDRESS.test(specifier) || PACKAGE_NAME.test(specifier);
}

/** Sort in the order of `<`, which the search below relies on. Locale order differs. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Where the paths that start with a text begin, if there are any. The paths must be sorted. */
function findFirst(sorted: readonly string[], start: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Find the paths that start with a text. The paths must be sorted. */
function findByStart(sorted: readonly string[], start: string): string[] {
  const first = findFirst(sorted, start);
  let end = first;
  while (end < sorted.length && sorted[end]!.startsWith(start)) end++;
  return sorted.slice(first, end);
}

/** Files that an address can name when code completes it. */
function findImportable(sorted: readonly string[], start: string): string[] {
  return findByStart(sorted, start).filter((path) =>
    IMPORTABLE_FILE.test(path) && !NEVER_BROWSER_FILE.test(path)
  );
}

/**
 * The start of every path that a computed import can name. Null when the import loads
 * from another site or a package, and empty when it names no project folder.
 */
function resolvePrefix(
  prefix: string,
  importer: string,
  aliases: ReadonlyMap<string, string>,
): string | null {
  if (prefix.length > MAX_SPECIFIER_LENGTH) return "";
  const folderEnd = prefix.lastIndexOf("/");
  const specifier = prefix.slice(0, folderEnd + 1);
  let mapped: string | null = null;
  const alias = resolveProjectImportAlias(specifier, aliases, new Set(), (target) => {
    mapped = target;
    return target;
  });
  const address: string | null = alias.matched
    ? mapped
    : normalizeProjectSpecifier(specifier, importer);
  if (address === null) return isExternalSpecifier(specifier) ? null : "";
  const folder = normalizeLogicalPath(address.replace(/^\/_vf_modules\//, "").replace(/^\/+/, ""));
  return folder ? `${folder}/${prefix.slice(folderEnd + 1)}` : "";
}

/** Check one path segment against the fixed texts of a pattern, which a value separates. */
function matchesSegment(segment: string, texts: readonly string[]): boolean {
  const first = texts[0]!;
  if (texts.length === 1) return segment === first;
  const last = texts.at(-1)!;
  if (segment.length < first.length + last.length) return false;
  if (!segment.startsWith(first) || !segment.endsWith(last)) return false;
  let start = first.length;
  for (const text of texts.slice(1, -1)) {
    const index = segment.indexOf(text, start);
    if (index < 0) return false;
    start = index + text.length;
  }
  return start <= segment.length - last.length;
}

/** Match paths with a pattern. A computed part never holds a `/`. */
function createPathMatcher(pattern: string): (path: string) => boolean {
  const patterns = pattern.split("/").map((segment) => segment.split(COMPUTED_PART));
  return (path) => {
    const segments = path.split("/");
    return segments.length === patterns.length &&
      segments.every((segment, index) => matchesSegment(segment, patterns[index]!));
  };
}

/** The names a browser can use for a file: `ui/a.ts` is also `ui/a.js` and `ui/a`. */
function browserNames(path: string): string[] {
  if (path.endsWith(".json")) return [path];
  const stem = path.replace(/\.[^./]+$/, "");
  const names = [path, stem, `${stem}.js`];
  if (stem.endsWith("/index")) {
    const folder = stem.slice(0, -"/index".length);
    names.push(folder, `${folder}.js`);
  }
  return names;
}

type AddressPattern = { folder: string; name: string };

/** Split an address that code completes. Null unless it starts with a fixed folder. */
function splitAddressPattern(pattern: string): AddressPattern | null {
  if (pattern.length > MAX_SPECIFIER_LENGTH) return null;
  const folderEnd = fixedStart(pattern).lastIndexOf("/") + 1;
  const folder = normalizeLogicalPath(pattern.slice(MODULE_ROOT.length, folderEnd));
  return folder === null ? null : { folder: `${folder}/`, name: pattern.slice(folderEnd) };
}

/** Files that an address can name when code completes it. */
function resolveAddressPattern(
  { folder, name }: AddressPattern,
  sorted: readonly string[],
): string[] {
  // `ui/a.js` can name `ui/a.ts`.
  const files = findImportable(sorted, folder + fixedStart(name).replace(/\.[^.]*$/, ""));
  if (name.endsWith(UNREAD_REST)) return files;
  const matches = createPathMatcher(folder + name);
  return files.filter((path) => browserNames(path).some(matches));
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

function readFrontmatter(source: string, path: string): Record<string, unknown> {
  try {
    return extractFrontmatter(source, undefined, path.endsWith(".md") ? "markdown" : "preserve")
      .frontmatter;
  } catch (error) {
    // The page can't be rendered either.
    if (isFrontmatterSyntaxError(error)) return {};
    throw error;
  }
}

/** Write the scripts of page metadata as HTML. */
function scriptsToHtml(scripts: readonly unknown[]): string {
  return scripts
    .filter((script) => script !== null && typeof script === "object")
    .map((script) => {
      const { src, content } = script as { src?: unknown; content?: unknown };
      const [address, text] = [src, content].map((value) => typeof value === "string" ? value : "");
      return `<script src="${address}">${text}</script>`;
    })
    .join("\n");
}

/** Find what the scripts load that a page can take from a JSON file. */
function findJsonScripts(source: string): Addresses {
  let root: unknown;
  try {
    root = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    // Such a file cannot be imported.
    return sortAddresses(source, []);
  }
  const texts: string[] = [];
  const scripts: unknown[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const value = queue.pop();
    if (typeof value === "string") texts.push(value);
    if (value === null || typeof value !== "object") continue;
    if ("type" in value && value.type === "module") scripts.push(value);
    if ("scripts" in value) scripts.push(value.scripts);
    for (const [key, item] of Object.entries(value)) queue.push(key, item);
  }
  // Other text can show code that nothing runs. An element ends with its string.
  const html = texts.filter((text) => /<script\b/i.test(text)).map((text) => `${text}</script>`);
  html.push(scriptsToHtml(scripts.flat()));
  const { addresses } = findModuleAddresses(texts.join("\n"));
  return joinAddresses(
    { addresses, addressPatterns: [] },
    findScriptTextImports(html.join("\n"), []),
  );
}

/** Find what the scripts load that a Markdown file adds to the head of a page. */
function findFrontmatterScripts(source: string, path: string): Addresses {
  if (!/\bscripts\b/.test(source)) return sortAddresses(source, []);
  const { scripts, metadata } = readFrontmatter(source, path);
  const nested = metadata && typeof metadata === "object" && "scripts" in metadata
    ? metadata.scripts
    : [];
  const html = scriptsToHtml([scripts, nested].flat());
  return joinAddresses(findModuleAddresses(html), findScriptTextImports(html, []));
}

/** Read the layout a page names in its frontmatter or exports. */
async function readPageLayout(source: string, path: string): Promise<string | null> {
  if (!/\blayout\b/.test(source)) return null;
  if (/\.mdx?$/.test(path)) {
    const { layout } = readFrontmatter(source, path);
    return typeof layout === "string" ? layout.trim() : null;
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
  unread: { path: string; source: string }[];
  /** True when some of the files can't be known. */
  computed: boolean;
}

/** A file that code can name in ways this module can't read. */
interface LooseFile {
  path: string;
  /** Folder of the address that names it. */
  folder: string;
}

/**
 * Who runs a file on the server: `server` code, a server `component`, a `page` that also
 * runs in the browser, or a `script` that no other code is known to use.
 */
type ServerUse = "server" | "component" | "page" | "script";

function createFileFinder(project: ProjectFiles): BrowserModules["findFile"] {
  return (address) => {
    const { address: plain } = plainAddress(address);
    const { files } = resolveAddress(plain, project, "browser");
    // The module server reads `a.js` as `a`, and finds `a.ts` before `a.js`.
    return plain.endsWith(".js") ? files.at(-1) : files[0];
  };
}

const findNoFile = () => undefined;

/** Stands for all files that a computed import with this fixed start can name. */
const folderLink = (start: string) => `\0${start}`;

class BrowserModuleCollector {
  readonly #browser = new Set<string>();
  /** Files with `use server` or `import "server-only"`, which the browser never loads. */
  readonly #serverOnly = new Set<string>();
  readonly #contents = new Map<string, Promise<string | null>>();
  readonly #input: BrowserModuleInput;
  readonly #paths: ReadonlySet<string>;
  readonly #project: ProjectFiles;
  #aliases: ReadonlyMap<string, string> = new Map();
  readonly #sortedPaths: readonly string[];
  readonly #addressed = new Set<string>();
  readonly #links = {
    server: new Map<string, string[]>(),
    browser: new Map<string, string[]>(),
    open: new Set<string>(),
  };
  readonly #addressPatterns = new Set<string>();
  /** Patterns in files that could not be read. */
  readonly #markedPatterns = new Set<string>();
  readonly #rootPaths: readonly string[];
  /** Notes the files of each address and pattern that code names, once per kind. */
  readonly #named = new Map<string, () => void>();
  /** A standalone server looks files up in another order than a hosted release. */
  readonly #lookupOrders: readonly ProjectFiles[];
  readonly #computedStarts = new Set<string>();
  readonly #protected = new Map<string, boolean>();
  #queue: Array<
    { path: string; audience: Audience; folder: string; textPath?: readonly string[] }
  > = [];
  #completed = 0;
  #textSources = 0;
  readonly #textFiles = new Map<string, Promise<CodeValues | null>>();
  readonly #followed = new Set<string>();
  #complete = true;
  #provisional = false;
  #usesMdxProvider = false;
  /** Number of loose files left out because another file does not compile. */
  #unlisted = 0;
  /** True when a file was too large to read, so what it imports is not known. */
  #hasUnservableFile = false;
  /** Computed imports that no fixed folder limits, by browser file. */
  readonly #computed = new Map<string, number>();
  /** Files that render only on the server. */
  readonly #serverComponents = new Set<string>();
  /** What computed imports with a fixed folder start with, by browser file. */
  readonly #starts = new Map<string, ReadonlySet<string>>();
  /** Files that such an import can find in another folder. */
  readonly #otherFolders: LooseFile[] = [];
  readonly #otherFolderKeys = new Set<string>();
  #hasTakenScripts = false;
  /** Imports that name no known file, by browser file. */
  readonly #unresolved = new Map<string, Set<string>>();
  /** True when code completes an address without a fixed folder. */
  #hasOpenAddress = false;
  /** True when such an address is in a file whose check did not finish. */
  #namesAnyFile = false;
  /** Files that server code reaches. Null until loose files are added. */
  #serverFiles: ReadonlySet<string> | null = null;

  constructor(input: BrowserModuleInput) {
    this.#input = input;
    this.#paths = input.sources.paths;
    this.#project = readProjectFiles(this.#paths, this.#input.hostedRelease);
    this.#lookupOrders = [this.#project, {
      ...this.#project,
      hostedRelease: !this.#project.hostedRelease,
      found: { browser: new Map(), server: new Map() },
    }];
    this.#sortedPaths = [...this.#paths].sort(compareCodeUnits);
    this.#rootPaths = this.#sortedPaths.filter((path) => !path.includes("/"));
  }

  async collect(): Promise<BrowserModules> {
    const denoConfig = this.#paths.has("deno.json") ? await this.#read("deno.json") : null;
    const sources = new Map(denoConfig === null ? [] : [["deno.json", denoConfig]]);
    this.#aliases = readReleaseProjectImportAliases(sources, this.#input.config ?? {});
    const pages = this.#addRouteFiles();
    this.#addAppComponent();
    this.#addSharedLayouts();
    await forEachLimited(pages, (path) => this.#addPageLayout(path));
    const entries = this.#queue.map(({ path }) => path);
    await this.#followQueue();

    const linked = new Set(this.#browser);
    let server: ServerFiles | null = null;
    // A loose file can import more files in ways this module can't read.
    for (let files = this.#takeLooseFiles(); files.length > 0; files = this.#takeLooseFiles()) {
      server ??= await this.#collectServerFiles(entries);
      await this.#addLooseFiles(files, server);
    }
    const loose = new Set([...this.#browser].filter((path) => !linked.has(path)));
    if (server) {
      logger.info("Listed files for computed imports", {
        files: loose.size,
        serverFiles: server.paths.size,
        unread: server.unread.length,
        isKnown: this.#isKnown(server),
      });
      if (this.#unlisted > 0) {
        logger.warn("Computed imports can't load some files until these files compile", {
          files: this.#unlisted,
          paths: server.unread.slice(0, 10).map(({ path }) => path),
        });
      }
    }
    await this.#markAllNamed();
    return {
      paths: this.#browser,
      loose,
      addressed: this.#listAddressed(),
      links: this.#links,
      findFile: this.#input.withPageFiles ? createFileFinder(this.#project) : findNoFile,
      bundleable: server ? this.#listBundleable(server) : this.#browser,
      complete: this.#complete,
      provisional: this.#provisional,
      usesMdxProvider: this.#usesMdxProvider,
    };
  }

  /** Every file that is not known to be server code. */
  #listBundleable(server: ServerFiles): Set<string> {
    return new Set([...this.#paths].filter((path) =>
      this.#browser.has(path) ||
      // It is only known of scripts and JSON files whether server code uses them.
      ((SERVER_SCRIPT_FILE.test(path) || path.endsWith(".json")) &&
        !NEVER_BROWSER_FILE.test(path) && isOpenFolder(path) && !server.paths.has(path))
    ));
  }

  async #followQueue(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue;
      this.#queue = [];
      await forEachLimited(
        batch,
        ({ path, audience, folder, textPath }) =>
          textPath
            ? this.#followText(path, audience, textPath)
            : this.#follow(path, audience, folder),
      );
    }
  }

  /** List the scripts that code can name in ways this module can't read, each one once. */
  #takeLooseFiles(): LooseFile[] {
    const { looseFilesFor } = this.#input;
    if (!looseFilesFor) return [];
    const files = this.#otherFolders.splice(0);
    const isOpen = this.#computed.size > 0 ||
      (looseFilesFor === "addresses" && this.#hasOpenAddress);
    if (isOpen && !this.#hasTakenScripts) {
      this.#hasTakenScripts = true;
      for (const path of this.#paths) {
        if (!SCRIPT_FILE.test(path) || path.endsWith(".mdx")) continue;
        files.push({ path, folder: parentFolder(path) });
      }
    }
    return files;
  }

  /** Whether it is known which files only server code uses. */
  #isKnown(server: ServerFiles): boolean {
    return !server.computed && !this.#hasUnservableFile && this.#complete && !this.#provisional;
  }

  /** Add loose files, except server code. */
  async #addLooseFiles(files: readonly LooseFile[], server: ServerFiles): Promise<void> {
    this.#serverFiles = server.paths;
    if (!this.#isKnown(server)) return;
    const previous = this.#input.previous?.loose;
    for (const { path, folder } of files) {
      if (NEVER_BROWSER_FILE.test(path) || !isOpenFolder(path)) continue;
      if (server.unread.length > 0 && !this.#browser.has(path)) {
        // A broken file may have just started to import a file that was loose before.
        const name = path.slice(path.lastIndexOf("/") + 1).replace(SCRIPT_FILE, "");
        if (!previous?.has(path) || server.unread.some(({ source }) => source.includes(name))) {
          this.#unlisted++;
          continue;
        }
      }
      this.#add(path, "browser", folder);
    }
    await this.#followQueue();
  }

  /** Collect every file that server code imports, including through data functions. */
  async #collectServerFiles(entries: readonly string[]): Promise<ServerFiles> {
    const files: ServerFiles = { paths: new Set(), unread: [], computed: false };
    const names = await ServerImportNames.load({
      paths: this.#paths,
      config: this.#input.config,
      read: (path) => this.#read(path),
      resolve: (path) => resolveAddress(path, this.#project, "server").files,
    });
    const roots: Record<ServerUse, Set<string>> = {
      server: new Set(),
      component: new Set(this.#serverComponents),
      page: new Set(entries),
      script: new Set(),
    };
    // Files in this folder are public as they are.
    const scripts = [...this.#paths].filter((path) =>
      SERVER_SCRIPT_FILE.test(path) && !path.startsWith("public/")
    );
    await forEachLimited(scripts, async (path) => {
      const source = await this.#read(path);
      if (source === null) return;
      const use = await this.#readServerUse(path, source);
      if (use) roots[use].add(path);
      // A test can name data functions without having any.
      const isTest = TEST_SCRIPT.test(path) && !canBePage(path, source);
      const hasDataFunction = use !== "server" && !isTest &&
        SERVER_ONLY_EXPORTS.some((name) => source.includes(name));
      if (hasDataFunction) {
        const targets = await this.#loadServerImports(path, names, files, "server", "data");
        for (const target of targets) roots.server.add(target);
      }
    });
    for (const use of ["server", "component", "script", "page"] as const) {
      await this.#walkServerFiles(roots, use, names, files);
    }
    files.computed ||= !names.isKnown;
    return files;
  }

  /** Tell which server code a file is by itself. Null when that depends on who imports it. */
  async #readServerUse(path: string, source: string): Promise<ServerUse | null> {
    const use = this.#readPathUse(path, source);
    if (use !== undefined) return use;
    if (this.#browser.has(path) || !/node:|server-only|use server/.test(source)) return null;
    const server = await this.#readImports(source, path, "server");
    if (server?.server?.hasAction) return "server";
    const browser = await this.#readImports(source, path, "browser");
    const specifiers = browser?.specifiers ?? [];
    if (specifiers.some((name) => SERVER_MARKER.test(name))) return "server";
    // Browsers cannot load these modules.
    return specifiers.some((name) => name.startsWith("node:")) ? "script" : null;
  }

  /** Tell it from the path alone, if possible. Undefined when the imports decide. */
  #readPathUse(path: string, source: string): ServerUse | null | undefined {
    if (this.#serverOnly.has(path) || hasUseServerDirective(source)) return "server";
    const isMdx = path.endsWith(".mdx");
    if (!isMdx && this.#isProtected(path)) return "server";
    const appPath = configuredRoutePath(path, this.#input.config?.directories, "app");
    if (NEVER_BROWSER_FILE.test(path)) {
      // The App Router opens pages in any folder, also in one such as `app/test`.
      return appPath !== null && canBePage(path, source) ? "component" : null;
    }
    if (isMdx) return null;
    if (!isOpenFolder(path)) return "server";
    return appPath !== null && APP_METADATA_FILE.test(path) ? "server" : undefined;
  }

  async #walkServerFiles(
    roots: Record<ServerUse, Set<string>>,
    use: ServerUse,
    names: ServerImportNames,
    files: ServerFiles,
  ): Promise<void> {
    const reached = roots[use];
    let queue = [...reached];
    while (queue.length > 0) {
      const batch = queue.filter((path) => SERVER_SCRIPT_FILE.test(path));
      queue = [];
      await forEachLimited(batch, async (path) => {
        const source = use === "component" ? await this.#read(path) : null;
        // A server component can only render a client component, not call its functions.
        if (source !== null && hasUseClientDirective(source, path)) {
          roots.page.add(path);
          return;
        }
        for (const target of await this.#loadServerImports(path, names, files, use)) {
          if (reached.has(target)) continue;
          reached.add(target);
          queue.push(target);
        }
      });
    }
    for (const path of reached) files.paths.add(path);
  }

  /** Find what a file imports on the server. Sets `computed` when some of it is not known. */
  async #loadServerImports(
    path: string,
    names: ServerImportNames,
    files: ServerFiles,
    use: ServerUse,
    reading: "server" | "data" = "server",
  ): Promise<Set<string>> {
    const source = await this.#read(path);
    const imports = source === null ? null : await this.#readImports(source, path, reading);
    if (source === null || !imports) return new Set();
    const isPage = use === "page";
    const starts = isPage ? this.#starts.get(path) : undefined;
    const targets = this.#resolveImports(imports, path, "server", starts);
    // A file that knows its own address can load what its texts name.
    for (const text of imports.server?.paths ?? []) {
      for (const target of this.#findImport(text, path, "server")) targets.add(target);
      names.addNamed(text, targets);
    }
    if (imports.unread) this.#addUnread(source, path, names, files, targets);

    const missing = imports.specifiers.filter((specifier) =>
      !names.addFiles(specifier, targets) && !names.isPackage(specifier) &&
      this.#findImport(specifier, path, "server").length === 0
    );
    // A page may contain the same computed imports as its browser code.
    const known = isPage ? this.#unresolved.get(path) : undefined;
    const openImports = this.#countOpenImports(imports, path) -
      (isPage ? this.#computed.get(path) ?? 0 : 0);
    const hasUnknownPrefix = !isPage &&
      imports.prefixes.some((prefix) =>
        this.#lookups(prefix).every((lookup) => resolvePrefix(prefix, path, lookup) === null) &&
        !names.isPackage(prefix)
      );
    const isUnknown = openImports > 0 || hasUnknownPrefix ||
      missing.some((specifier) => !known?.has(specifier));
    if (isUnknown && use !== "script") {
      files.computed = true;
      logger.warn("Computed imports can only load listed files because of a server file", {
        path,
      });
    }
    return targets;
  }

  /** Any string in a file that does not compile may be an import. */
  #addUnread(
    source: string,
    path: string,
    names: ServerImportNames,
    files: ServerFiles,
    targets: Set<string>,
  ): void {
    files.unread.push({ path, source });
    if (hasComputedCall(source)) files.computed = true;
    for (const [, , text] of source.matchAll(/(["'`])([^"'`\n]{1,500})\1/g)) {
      for (const target of this.#findImport(text!, path, "server")) targets.add(target);
      names.addAliased(text!, targets);
      if (names.isLocalPackage(text!)) files.computed = true;
    }
  }

  #findImport(specifier: string, address: string, audience: Audience): string[] {
    return this.#lookups(specifier).flatMap((lookup) =>
      resolveImport(specifier, address, this.#project, lookup, audience).files
    );
  }

  /** Find the files that imports name, without what script elements load. */
  #resolveImports(
    imports: FileImports,
    address: string,
    audience: Audience,
    browserStarts?: ReadonlySet<string>,
  ): Set<string> {
    const files = [...imports.specifiers, ...imports.named].flatMap((specifier) =>
      this.#findImport(specifier, address, audience)
    );
    for (const start of this.#findStarts(imports.prefixes, address)) {
      if (start === "") continue;
      files.push(...findByStart(this.#sortedPaths, start));
      // The browser loads the files in the other folders itself.
      if (browserStarts?.has(start)) continue;
      for (const stem of listModuleSourceStems(start, this.#input.hostedRelease).slice(1)) {
        const found = findByStart(this.#sortedPaths, stem);
        files.push(...(stem === "" ? found.filter((path) => !path.includes("/")) : found));
      }
    }
    return new Set(files);
  }

  /** What the computed imports of a file start with. Empty when no folder limits one. */
  #findStarts(prefixes: readonly string[], address: string): string[] {
    return prefixes.flatMap((prefix) =>
      this.#lookups(prefix).flatMap((lookup) => resolvePrefix(prefix, address, lookup) ?? [])
    );
  }

  /** Count the computed imports that can name any file. */
  #countOpenImports({ prefixes, unknown }: FileImports, address: string): number {
    return unknown + this.#findStarts(prefixes, address).filter((start) => start === "").length;
  }

  /** Add pages and the files that routes load by name. Returns the pages. */
  #addRouteFiles(): string[] {
    const pages: string[] = [];
    for (const path of this.#paths) {
      const audience = this.#pageAudience(path);
      if (audience !== null) {
        this.#add(path, audience);
        pages.push(path);
        continue;
      }
      const isPagesLayout = LAYOUT_FILE.test(path) &&
        configuredRoutePath(path, this.#input.config?.directories, "pages") !== null;
      if (isPagesLayout || path.endsWith(".snippet.mdx")) this.#add(path, "browser");
    }
    return pages;
  }

  /** Which code loads a page or another App Router file. Null for other files. */
  #pageAudience(path: string): Audience | null {
    const { config, rscEnabled } = this.#input;
    const directories = config?.directories;
    const role = getAppRouterRole(path, config);
    if (role === "reserved") return rscEnabled ? "server" : "browser";
    // The server renders these pages. Any script in the folder can have such a name, so
    // only the client components behind them count.
    if (role === "named") return "server";
    if (role === "shared" && (rscEnabled || isPlainScript(path))) return "server";
    const page = routeForConfiguredPage(path.replace(/\.md$/, ".mdx"), directories);
    return page === null ? null : "browser";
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

  /**
   * Add a file and queue it, so that its imports are followed. The browser resolves
   * them from the address it asked for, which can be in another `folder`.
   */
  #add(path: string, audience: Audience, folder = parentFolder(path)): void {
    if (!this.#paths.has(path)) return;
    if (audience === "browser") {
      if (this.#serverOnly.has(path) || this.#isProtected(path)) return;
      if (this.#serverFiles?.has(path) && !this.#browser.has(path)) return;
      this.#browser.add(path);
    }
    const isRead = /\.(?:md|json)$/.test(path) ||
      (audience === "server" ? SERVER_SCRIPT_FILE : SCRIPT_FILE).test(path);
    if (!isRead) return;
    this.#enqueue(path, audience, parentFolder(path));
    if (audience === "browser") this.#enqueue(path, audience, folder);
  }

  #enqueue(path: string, audience: Audience, folder: string): void {
    const key = `${audience}\0${path}\0${folder}`;
    if (this.#followed.has(key)) return;
    this.#followed.add(key);
    this.#queue.push({ path, audience, folder });
  }

  #isProtected(path: string): boolean {
    let isProtected = this.#protected.get(path);
    if (isProtected === undefined) {
      const { config, rscEnabled } = this.#input;
      isProtected =
        classifyBrowserModuleSourcePath(path, { config, rscEnabled }).protectionReason !== null;
      this.#protected.set(path, isProtected);
    }
    return isProtected;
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
    this.#markOpen(path);
    logger.warn(message, { path, error: error instanceof Error ? error.message : String(error) });
  }

  /** Follow the text of a script into the export of another file. */
  async #followText(path: string, audience: Audience, textPath: readonly string[]): Promise<void> {
    if (!IMPORTABLE_FILE.test(path) || path.endsWith(".mdx") || this.#isProtected(path)) return;
    const source = await this.#read(path);
    if (source === null) return;
    if (path.endsWith(".json")) {
      this.#addScripts(readJsonTexts(source, textPath));
      return;
    }
    if (hasUseServerDirective(source)) return;
    let values = this.#textFiles.get(path);
    if (!values) {
      values = this.#readValues(source, path);
      this.#textFiles.set(path, values);
    }
    const found = (await values)?.readExport(textPath);
    if (!found) return;
    this.#addScripts([...found.texts]);
    this.#addTextSources(found.sources, path, audience);
  }

  #addScripts(texts: readonly string[]): void {
    const code = texts.map(toScript).join("\n");
    this.#addPageAddresses(
      {
        ...joinAddresses(findModuleAddresses(code), findScriptTextImports(code, [])),
        passed: NO_ADDRESSES,
      },
    );
  }

  #addTextSources(sources: readonly TextSource[], address: string, audience: Audience): void {
    for (const { specifier, path } of sources) {
      if (path.length > MAX_TEXT_PATH || ++this.#textSources > MAX_TEXT_SOURCES) continue;
      for (const lookup of this.#lookups(specifier)) {
        const { files } = resolveImport(specifier, address, this.#project, lookup, audience);
        for (const target of files) {
          const key = ["text", audience, target, ...path].join("\0");
          if (this.#followed.has(key)) continue;
          this.#followed.add(key);
          this.#queue.push({
            path: target,
            audience,
            folder: parentFolder(target),
            textPath: path,
          });
        }
      }
    }
  }

  /** The browser loads `@/` paths as they are, also when a project alias names another file. */
  #lookups(path: string): ReadonlyMap<string, string>[] {
    return path.startsWith("@/") ? [this.#aliases, NO_ALIASES] : [this.#aliases];
  }

  /** Add the files that browser code names when it completes an address or a computed import. */
  #addCompleted(imports: FileImports, address: string): void {
    for (const completed of new Set(imports.completed)) {
      const path = normalizeLogicalPath(completed.slice(MODULE_ROOT.length));
      if (path === null || ++this.#completed > MAX_COMPLETED_ADDRESSES) continue;
      this.#markNamed({ addresses: [completed], addressPatterns: [] }, isOpenFolder);
      // The module server also looks in other folders, which the code does not name.
      const names = [path, path.replace(LAST_EXTENSION, "")];
      const { files, folder } = resolveAddress(completed, this.#project, "browser");
      const named = files.filter((file) => {
        const name = file.replace(LAST_EXTENSION, "");
        return isOpenFolder(file) &&
          (names.includes(name) || names.includes(name.replace(/\/index$/, "")));
      });
      this.#addNamed(named, folder);
    }
    for (const path of imports.importPaths) {
      if (!IMPORT_PATH.test(path) && !isAlias(path, this.#aliases)) continue;
      for (const lookup of this.#lookups(path)) {
        const { files, folder } = resolveImport(path, address, this.#project, lookup, "browser");
        this.#addNamed(files, folder);
      }
    }
  }

  #addNamed(files: readonly string[], folder: string): void {
    for (const file of files) {
      if (IMPORTABLE_FILE.test(file) && !NEVER_BROWSER_FILE.test(file)) {
        this.#addAddressed(file, folder);
      }
    }
  }

  /** Add the files that one file imports. */
  async #follow(path: string, audience: Audience, folder: string): Promise<void> {
    const source = await this.#read(path);
    if (source === null) return;
    // These only keep their address, and list nothing.
    if (this.#input.withPageFiles) this.#markNamed(await readOtherAddresses(source, path));
    if (/\.mdx?$/.test(path)) this.#addAddresses(findFrontmatterScripts(source, path));
    if (path.endsWith(".md")) return;
    if (path.endsWith(".json")) {
      this.#addAddresses(findJsonScripts(source));
      return;
    }
    if (audience === "server" && hasUseClientDirective(source, path)) {
      this.#add(path, "browser");
      return;
    }
    if (audience === "browser" && hasUseServerDirective(source)) {
      this.#keepOnServer(path);
      return;
    }

    if (audience === "server") this.#serverComponents.add(path);
    const imports = await this.#readImports(source, path, audience);
    if (!imports) return;
    if (audience === "browser" && imports.specifiers.some((name) => SERVER_MARKER.test(name))) {
      this.#keepOnServer(path);
      return;
    }
    if (audience === "browser") {
      // Compiled MDX always imports it, so the file itself must name it too.
      this.#usesMdxProvider ||= source.includes("veryfront/mdx") &&
        imports.specifiers.includes("veryfront/mdx");
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    this.#addImports(imports, path, folder ? `${folder}/${name}` : name, audience);
  }

  #keepOnServer(path: string): void {
    this.#serverOnly.add(path);
    this.#browser.delete(path);
  }

  #addUnresolved(path: string, specifier: string): void {
    const specifiers = this.#unresolved.get(path) ?? new Set();
    this.#unresolved.set(path, specifiers.add(specifier));
  }

  #addImports(imports: FileImports, path: string, address: string, audience: Audience): void {
    const isBrowser = audience === "browser";
    const linked = this.#input.withPageFiles ? this.#links[audience].get(path) ?? [] : null;
    if (linked) this.#links[audience].set(path, linked);
    for (const specifier of [...imports.specifiers, ...imports.named]) {
      let isFound = false;
      for (const lookup of this.#lookups(specifier)) {
        const { files, folder } = resolveImport(
          specifier,
          address,
          this.#project,
          lookup,
          audience,
        );
        isFound ||= files.length > 0;
        linked?.push(...files);
        for (const target of files) this.#add(target, audience, folder);
      }
      if (isBrowser && !isFound) this.#addUnresolved(path, specifier);
    }
    this.#addStarts(new Set(this.#findStarts(imports.prefixes, address)), path, audience);
    const openImports = this.#countOpenImports(imports, address);
    if (isBrowser && openImports > 0) this.#computed.set(path, openImports);
    if (!isBrowser && openImports > 0) this.#markOpen(path);
    this.#addAddresses(imports);
    this.#addAddresses(imports.passed, isOpenFolder);
    if (isBrowser) this.#addCompleted(imports, address);
    this.#addTextSources(imports.textSources, address, audience);
    if (imports.data) this.#addPageAddresses(imports.data);
  }

  #addStarts(starts: ReadonlySet<string>, path: string, audience: Audience): void {
    if (audience === "browser" && starts.size > 0) {
      this.#starts.set(path, new Set([...this.#starts.get(path) ?? [], ...starts]));
    }
    for (const start of starts) {
      this.#addComputedStart(start, audience);
      // Importers of the same folder share one entry for its files.
      if (audience === "server" && start !== "") {
        this.#links.server.get(path)?.push(folderLink(start));
      }
    }
  }

  /** The page can only use the addresses themselves, so other files stay unlisted. */
  #addPageAddresses({ passed, ...written }: DataAddresses): void {
    for (const [found, accepts] of [[written], [passed, isOpenFolder]] as const) {
      this.#addAddresses({ ...found, addressPatterns: [] }, accepts);
      this.#markNamed(found, accepts);
      for (const pattern of new Set(found.addressPatterns)) this.#addPatternFiles(pattern, accepts);
    }
  }

  /** Add every file that a computed import can name. */
  #addComputedStart(start: string, audience: Audience): void {
    const key = `${audience}\0${start}`;
    if (start === "" || this.#computedStarts.has(key)) return;
    this.#computedStarts.add(key);
    const { looseFilesFor, withPageFiles } = this.#input;
    const targets = findImportable(this.#sortedPaths, start);
    for (const target of targets) this.#add(target, audience);
    if (audience === "server") {
      if (withPageFiles) this.#links.server.set(folderLink(start), targets);
      return;
    }
    if (!looseFilesFor && !withPageFiles) return;
    // The browser imports these by an address that it completes itself.
    for (const target of targets) this.#markAddressed(target);
    // A lookup finds a name that is missing in this folder in some other folders.
    for (const stem of listModuleSourceStems(start, this.#input.hostedRelease).slice(1)) {
      for (const path of findImportable(this.#sortedPaths, stem)) {
        if (!SCRIPT_FILE.test(path) || (stem === "" && path.includes("/"))) continue;
        this.#markAddressed(path);
        // The browser resolves the imports of the file from the address it asked for.
        if (looseFilesFor) {
          this.#addOtherFolder(path, parentFolder(start + path.slice(stem.length)));
        }
      }
    }
  }

  #addOtherFolder(path: string, folder: string): void {
    const key = `${path}\0${folder}`;
    if (this.#otherFolderKeys.has(key)) return;
    this.#otherFolderKeys.add(key);
    this.#otherFolders.push({ path, folder });
  }

  /** Add what strings and script elements name. */
  #addAddresses({ addresses, addressPatterns }: Addresses, accepts?: PathFilter): void {
    for (const pattern of new Set(addressPatterns)) {
      if (splitAddressPattern(pattern) === null) this.#hasOpenAddress = true;
      this.#addPatternFiles(pattern, accepts);
    }
    for (const address of new Set(addresses)) {
      const { files, folder } = resolveAddress(address, this.#project, "browser");
      for (const target of files) {
        if (accepts?.(target) !== false) this.#addAddressed(target, folder);
      }
    }
    this.#markNamed({ addresses, addressPatterns }, accepts);
  }

  #addPatternFiles(pattern: string, accepts?: PathFilter): void {
    const kind = accepts ? "\0passed" : "";
    const split = splitAddressPattern(pattern);
    for (const target of split ? this.#matchOnce(split, this.#addressPatterns, kind) : []) {
      if (accepts?.(target) !== false) this.#addAddressed(target);
    }
  }

  /** The files that a pattern can name, or none when `seen` has the pattern. */
  #matchOnce(
    pattern: AddressPattern,
    seen: Set<string>,
    kind: string,
    limit = MAX_ADDRESS_PATTERNS,
  ): readonly string[] {
    // Matching is slow, so a project with very many patterns gets whole folders.
    const split = seen.size >= limit ? { ...pattern, name: UNREAD_REST } : pattern;
    const key = split.folder + split.name + kind;
    if (seen.has(key)) return [];
    seen.add(key);
    // For the project folder itself, the lookup only finds its own files.
    return resolveAddressPattern(split, split.folder === "" ? this.#rootPaths : this.#sortedPaths);
  }

  #listAddressed(): ReadonlySet<string> {
    const namesAnyFile = this.#computed.size > 0 || this.#hasOpenAddress || this.#namesAnyFile;
    return this.#input.withPageFiles && namesAnyFile
      ? new Set([...this.#browser].filter(isOpenFolder))
      : this.#addressed;
  }

  #addAddressed(path: string, folder?: string): void {
    this.#markAddressed(path);
    this.#add(path, "browser", folder);
  }

  /** A page that reaches this file can load files that are not known here. */
  #markOpen(path: string): void {
    if (this.#input.withPageFiles) this.#links.open.add(path);
  }

  #markAddressed(path: string): void {
    if (this.#input.withPageFiles) this.#addressed.add(path);
  }

  async #readImports(
    source: string,
    path: string,
    reading: Reading,
  ): Promise<FileImports | null> {
    try {
      return await readFileImports(source, path, reading, this.#input.projectId);
    } catch (error) {
      this.#reportUnread(source, path, error);
      return null;
    }
  }

  async #readValues(source: string, path: string): Promise<CodeValues | null> {
    try {
      return await checkFile(
        path,
        await computeHash(source),
        async () => CodeValues.parse(await compileForBrowser(source, path)),
        this.#input.projectId,
      );
    } catch (error) {
      this.#reportUnread(source, path, error);
      return null;
    }
  }

  #reportUnread(source: string, path: string, error: unknown): void {
    // The text still shows the addresses that it names.
    if (this.#input.withPageFiles) this.#markNamed(findModuleAddresses(source));
    if (error instanceof UncheckedFileError) {
      this.#provisional = true;
      this.#markOpen(path);
    } else this.#reportFailure("Imports could not be read", path, error);
  }

  /** Note the files that addresses name for the module server, without listing them. */
  #markNamed({ addresses, addressPatterns }: Addresses, accepts?: PathFilter): void {
    if (!this.#input.withPageFiles) return;
    const kind = accepts ? "passed" : "written";
    for (const address of addresses) {
      this.#named.set(`${kind}\0${address}`, () => this.#markNamedAddress(address, accepts));
    }
    for (const pattern of addressPatterns) {
      this.#named.set(`${kind} pattern\0${pattern}`, () => {
        const { address, isAliased } = plainAddress(pattern);
        // An import also finds files in folders below, and reads `@/` only here.
        this.#markPattern(isAliased ? fixedStart(address) + UNREAD_REST : address, accepts);
      });
    }
  }

  /** Look up what was named. Other work of the server gets its turn in between. */
  async #markAllNamed(): Promise<void> {
    let count = 0;
    for (const mark of this.#named.values()) {
      mark();
      if (++count % NAMED_PER_TURN === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  #markNamedAddress(named: string, accepts?: PathFilter): void {
    const { address } = plainAddress(named);
    for (const project of this.#lookupOrders) {
      this.#markFiles(resolveAddress(address, project, "browser").files, accepts);
    }
    this.#markFiles(this.#findJson(address), accepts);
    // Other code can add a file to a folder that is stored without its last slash.
    if (!LAST_EXTENSION.test(address)) this.#markPattern(`${address}/${UNREAD_REST}`, accepts);
  }

  #markPattern(pattern: string, accepts?: PathFilter): void {
    const split = splitAddressPattern(pattern);
    if (split === null) {
      this.#namesAnyFile = true;
      return;
    }
    const kind = accepts ? "\0passed" : "";
    for (const folder of this.#listLookupFolders(split.folder)) {
      // The files of a pattern that was matched to list them are noted already.
      const isNoted = [split.name, UNREAD_REST].some((name) =>
        this.#addressPatterns.has(folder + name + kind)
      );
      if (isNoted) continue;
      const pattern = { ...split, folder };
      this.#markFiles(
        this.#matchOnce(pattern, this.#markedPatterns, kind, MAX_NEXT_FOLDER_PATTERNS),
        accepts,
      );
    }
  }

  /** The folders with files in which the module server looks for a file of this folder. */
  #listLookupFolders(folder: string): readonly string[] {
    const paths = this.#sortedPaths;
    return listModuleSourceStems(folder).filter((next) =>
      paths[findFirst(paths, next)]?.startsWith(next)
    );
  }

  /** The module server also finds `lib/a.json` for `lib/a`. */
  #findJson(address: string): string[] {
    const stem = address.slice(MODULE_ROOT.length).replace(/\.js$/, "");
    return listModuleSourceStems(stem).map((next) => `${next}.json`)
      .filter((path) => this.#project.paths.has(path));
  }

  #markFiles(files: readonly string[], accepts?: PathFilter): void {
    for (const file of files) if (accepts?.(file) !== false) this.#markAddressed(file);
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
