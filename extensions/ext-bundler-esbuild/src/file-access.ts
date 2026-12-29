/**
 * Decides which files a build may read from disk.
 *
 * Plugins provide the files of most builds. The bundler reads the others itself, and only
 * from the folders that the caller named.
 *
 * @module extensions/ext-bundler-esbuild/file-access
 */

import type {
  BundleOptions,
  BundlerMessage,
  OnLoadArgs,
  OnLoadResult,
} from "veryfront/extensions/bundler";
import { Buffer } from "node:buffer";
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import process from "node:process";

const REFUSED_FILE =
  "The build may not read this file. It is not in a folder that was named for the build.";
const REFUSED_SETTINGS =
  "The build cannot use this file. It is not in a folder that was named for the build.";
/** The last reference to a source map counts. This one never leads to a file. */
const NO_SOURCE_MAP = "sourceMappingURL=/dev/null/none";
/** The bundler changes a path with one of these names to another path. */
const REWRITTEN_PATH = /[\\/](?:__virtual__|\$\$virtual)(?:[\\/]|$)/i;
const SCRIPTS = new Set(["js", "jsx", "ts", "tsx"]);
const STYLES = new Set(["css", "global-css", "local-css"]);
const CODE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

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

/** Decode the text of a data URL. Bytes that are no valid text do not matter. */
function textOfDataUrl(url: string): string {
  const comma = url.indexOf(",");
  const data = url.slice(comma + 1);
  if (/;base64$/i.test(url.slice(0, comma))) return Buffer.from(data, "base64").toString("utf8");
  const bytes = Buffer.from(data, "utf8").toString("latin1")
    .replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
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
      // deno-lint-ignore no-explicit-any
      setup: (build: any) => {
        build.onLoad({ filter: /.*/, namespace: "file" }, async (args: OnLoadArgs) => {
          if (!await this.allows(args.path)) return { errors: [{ text: REFUSED_FILE }] };
          if (!this.#options.sourcemap || args.with?.type) return null;
          const loader = this.#loaderOf(args.path);
          if (!SCRIPTS.has(loader) && !STYLES.has(loader)) return null;
          const code = await readFile(args.path, "utf8").catch(() => null);
          if (code === null) return null; // esbuild reports a file that it cannot read.
          const contents = this.#withoutMap(code, loader);
          if (contents === code) return null;
          return await load({ contents, loader: "default" }, args);
        });
        if (!this.#options.sourcemap) return;
        build.onLoad({ filter: /.*/, namespace: "dataurl" }, (args: OnLoadArgs) => {
          const loader = /^data:text\/css[;,]/i.test(args.path)
            ? "css"
            : /^data:text\/javascript[;,]/i.test(args.path)
            ? "js"
            : "";
          if (args.with?.type || !loader) return null;
          const code = textOfDataUrl(args.path);
          const contents = this.#withoutMap(code, loader);
          return contents === code ? null : { contents, loader };
        });
      },
    };
  }

  /** Prepare what a plugin loaded. */
  ofPlugin(result: OnLoadResult, args: OnLoadArgs): OnLoadResult {
    const { contents } = result;
    if (contents === undefined || contents === null) return result;
    this.#loaded.add(
      args.namespace === "file" ? resolve(this.#cwd, args.path) : `${args.namespace}:${args.path}`,
    );
    if (!this.#options.sourcemap) return result;
    const code = typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
    const loader = result.loader === "default" ? this.#loaderOf(args.path) : result.loader ?? "js";
    const checked = this.#withoutMap(code, loader);
    return checked === code ? result : { ...result, contents: checked };
  }

  /** Prepare the source that is part of the options. */
  ofOptions(): BundleOptions["stdin"] {
    const { stdin, sourcemap } = this.#options;
    if (!stdin || !sourcemap) return stdin;
    return { ...stdin, contents: this.#withoutMap(stdin.contents, stdin.loader ?? "js") };
  }

  /**
   * Leave out lines of files that the build may not read. The bundler reads settings files, such
   * as package.json, without asking a plugin, and quotes a line that it cannot use.
   */
  async messages(messages: readonly BundlerMessage[]): Promise<BundlerMessage[]> {
    const checked: BundlerMessage[] = [];
    let isRefused = false;
    for (const message of messages) {
      // An import can match many files. One message is enough.
      if (message.text === REFUSED_FILE) {
        if (isRefused) continue;
        isRefused = true;
      }
      const notes = message.notes && await Promise.all(message.notes.map((it) => this.#quote(it)));
      const quoted = message.pluginName ? message : await this.#quote(message);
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

  async #quote<T extends Pick<BundlerMessage, "text" | "location">>(message: T): Promise<T> {
    const { location } = message;
    if (!location || await this.#mayQuote(location.file)) return message;
    return { ...message, text: REFUSED_SETTINGS, location: { ...location, lineText: "" } };
  }

  async #mayQuote(name: string): Promise<boolean> {
    const { stdin } = this.#options;
    const file = name.replace(/#sourceMappingURL$/, "").replace(/ with \{.*\}$/s, "");
    if (stdin && (file === "<stdin>" || file === stdin.sourcefile)) return true;
    const path = resolve(this.#cwd, file);
    if (stdin?.sourcefile && path === resolve(this.#cwd, stdin.sourcefile)) return true;
    return this.#loaded.has(file) || this.#loaded.has(path) || await this.allows(path);
  }

  get #cwd(): string {
    const { absWorkingDir } = this.#options;
    return typeof absWorkingDir === "string" ? absWorkingDir : process.cwd();
  }

  /** The loader that the bundler uses for a file. */
  #loaderOf(path: string): string {
    const name = basename(path);
    const loaders = (this.#options.loader ?? {}) as Record<string, string>;
    for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
      const loader = loaders[name.slice(dot)];
      if (loader) return loader;
    }
    if (extname(name) === "") return loaders[""] ?? "js";
    return CODE_EXTENSION.test(name) ? "js" : /\.css$/i.test(name) ? "css" : "";
  }

  /**
   * Leave out the source map of a file. A build that writes source maps reads the maps of its
   * files, and the sources they name, without asking a plugin.
   */
  #withoutMap(code: string, loader: string): string {
    if (!code.includes("sourceMappingURL=")) return code;
    if (SCRIPTS.has(loader)) return `${code}\n//# ${NO_SOURCE_MAP}\n`;
    return STYLES.has(loader) ? `${code}\n/*# ${NO_SOURCE_MAP} */\n` : code;
  }
}
