/**
 * Decides which files a build may read from disk.
 *
 * Plugins provide the files of most builds. The bundler reads the others itself, and only
 * from the folders that the caller named.
 *
 * @module extensions/ext-bundler-esbuild/file-access
 */

import type { OnLoadResult as EsbuildOnLoadResult, PluginBuild } from "esbuild";

import type {
  BundleOptions,
  BundlerMessage,
  OnLoadArgs,
  OnLoadResult,
} from "veryfront/extensions/bundler";
import { Buffer } from "node:buffer";
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, parse, relative, resolve, sep } from "node:path";
import process from "node:process";
import { IMPORT_PATTERNS, mayComputeImports } from "./import-patterns.ts";

const REFUSED_FILE =
  "The build may not read this file. It is not in a folder that was named for the build.";
export const REFUSED_SETTINGS =
  "The build cannot use this file. It is not in a folder that was named for the build.";
/** The last reference to a source map counts. This one never leads to a file. */
const NO_SOURCE_MAP = "sourceMappingURL=/dev/null/none";
/** A source map that is part of the last line of a file. */
const OWN_SOURCE_MAP =
  /\n[ \t]*\/[/*][#@][ \t]*sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,([\w+/]+=*)[ \t]*(?:\*\/)?$/;
/** The bundler changes a path with one of these names to another path. */
const REWRITTEN_PATH = /[\\/](?:__virtual__|\$\$virtual)(?:[\\/]|$)/i;
const SCRIPTS = new Set(["js", "jsx", "ts", "tsx"]);
const STYLES = new Set(["css", "global-css", "local-css"]);
/** The loaders that the bundler uses when the caller sets none. */
const LOADERS: Record<string, string> = {
  "": "js",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".css": "css",
  ".module.css": "local-css",
};
/** Files that the bundler reads itself while it resolves an import. */
const SETTINGS_FILE = /^(?:package|tsconfig|jsconfig)\.json$/i;

function isInside(folder: string, path: string): boolean {
  const relation = relative(folder, path);
  return relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}

async function realPathOrNull(path: string): Promise<string | null> {
  return await realpath(path).catch(() => null);
}

/** The real path of a named folder. Folders that everything on the computer shares do not count. */
async function namedFolder(folder: string): Promise<string | null> {
  const real = await realPathOrNull(folder);
  if (real === null || parse(real).root === real) return null;
  const shared = await Promise.all([tmpdir(), "/tmp", "/var/tmp"].map(realPathOrNull));
  return shared.includes(real) ? null : real;
}

/** Decode the text of a data URL. The bundler reports an address that it cannot decode. */
function textOfDataUrl(url: string): string | null {
  const comma = url.indexOf(",");
  const data = url.slice(comma + 1);
  if (url.slice(0, comma).endsWith(";base64")) {
    const encoded = data.replace(/[\r\n]/g, "");
    const isValid = encoded.length % 4 === 0 && /^[A-Za-z\d+/]*={0,2}$/.test(encoded);
    return isValid ? Buffer.from(encoded, "base64").toString("utf8") : null;
  }
  if (/%(?![\da-f]{2})/i.test(data)) return null;
  const bytes = Buffer.from(data, "utf8").toString("latin1")
    .replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** The reference to use for the source map of a file. It never leads to another file. */
function mapReference(code: string): string {
  const own = OWN_SOURCE_MAP.exec(code.trimEnd())?.[1];
  if (!own) return NO_SOURCE_MAP;
  try {
    const { sources, sourcesContent, names, mappings, sourceRoot } = JSON.parse(
      Buffer.from(own, "base64").toString("utf8"),
    );
    // The bundler reads a source from disk when the map does not have its contents.
    const isComplete = Array.isArray(sources) && Array.isArray(sourcesContent) &&
      sources.every((source, index) =>
        typeof source === "string" && typeof sourcesContent[index] === "string"
      );
    if (!isComplete) return NO_SOURCE_MAP;
    const map = { version: 3, sources, sourcesContent, names, mappings, sourceRoot };
    const encoded = Buffer.from(JSON.stringify(map)).toString("base64");
    return `sourceMappingURL=data:application/json;base64,${encoded}`;
  } catch {
    return NO_SOURCE_MAP;
  }
}

/** Without a loader, a file is a script. */
function loaderOrScript(loader: string | undefined): string {
  return loader === undefined || loader === "" ? "js" : loader;
}

function isCode(loader: string): boolean {
  return SCRIPTS.has(loader) || STYLES.has(loader);
}

/**
 * Change the references to source maps in a style. Each of them starts a comment. The escape has
 * the same value in a text.
 */
export function withoutMapReferences(style: string): string {
  return style.replace(/(\/\*[#@]\s*sourceMappingURL)=/g, "$1\\3d ");
}

/**
 * Leave out a source map that is not complete by itself. A build that writes source maps reads
 * the maps of its files, and the sources they name, without asking a plugin.
 */
function withOwnMap(code: string, loader: string): string {
  if (!code.includes("sourceMappingURL=")) return code;
  const reference = mapReference(code);
  // The last reference counts. It cannot be part of anything else in a valid script.
  if (SCRIPTS.has(loader)) return `${code}\n//# ${reference}\n`;
  // An invalid style can end inside a text or a comment, so its references are changed.
  const style = withoutMapReferences(code);
  return reference === NO_SOURCE_MAP ? style : `${style}\n/*# ${reference} */\n`;
}

/** Failures of the bundler carry their messages. */
interface BuildFailure extends Error {
  errors: BundlerMessage[];
  warnings: BundlerMessage[];
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return error instanceof Error && Array.isArray((error as BuildFailure).errors) &&
    Array.isArray((error as BuildFailure).warnings);
}

/** Describe a failure as esbuild does. */
function describeFailure(errors: BundlerMessage[]): string {
  const lines = errors.slice(0, 5).map(({ text, location, pluginName }) => {
    if (!location) return `\nerror: ${text}`;
    const plugin = pluginName ? `[plugin: ${pluginName}] ` : "";
    return `\n${location.file}:${location.line}:${location.column}: ERROR: ${plugin}${text}`;
  });
  if (errors.length > 5) lines.push("\n...");
  return `Build failed with ${errors.length} error${errors.length === 1 ? "" : "s"}:${
    lines.join("")
  }`;
}

/** Checks the files that one build reads. */
export class FileAccess {
  readonly #options: BundleOptions;
  readonly #folders = new Map<string, Promise<string | null>>();
  /** The files that plugins loaded, as messages name them. */
  readonly #loaded = new Set<string>();

  constructor(options: BundleOptions) {
    this.#options = options;
  }

  /** Whether the bundler itself may read a file. Links count as the file they lead to. */
  async allows(path: string): Promise<boolean> {
    if (REWRITTEN_PATH.test(path)) return false;
    const file = await realPathOrNull(path);
    if (file === null || !await this.#isNamed(file)) return false;
    return await stat(file).then((info) => info.isFile(), () => false);
  }

  async #isNamed(file: string): Promise<boolean> {
    for (const folder of this.#options.readableFolders ?? []) {
      if (!this.#folders.has(folder)) this.#folders.set(folder, namedFolder(folder));
      const real = await this.#folders.get(folder)!;
      if (real !== null && isInside(real, file)) return true;
    }
    return false;
  }

  /** Refuses files that no plugin loaded. Has to come after the plugins of the caller. */
  plugin(load: (result: OnLoadResult, args: OnLoadArgs) => Promise<OnLoadResult>) {
    return {
      name: "veryfront-file-access",
      setup: (build: PluginBuild) => {
        const onLoad = async (args: OnLoadArgs) => {
          const result = await this.#read(args);
          // The framework keeps loader names extensible; esbuild validates its supported names.
          return (result?.contents === undefined ? result : await load(result, args)) as
            | EsbuildOnLoadResult
            | null;
        };
        build.onLoad({ filter: /.*/, namespace: "file" }, onLoad);
        build.onLoad({ filter: /.*/, namespace: "dataurl" }, onLoad);
      },
    };
  }

  /** What to use instead of a file that the bundler would read, or null when it may read it. */
  async #read(args: OnLoadArgs): Promise<OnLoadResult | null> {
    if (args.namespace === "dataurl") return this.#readDataUrl(args);
    if (args.namespace !== "file") return null;
    if (!await this.allows(args.path)) return { errors: [{ text: REFUSED_FILE }] } as OnLoadResult;
    if (!this.#options.sourcemap || args.with?.type) return null;
    const loader = this.#loaderOf(args.path);
    if (!isCode(loader)) return null;
    const code = await readFile(args.path, "utf8").catch(() => null);
    if (code === null) return null; // esbuild reports a file that it cannot read.
    const contents = withOwnMap(code, loader);
    return contents === code ? null : { contents, loader } as OnLoadResult;
  }

  #readDataUrl({ path, with: attributes }: OnLoadArgs): OnLoadResult | null {
    const type = /^data:text\/(css|javascript)[;,]/i.exec(path)?.[1]?.toLowerCase();
    if (attributes?.type || !type) return null;
    const loader = type === "css" ? "css" : "js";
    const code = textOfDataUrl(path);
    if (code === null) return null;
    if (this.#options.sourcemap) return { contents: withOwnMap(code, loader), loader };
    return loader === "js" && mayComputeImports(code) ? { contents: code, loader } : null;
  }

  /** Prepare what a plugin loaded. */
  async ofPlugin(result: OnLoadResult, args: OnLoadArgs): Promise<OnLoadResult> {
    const { contents, errors } = result as OnLoadResult & { errors?: unknown[] };
    if (contents === undefined || contents === null) {
      // The bundler asks no other plugin, and reads the file itself.
      return errors?.length ? result : { ...result, ...await this.#read(args) };
    }
    const isFile = args.namespace === "file";
    const name = isFile ? resolve(this.#cwd, args.path) : `${args.namespace}:${args.path}`;
    if (!isFile || !SETTINGS_FILE.test(basename(name))) this.#loaded.add(name);
    if (!this.#options.sourcemap) return result;
    const code = typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
    const loader = result.loader === "default"
      ? this.#loaderOf(args.path)
      : loaderOrScript(result.loader);
    const checked = isCode(loader) ? withOwnMap(code, loader) : code;
    return checked === code ? result : { ...result, contents: checked, loader } as OnLoadResult;
  }

  /** Prepare the source that is part of the options. */
  ofOptions(): BundleOptions["stdin"] {
    const { stdin, sourcemap } = this.#options;
    if (!stdin || !sourcemap) return stdin;
    const given = stdin.loader as string | undefined;
    const loader = loaderOrScript(
      given === "default" ? this.#loaderOf(stdin.sourcefile ?? "") : given,
    );
    if (!isCode(loader)) return stdin;
    const contents = withOwnMap(stdin.contents, loader);
    return contents === stdin.contents ? stdin : { ...stdin, contents, loader } as typeof stdin;
  }

  /**
   * Leave out lines of files that the build may not read. The bundler reads settings files, such
   * as package.json, without asking a plugin, and quotes a line that it cannot use.
   */
  async messages(messages: readonly BundlerMessage[]): Promise<BundlerMessage[]> {
    const checked: BundlerMessage[] = [];
    let isRefused = false;
    for (const given of messages) {
      const message = given.pluginName === IMPORT_PATTERNS ? { ...given, pluginName: "" } : given;
      // An import can match many files. One message is enough.
      if (message.text === REFUSED_FILE) {
        if (isRefused) continue;
        isRefused = true;
      }
      const notes = message.notes &&
        await Promise.all(message.notes.map((it) => this.#quote(it, message)));
      const quoted = await this.#quote(message, message);
      const isSame = quoted === message &&
        !notes?.some((it, index) => it !== message.notes![index]);
      checked.push(isSame ? message : { ...quoted, notes });
    }
    return checked;
  }

  /** Apply the same to a build that failed. */
  async failure(error: unknown): Promise<void> {
    if (!isBuildFailure(error)) return;
    const { errors, message, stack } = error;
    error.warnings = await this.messages(error.warnings);
    const checked = await this.messages(errors);
    if (checked.length === errors.length && checked.every((it, index) => it === errors[index])) {
      return;
    }
    error.errors = checked;
    error.message = describeFailure(checked);
    error.stack = stack?.replace(message, () => error.message);
  }

  async #quote<T extends Pick<BundlerMessage, "text" | "location">>(
    message: T,
    { pluginName }: BundlerMessage,
  ): Promise<T> {
    const { location } = message;
    if (!location || await this.#mayQuote(location.file)) return message;
    // The text of a plugin is its own. The bundler can add the line that a plugin failed at.
    const text = pluginName ? message.text : REFUSED_SETTINGS;
    return { ...message, text, location: { ...location, lineText: "" } };
  }

  async #mayQuote(name: string): Promise<boolean> {
    if (name.startsWith("<data:")) return true;
    const file = name.replace(/#sourceMappingURL$/, "").replace(/ with \{.*\}$/s, "");
    if (this.#isStdin(file) || this.#isLoaded(file)) return true;
    const path = resolve(this.#cwd, file);
    if (await realPathOrNull(path) !== null) return await this.allows(path);
    // An import can add a query to the name of a file.
    const plain = file.replace(/[?#].*$/s, "");
    return plain !== file &&
      (this.#isLoaded(plain) || await this.allows(resolve(this.#cwd, plain)));
  }

  #isLoaded(file: string): boolean {
    return this.#loaded.has(file) || this.#loaded.has(resolve(this.#cwd, file));
  }

  #isStdin(file: string): boolean {
    const { stdin } = this.#options;
    if (!stdin) return false;
    const { sourcefile = "<stdin>", resolveDir = "" } = stdin;
    if (file === "<stdin>") return true;
    if (SETTINGS_FILE.test(basename(sourcefile))) return false;
    const path = resolve(this.#cwd, file);
    return file === sourcefile || path === resolve(this.#cwd, sourcefile) ||
      path === resolve(this.#cwd, resolveDir, sourcefile);
  }

  get #cwd(): string {
    const { absWorkingDir } = this.#options;
    return typeof absWorkingDir === "string" ? absWorkingDir : process.cwd();
  }

  /** The loader that the bundler uses for a file, or an empty text when it has none. */
  #loaderOf(path: string): string {
    const loaders = {
      ...LOADERS,
      ...this.#options.loader as Record<string, string> | undefined,
    };
    const name = /[^\\/]*$/.exec(path)![0];
    if (!name.includes(".")) return loaders[""]!;
    for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
      const loader = loaders[name.slice(dot)];
      if (loader) return loader;
    }
    return "";
  }
}
