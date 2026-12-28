/**
 * Lists the project files that pages load in the browser.
 *
 * The walk starts at the files a browser loads by itself (pages, layouts, the
 * app component and client components) and follows the imports of the code the
 * browser receives, so an import that only a removed data function used is not
 * followed.
 *
 * A computed import, such as `import(props.path)`, can load files that are not
 * on the list. The list only says whether browser code has one.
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
  isPrivateRouteFolder,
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
import { UnservableModuleSourceError } from "./module-source-reader.ts";
import { listModuleSourceCandidates } from "./module-source-candidates.ts";

const logger = serverLogger.component("browser-modules");

/** Plain Markdown is not one: it compiles to a template without project imports. */
const SCRIPT_FILE = /\.(?:tsx?|jsx?|mjs|mdx)$/;
/** Server code can also import these, and reach client components through them. */
const SERVER_SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|mdx)$/;
const IMPORTABLE_FILE = /(?<!\.d)\.(?:tsx?|jsx?|mjs|mdx|json)$/;
/** Tests, configuration, type declarations and plain Markdown are never browser code. */
export const NEVER_BROWSER_FILE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__)\/|\.(?:test|spec|config)\.[^/]+$|\.d\.ts$|\.md$/;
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
/** Longer import paths name no project file. */
const MAX_SPECIFIER_LENGTH = 2_000;
/** A script element in HTML text, up to its end tag. */
const HTML_SCRIPT = /<script\b/gi;
const HTML_SCRIPT_END = /<\\?\/script/gi;
/** A compiled script element, up to its properties. */
const JSX_SCRIPT = /["'`]script["'`]\s*,\s*(?=\{)/g;
/** Text of a script in page metadata, or of one that code creates. */
const SCRIPT_TEXT = /\b(?:content|textContent|innerHTML)["']?\s*[:=]\s*/g;
/** The whole text of a string that can be a path. */
const WRITTEN_PATH = /^[\w@~#.-]*\/[\w@~#./-]*$/;
/** Strings, comments, regular expressions and what opens or closes a template or a block in compiled code. */
const CODE_TOKEN =
  /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|\/\*.*?\*\/|\/\/[^\n]*|(?<=[=(,:;!&|?{}[+\n]|=>|\breturn)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/|[`{}]/gs;
const TEMPLATE_TOKEN = /\\.|`|\$\{/gs;
const MAX_WRITTEN_PATHS = 1_000;
const MAX_WRITTEN_PATH_LENGTH = 200;
/** How many pairs of an address and such a path are looked up in a project. */
const MAX_COMBINED_ADDRESSES = 20_000;
/** How many constants a script text is followed through. */
const MAX_NAMED_STEPS = 5;
/** The scripts of page metadata. */
const SCRIPT_LIST = /\bscripts["']?\s*:\s*/g;
/** A string, up to the end of the text when its quote is not closed, so no part is read twice. */
const STRING_LITERAL = /"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)/gs;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** The names in `export { text }` and `export default text`. */
const EXPORT_CLAUSE = /\bexport\s*(?:\{[^{}]*\}|default\s+[\w$]+)/g;
const CLAUSE_WORD = /^(?:import|export|from|as|default)$/;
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
/** A CommonJS import in compiled server code. */
const REQUIRE_CALL = /\brequire\(\s*(["'`])([^"'`$\\]{1,1000})\1\s*\)/g;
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

function isAppRouterFile(path: string): boolean {
  return APP_ROUTER_FILE.test(path) && !path.split("/").slice(0, -1).some(isPrivateRouteFolder);
}

/** A page with another name, such as `app/about.tsx` or `app/about/index.tsx`. */
function isNamedAppPage(path: string): boolean {
  const extension = /\.(?:mdx?|[jt]sx?)$/.exec(path)?.[0];
  if (extension === undefined || NEVER_BROWSER_FILE.test(path.replace(/\.md$/, ".mdx"))) {
    return false;
  }
  return isAppPageStem(path.slice("app/".length, -extension.length)) &&
    !path.split("/").slice(0, -1).some(isPrivateRouteFolder);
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
}

export interface BrowserModules {
  paths: ReadonlySet<string>;
  /** True when browser code has a computed import, which can name files that `paths` lacks. */
  hasComputedImport: boolean;
  /** False when a file could not be read, so files may be missing from `paths`. */
  complete: boolean;
  /** True when the check of a file did not finish. A later list can hold what it imports. */
  provisional: boolean;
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
  /** Paths in strings, which code can use to complete an address. */
  written: readonly string[];
  /** Addresses that only the data functions of a page name. */
  data?: Addresses & Pick<FileImports, "written">;
  /** Imports whose values are used as the text of a script. */
  textSources: readonly string[];
  /** Files that this file exports from. */
  exportSources: readonly string[];
  /** What script texts anywhere in the file import. It counts when a script uses the file. */
  texts: Addresses;
}

type Audience = "browser" | "server";

const NO_IMPORTS: FileImports = Object.freeze({
  specifiers: [],
  named: [],
  addresses: [],
  addressPatterns: [],
  prefixes: [],
  unknown: 0,
  written: [],
  textSources: [],
  exportSources: [],
  texts: { addresses: [], addressPatterns: [] },
});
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

const MODULE_ROOT = "/_vf_modules/";
const LAST_EXTENSION = /\.[^./]+$/;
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
    if (close === 1) return end + UNREAD_REST;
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

function readNames(code: string): readonly string[] {
  return code.replace(STRING_LITERAL, " ").match(IDENTIFIER) ?? [];
}

/** Find the values of the names that scripts use, as in `const start = "..."`. */
function findNamedValues(
  code: string,
  scripts: readonly Range[],
): { values: Range[]; names: ReadonlySet<string> } {
  const names = new Set<string>();
  let found: Range[] = [];
  let added = scripts;
  // A value can name another one, as in `const text = start`.
  for (let step = 0; step < MAX_NAMED_STEPS; step++) {
    const known = names.size;
    for (const [start, end] of added) {
      const value = code.slice(start, end);
      for (const name of readNames(value)) names.add(name);
      // A script in HTML text starts inside a string, as in `"<script>" + text`.
      if (value.startsWith("<")) {
        for (const name of readNames(value.replace(/^[^"'`]*["'`]/, ""))) names.add(name);
      }
    }
    if (names.size === known) break;
    found = findValues(code, ASSIGNMENT, (name) => names.has(name));
    added = found;
  }
  return { values: found, names };
}

/** Read the strings of compiled code, without the text of templates that code completes. */
function* readStrings(code: string): Generator<string> {
  /** What is open: a block, or a template with the position of its text. */
  const open: Array<number | null> = [];
  let inTemplate = false;
  let position = 0;
  while (true) {
    const pattern = inTemplate ? TEMPLATE_TOKEN : CODE_TOKEN;
    pattern.lastIndex = position;
    const match = pattern.exec(code);
    if (!match) return;
    const token = match[0];
    position = match.index + token.length;
    if (inTemplate) {
      if (token.startsWith("\\")) continue;
      inTemplate = false;
      if (token === "${") {
        open[open.length - 1] = -1;
        continue;
      }
      const start = open.pop();
      if (start !== -1) yield code.slice(start!, match.index);
    } else if (token === "`") {
      open.push(position);
      inTemplate = true;
    } else if (token === "{") {
      open.push(null);
    } else if (token === "}") {
      // The end of `${name}` leads back to the text of the template.
      if (open.at(-1) === null) open.pop();
      else inTemplate = open.length > 0;
    } else if (!token.startsWith("/")) {
      yield token.slice(1, -1);
    }
  }
}

/**
 * Find the paths that code writes as whole strings, such as `"widgets/chart.js"`.
 * What the code imports is not one of them.
 */
function findWrittenPaths(code: string, imported: readonly string[]): string[] {
  const skipped = new Set(imported);
  const paths = new Set<string>();
  for (const text of readStrings(code)) {
    if (text.length > MAX_WRITTEN_PATH_LENGTH || !WRITTEN_PATH.test(text)) continue;
    if (!skipped.has(text)) paths.add(text);
    if (paths.size >= MAX_WRITTEN_PATHS) break;
  }
  return [...paths];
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
function findScripts(code: string): { scripts: Range[]; names: ReadonlySet<string> } {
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
  const { values, names } = findNamedValues(code, [...scripts, ...findValues(code, SCRIPT_LIST)]);
  return { scripts: [...scripts, ...values], names };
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
  return findTextImports(code, statements, findScripts(code).scripts);
}

function findTextImports(
  code: string,
  statements: readonly Range[],
  scripts: readonly Range[],
): Addresses {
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

async function parseFileImports(source: string): Promise<FileImports> {
  // Every position below belongs to the masked code.
  const { masked: code, imports, unmask } = await parseMaskedImports(source);
  const specifiers: string[] = [];
  const named: string[] = [];
  const prefixes: string[] = [];
  const statements: Range[] = [];
  const { scripts, names } = findScripts(code);
  const textSources: string[] = [];
  const exportSources: string[] = [];
  const exported = new Set(
    Array.from(code.matchAll(EXPORT_CLAUSE), (match) => match[0].match(IDENTIFIER) ?? []).flat(),
  );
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
      const specifier = decodeMdxImport(unmask(entry.n));
      specifiers.push(specifier);
      const clause = entry.d === -1 ? code.slice(entry.ss, entry.s) : "";
      const imported = clause.match(IDENTIFIER)?.filter((name) => !CLAUSE_WORD.test(name)) ?? [];
      if (clause.startsWith("export") || imported.some((name) => exported.has(name))) {
        exportSources.push(specifier);
      }
      if (imported.some((name) => names.has(name))) textSources.push(specifier);
      continue;
    }
    addComputed(readComputedStart(code.slice(entry.s, entry.e), unmask));
  }
  return {
    specifiers,
    named,
    ...joinAddresses(findModuleAddresses(source), findTextImports(code, statements, scripts)),
    prefixes,
    unknown,
    textSources,
    exportSources,
    texts: findTextImports(code, statements, [[0, code.length]]),
    written: findWrittenPaths(source, [
      ...specifiers,
      ...Array.from(source.matchAll(REQUIRE_CALL), (match) => match[2]!),
    ]),
  };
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

/** Find the addresses that the data functions of a page name, which its script elements can use. */
async function readDataAddresses(code: string, path: string): Promise<FileImports["data"]> {
  if (!SERVER_ONLY_EXPORTS.some((name) => code.includes(name))) return undefined;
  const { addresses, addressPatterns, written } = await parseFileImports(
    await compileForBrowser(code, path),
  );
  return { addresses, addressPatterns, written };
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
      return await parseFileImports(await compileForBrowser(statements, path));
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
  const compiled = await compileForBrowser(stripped ?? await stripForBundle(code, path), path);
  let imports = await parseFileImports(compiled);
  if (stripped === null) {
    // The bundle also holds the imports, so the browser asks only for addresses.
    const { addresses, addressPatterns } = imports;
    imports = { ...NO_IMPORTS, addresses, addressPatterns };
  }
  if (audience === "browser") imports = { ...imports, data: await readDataAddresses(code, path) };
  if (audience === "server") {
    const required = Array.from(compiled.matchAll(REQUIRE_CALL), (match) => match[2]!);
    imports = { ...imports, specifiers: [...imports.specifiers, ...required] };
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
  const keepWritten = (found: Addresses): Addresses => ({
    addresses: found.addresses.filter((address) => addresses.has(address) || isJoined(address)),
    addressPatterns: found.addressPatterns.filter((pattern) => starts.has(fixedStart(pattern))),
  });
  return {
    ...imports,
    ...keepWritten(imports),
    data: imports.data && { ...imports.data, ...keepWritten(imports.data) },
  };
}

async function readFileImports(
  source: string,
  path: string,
  audience: Audience,
): Promise<FileImports> {
  const file = `${path}\0${await computeHash(source)}`;
  const key = `${audience}\0${file}`;
  const cached = fileImportsCache.get(key);
  if (cached) return cached;
  if (Date.now() - (uncheckedFiles.get(file) ?? -Infinity) < UNCHECKED_FILE_RETRY_MS) {
    throw new UncheckedFileError();
  }

  let imports: FileImports;
  try {
    imports = await analyzeFile(source, path, audience);
  } catch (error) {
    if (isUncheckedFile(error)) {
      uncheckedFiles.set(file, Date.now());
      logger.warn("Skipped the imports of a file whose check did not finish", { path });
      throw new UncheckedFileError();
    }
    if (!isSourceProblem(error)) throw error;
    // The browser cannot load this file either, so nothing is reached through it.
    logger.debug("Skipped the imports of a file that does not compile", { path });
    imports = NO_IMPORTS;
  }
  fileImportsCache.set(key, imports);
  return imports;
}

/** Find the files that an address or import names with a path as its missing part. */
type CompleteAddress = (path: string) => ResolvedAddress[];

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
  paths: ReadonlySet<string>,
  audience: Audience,
): ResolvedAddress {
  const name = address.replace(/[?#].*$/s, "").replace(/^\/?_vf_modules\//, "")
    .replace(/^\/+/, "");
  const path = normalizeLogicalPath(name);
  if (!path || path.startsWith("_veryfront/") || path.startsWith("_cross/")) return NO_FILES;
  if (!/(?:^|\/)\.{0,2}$/.test(name)) {
    return { files: findFiles(path, paths, audience), folder: parentFolder(path) };
  }

  const files = findFiles(`${path}/index`, paths, audience);
  return {
    files: audience === "server" ? [...files, ...findFiles(path, paths, audience)] : files,
    folder: path,
  };
}

function findFiles(path: string, paths: ReadonlySet<string>, audience: Audience): string[] {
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
  if (exactPath !== null && paths.has(exactPath)) return [...found.add(exactPath)];
  const matches = groups.map((group) => group.filter((candidate) => paths.has(candidate)))
    .find((group) => group.length > 0) ?? [];
  // Server loaders prefer other extensions than the module server, so each can be the one.
  for (const match of audience === "server" ? matches : matches.slice(0, 1)) found.add(match);
  return [...found];
}

function resolveImport(
  specifier: string,
  importer: string,
  paths: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
  audience: Audience,
): ResolvedAddress {
  if (specifier.length > MAX_SPECIFIER_LENGTH) return NO_FILES;
  let mapped = NO_FILES;
  const alias = resolveProjectImportAlias(specifier, aliases, new Set(), (address) => {
    mapped = resolveAddress(address, paths, audience);
    return mapped.files[0] ?? null;
  });
  if (alias.matched) return mapped;
  const address = normalizeProjectSpecifier(specifier, importer);
  return address === null ? NO_FILES : resolveAddress(address, paths, audience);
}

const EXTERNAL_ADDRESS = /^(?:(?:https?|npm|node|jsr|data|bun):|\/\/)/i;
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/|$)/i;

/** True for packages and other sites. Project aliases such as `#db` are not external. */
function isExternalSpecifier(specifier: string): boolean {
  return EXTERNAL_ADDRESS.test(specifier) || PACKAGE_NAME.test(specifier);
}

/** Sort in the order of `<`, which the search below relies on. Locale order differs. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Find the paths that start with a text. The paths must be sorted. */
function findByStart(sorted: readonly string[], start: string): string[] {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < start) low = middle + 1;
    else high = middle;
  }
  let end = low;
  while (end < sorted.length && sorted[end]!.startsWith(start)) end++;
  return sorted.slice(low, end);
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

/** Split an address that code completes. Null unless it starts with a fixed folder. */
function splitAddressPattern(pattern: string): { folder: string; name: string } | null {
  if (pattern.length > MAX_SPECIFIER_LENGTH) return null;
  const folderEnd = fixedStart(pattern).lastIndexOf("/") + 1;
  const folder = normalizeLogicalPath(pattern.slice(MODULE_ROOT.length, folderEnd));
  return folder === null ? null : { folder: `${folder}/`, name: pattern.slice(folderEnd) };
}

/** Files that an address can name when code completes it. */
function resolveAddressPattern(
  { folder, name }: { folder: string; name: string },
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

function readFrontmatter(source: string): Record<string, unknown> {
  try {
    return extractFrontmatter(source).frontmatter;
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

/** Find what script texts anywhere in a JSON file import. */
function findJsonTexts(source: string): Addresses {
  let text: string;
  try {
    // Each string gets its own line, without the escapes of the file.
    const texts: string[] = [];
    JSON.parse(source.replace(/^\uFEFF/, ""), (_key, value) => {
      if (typeof value === "string") texts.push(value);
      return value;
    });
    text = texts.join("\n");
  } catch {
    // Such a file cannot be imported.
    text = "";
  }
  return findTextImports(text, [], [[0, text.length]]);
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
function findFrontmatterScripts(source: string): Addresses {
  if (!/\bscripts\b/.test(source)) return sortAddresses(source, []);
  const { scripts, metadata } = readFrontmatter(source);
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
    const { layout } = readFrontmatter(source);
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

class BrowserModuleCollector {
  readonly #browser = new Set<string>();
  /** Files with `use server`, which the browser never loads. */
  readonly #serverOnly = new Set<string>();
  readonly #contents = new Map<string, Promise<string | null>>();
  readonly #input: BrowserModuleInput;
  readonly #paths: ReadonlySet<string>;
  #aliases: ReadonlyMap<string, string> = new Map();
  readonly #sortedPaths: readonly string[];
  readonly #addressPatterns = new Set<string>();
  readonly #computedStarts = new Set<string>();
  /** How code completes addresses, and the paths in browser code that can be the missing part. */
  readonly #completions = new Map<string, CompleteAddress>();
  readonly #written = new Set<string>();
  /** How many of both have been combined. */
  #combined = { completions: 0, written: 0 };
  #pairs = 0;
  #reachedLimit = false;
  /** The names of all folders, files and import aliases, without file extensions. */
  readonly #names: Set<string>;
  /** All files and `index` folders without an extension, with and without their top folder. */
  readonly #stems: ReadonlySet<string>;
  readonly #protected = new Map<string, boolean>();
  #queue: Array<{ path: string; audience: Audience; folder: string; isText?: boolean }> = [];
  readonly #followed = new Set<string>();
  #complete = true;
  #provisional = false;
  #hasComputedImport = false;

  constructor(input: BrowserModuleInput) {
    this.#input = input;
    this.#paths = input.sources.paths;
    this.#sortedPaths = [...this.#paths].sort(compareCodeUnits);
    this.#names = new Set(this.#sortedPaths.flatMap((path) => {
      return path.split("/").map((name) => name.replace(/\..*$/, ""));
    }));
    this.#stems = new Set(this.#sortedPaths.flatMap((path) => {
      const stem = path.replace(LAST_EXTENSION, "");
      const stems = [path, stem, stem.replace(/\/index$/, "")];
      return [...stems, ...stems.map((name) => name.slice(name.indexOf("/") + 1))];
    }));
  }

  async collect(): Promise<BrowserModules> {
    const denoConfig = this.#paths.has("deno.json") ? await this.#read("deno.json") : null;
    const sources = new Map(denoConfig === null ? [] : [["deno.json", denoConfig]]);
    this.#aliases = readReleaseProjectImportAliases(sources, this.#input.config ?? {});
    for (const name of [...this.#aliases.keys()].flatMap((alias) => alias.split("/"))) {
      this.#names.add(name.replace(/\..*$/, ""));
    }
    const pages = this.#addRouteFiles();
    this.#addAppComponent();
    this.#addSharedLayouts();
    await forEachLimited(pages, (path) => this.#addPageLayout(path));
    while (this.#queue.length > 0 || this.#completeAddresses()) {
      const batch = this.#queue;
      this.#queue = [];
      await forEachLimited(
        batch,
        ({ path, audience, folder, isText }) =>
          isText ? this.#followText(path, audience) : this.#follow(path, audience, folder),
      );
    }
    if (this.#reachedLimit) {
      logger.warn("Too many computed module addresses to complete them all", {
        addresses: this.#completions.size,
        paths: this.#written.size,
      });
    }
    return {
      paths: this.#browser,
      hasComputedImport: this.#hasComputedImport,
      complete: this.#complete,
      provisional: this.#provisional,
    };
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
    const appPath = configuredRoutePath(path, directories, "app");
    if (appPath !== null && isAppRouterFile(appPath)) return rscEnabled ? "server" : "browser";
    if (appPath !== null && isNamedAppPage(appPath)) {
      // Any script in the folder can have such a name. Those without markup are often
      // helpers, so only the client components behind them count.
      return rscEnabled || /\.[jt]s$/.test(path) ? "server" : "browser";
    }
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
      this.#browser.add(path);
    }
    const isRead = /\.(?:md|json)$/.test(path) ||
      (audience === "server" ? SERVER_SCRIPT_FILE : SCRIPT_FILE).test(path);
    if (!isRead) return;
    this.#enqueue(path, audience, parentFolder(path));
    if (audience === "browser") this.#enqueue(path, audience, folder);
  }

  /** Read a file whose values a script uses as its text. */
  #addText(path: string, audience: Audience): void {
    const key = `text\0${audience}\0${path}`;
    if (this.#followed.has(key)) return;
    this.#followed.add(key);
    this.#queue.push({ path, audience, folder: parentFolder(path), isText: true });
  }

  async #followText(path: string, audience: Audience): Promise<void> {
    const source = await this.#read(path);
    if (source === null || /\.mdx?$/.test(path)) return;
    if (path.endsWith(".json")) {
      this.#addAddresses(findJsonTexts(source));
      return;
    }
    const imports = await this.#readImports(source, path, audience);
    if (!imports) return;
    this.#addAddresses(imports.texts);
    this.#addTextSources([...imports.textSources, ...imports.exportSources], path, audience);
  }

  #addTextSources(specifiers: readonly string[], address: string, audience: Audience): void {
    for (const specifier of specifiers) {
      const { files } = resolveImport(specifier, address, this.#paths, this.#aliases, audience);
      for (const target of files) this.#addText(target, audience);
    }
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
    logger.warn("Skipped a file that is too large or not UTF-8", { path });
  }

  #reportFailure(message: string, path: string, error: unknown): void {
    this.#complete = false;
    logger.warn(message, { path, error: error instanceof Error ? error.message : String(error) });
  }

  /** Add the files that one file imports. */
  async #follow(path: string, audience: Audience, folder: string): Promise<void> {
    const source = await this.#read(path);
    if (source === null) return;
    if (/\.mdx?$/.test(path)) this.#addAddresses(findFrontmatterScripts(source));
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
      this.#serverOnly.add(path);
      this.#browser.delete(path);
      return;
    }

    const imports = await this.#readImports(source, path, audience);
    if (!imports) return;
    const name = path.slice(path.lastIndexOf("/") + 1);
    this.#addImports(imports, folder ? `${folder}/${name}` : name, audience);
  }

  #addImports(imports: FileImports, address: string, audience: Audience): void {
    const aliases = this.#aliases;
    // The browser loads `@/` paths as they are, also when a project alias names another file.
    const lookups = (path: string) => path.startsWith("@/") ? [aliases, NO_ALIASES] : [aliases];
    for (const specifier of [...imports.specifiers, ...imports.named]) {
      for (const lookup of lookups(specifier)) {
        const { files, folder } = resolveImport(specifier, address, this.#paths, lookup, audience);
        for (const target of files) this.#add(target, audience, folder);
      }
    }
    this.#addTextSources(imports.textSources, address, audience);
    let hasComputedImport = imports.unknown > 0;
    for (const prefix of new Set(imports.prefixes)) {
      for (const lookup of lookups(prefix)) {
        const start = resolvePrefix(prefix, address, lookup);
        if (start === null) continue;
        hasComputedImport = true;
        this.#addComputedStart(start, audience);
      }
    }
    if (hasComputedImport && audience === "browser") this.#hasComputedImport = true;
    this.#addAddresses(imports);
    if (imports.data) this.#addDataAddresses(imports.data);
    if (audience === "browser") this.#addWritten(imports.written);
    // The paths in server code complete only the addresses of the same file.
    else this.#completeOwnAddresses(imports);
    if (audience === "browser" && imports.unknown > 0) {
      this.#addCompletion(
        `${COMPUTED_PART}${address}`,
        (path) =>
          lookups(path).map((lookup) =>
            resolveImport(path, address, this.#paths, lookup, "browser")
          ),
      );
    }
  }

  #addCompletion(key: string, complete: CompleteAddress): void {
    if (this.#completions.has(key)) return;
    if (this.#completions.size < MAX_ADDRESS_PATTERNS) this.#completions.set(key, complete);
    else this.#reachedLimit = true;
  }

  /** Keep the paths that can name a project file. */
  #addWritten(paths: readonly string[]): void {
    for (const path of paths) {
      if (!this.#canNameFile(path) || this.#written.has(path)) continue;
      if (this.#written.size < MAX_WRITTEN_PATHS) this.#written.add(path);
      else this.#reachedLimit = true;
    }
  }

  /** It can be a part of a path too, such as `tabs/` or `tabs/ma`. */
  #canNameFile(path: string): boolean {
    return path.split("/").some((part) => {
      const name = part.replace(/\..*$/, "");
      return name !== "" && this.#names.has(name);
    });
  }

  /**
   * Complete addresses with the paths that code names, as in `"/_vf_modules/" + chart`
   * with `const chart = "widgets/chart.js"`. Returns whether more files must be read.
   */
  #completeAddresses(): boolean {
    const { completions, written } = this.#combined;
    const paths = [...this.#written];
    for (const [index, complete] of [...this.#completions.values()].entries()) {
      this.#combine(complete, index < completions ? paths.slice(written) : paths);
    }
    this.#combined = { completions: this.#completions.size, written: paths.length };
    return this.#queue.length > 0;
  }

  #completeOwnAddresses(
    { addressPatterns, written }: Pick<FileImports, "addressPatterns" | "written">,
  ): void {
    for (const pattern of new Set(addressPatterns)) {
      const complete = this.#completePattern(pattern);
      if (complete) this.#combine(complete, written.filter((path) => this.#canNameFile(path)));
    }
  }

  #combine(complete: CompleteAddress, paths: readonly string[]): void {
    for (const path of paths) {
      if (this.#pairs >= MAX_COMBINED_ADDRESSES) {
        this.#reachedLimit = true;
        return;
      }
      const resolved = complete(path);
      this.#pairs += resolved.length;
      const targets = resolved.flatMap(({ files, folder }) =>
        files.map((target) => ({ target, folder }))
      );
      for (const { target, folder } of targets) {
        if (IMPORTABLE_FILE.test(target) && !NEVER_BROWSER_FILE.test(target)) {
          this.#add(target, "browser", folder);
        }
      }
    }
  }

  /** The page can only use the addresses themselves, so other files stay unlisted. */
  #addDataAddresses(data: NonNullable<FileImports["data"]>): void {
    const { addresses, addressPatterns } = data;
    this.#addAddresses({ addresses, addressPatterns: [] });
    this.#completeOwnAddresses(data);
    for (const pattern of new Set(addressPatterns)) this.#addPatternFiles(pattern);
  }

  /** Add every file that a computed import can name. */
  #addComputedStart(start: string, audience: Audience): void {
    const key = `${audience}\0${start}`;
    if (start === "" || this.#computedStarts.has(key)) return;
    this.#computedStarts.add(key);
    for (const target of findImportable(this.#sortedPaths, start)) this.#add(target, audience);
  }

  /** Add what strings and script elements name. */
  #addAddresses({ addresses, addressPatterns }: Addresses): void {
    for (const pattern of new Set(addressPatterns)) this.#addAddressPattern(pattern);
    for (const address of new Set(addresses)) {
      const { files, folder } = resolveAddress(address, this.#paths, "browser");
      for (const target of files) this.#add(target, "browser", folder);
    }
  }

  #addAddressPattern(pattern: string): void {
    this.#hasComputedImport = true;
    this.#addPatternFiles(pattern);
  }

  #addPatternFiles(pattern: string): void {
    const complete = this.#completePattern(pattern);
    if (complete) this.#addCompletion(pattern, complete);
    let split = splitAddressPattern(pattern);
    if (split === null) return;
    // Matching is slow, so a project with very many patterns gets whole folders.
    if (this.#addressPatterns.size >= MAX_ADDRESS_PATTERNS) split = { ...split, name: UNREAD_REST };
    const key = split.folder + split.name;
    if (this.#addressPatterns.has(key)) return;
    this.#addressPatterns.add(key);
    for (const target of resolveAddressPattern(split, this.#sortedPaths)) {
      this.#add(target, "browser");
    }
  }

  #completePattern(pattern: string): CompleteAddress | null {
    if (pattern.length > MAX_SPECIFIER_LENGTH) return null;
    const start = fixedStart(pattern);
    const end = pattern.slice(start.length + 1);
    // A path can only stand for a single missing part.
    if (end.includes(COMPUTED_PART) || end.includes(UNREAD_REST)) return null;
    return (path) => {
      const address = start + (start.endsWith("/") ? path.replace(/^\//, "") : path) + end;
      return this.#namesNoFile(address) ? [] : [resolveAddress(address, this.#paths, "browser")];
    };
  }

  /** Most completed addresses name nothing, which this tells much faster than a lookup. */
  #namesNoFile(address: string): boolean {
    const path = normalizeLogicalPath(address.slice(MODULE_ROOT.length).replace(/[?#].*$/s, ""));
    if (path === null) return true;
    const stem = path.replace(LAST_EXTENSION, "");
    // The module server also looks in and outside a few top folders.
    const inner = stem.slice(stem.indexOf("/") + 1);
    return ![path, stem, inner].some((name) => this.#stems.has(name));
  }

  async #readImports(
    source: string,
    path: string,
    audience: Audience,
  ): Promise<FileImports | null> {
    try {
      return await readFileImports(source, path, audience);
    } catch (error) {
      if (error instanceof UncheckedFileError) this.#provisional = true;
      else this.#reportFailure("Imports could not be read", path, error);
      return null;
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
