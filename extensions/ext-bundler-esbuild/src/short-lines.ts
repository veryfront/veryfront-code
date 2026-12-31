/**
 * Rewrites very large generated files of a build with short lines.
 *
 * Some messages of a build are about more than one file, so a check of single
 * files does not cover them. With short lines they stay short.
 *
 * @module extensions/ext-bundler-esbuild/short-lines
 */

import type { OnLoadResult as EsbuildOnLoadResult, Plugin, PluginBuild } from "esbuild";

import type { BundleOptions, OnLoadArgs, OnLoadResult } from "veryfront/extensions/bundler";
import { REFUSED_SETTINGS, withoutMapReferences } from "./file-access.ts";
import { Buffer } from "node:buffer";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import {
  type CheckOptions,
  keyedArguments,
  messageSize,
  needsSourceCheck,
  onlyErrors,
  parserArguments,
  runCheck,
  SourceCheckError,
} from "./source-check.ts";

type Loader = NonNullable<OnLoadResult["loader"]>;
type BuildSettings = BundleOptions & CheckOptions & {
  tsconfig?: string;
  absWorkingDir?: string;
  keepNames?: boolean;
};

const LINE_LIMIT = 100;
/** The most that the messages of a build may take before every file gets short lines. */
const MAX_BUILD_MESSAGE_SIZE = 512 * 1024 * 1024;
/** Files with smaller messages are not worth a process. */
const MIN_MESSAGE_SIZE = 100_000;
const STYLES = new Set(["css", "global-css", "local-css"]);
const SCRIPTS = new Set(["js", "jsx", "ts", "tsx"]);
const MODULE_SYNTAX = /(?:^|[\n;}]|\*\/)[\t ]*(?:import|export)[\s{*"'/]/;
const COMMONJS = /(?<!["'`\w$])(?:module|exports|require)\b(?!["'`])/;
const EXPORTED_NAMES = /^export \{\s*[^\s}]/m;
/** JavaScript that means something else in TypeScript, such as "a < b > (c)". */
const LIKE_TYPE_ARGUMENTS = /<[^<>;=]*>(?:\s*[(`]|[\t ]*\n)/;
/** Characters that mean something else in a file name on esbuild's command line. */
const SPECIAL = /[=*]/g;
const DATA_URL_LOADERS: Record<string, Loader> = {
  "text/javascript": "js",
  "text/css": "css",
  "application/json": "json",
};

const LOADERS = new Map([["mjs", "js"], ["cjs", "js"], ["mts", "ts"], ["cts", "ts"]]);

export function loaderForPath(path: string, options: BundleOptions): string | undefined {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const configured = (options.loader as Record<string, string> | undefined)?.[name.slice(dot)];
    if (configured) return configured;
  }
  if (name.endsWith(".module.css")) return "local-css";
  const extension = name.slice(name.lastIndexOf(".") + 1);
  return LOADERS.get(extension) ?? extension;
}

interface SourceFile {
  code: string;
  loader: string | undefined;
  path: string;
  /** Where the source is from, which decides about the tsconfig.json. */
  origin: "disk" | "plugin" | "options";
}

/** Gives the files of one build short lines where they need them. */
export class ShortLines {
  readonly #settings: BuildSettings;
  readonly #getCommand: () => Promise<readonly string[]>;
  /** esbuild uses no nearby tsconfig.json for a file that a plugin resolved. */
  readonly #resolvedByPlugin = new Set<string>();
  #messageSize = 0;
  #hasLargeFiles = false;

  readonly #mayRead: (path: string) => Promise<boolean>;

  constructor(
    options: BundleOptions,
    getCommand: () => Promise<readonly string[]>,
    mayRead: (path: string) => Promise<boolean>,
  ) {
    this.#mayRead = mayRead;
    this.#settings = options;
    this.#getCommand = getCommand;
  }

  /** Whether the build had a file that needed short lines. */
  get hasLargeFiles(): boolean {
    return this.#hasLargeFiles;
  }

  /** Rewrite the source that is part of the options. esbuild calls no plugin for it. */
  async ofOptions(stdin: BundleOptions["stdin"]): Promise<BundleOptions["stdin"]> {
    if (!stdin) return stdin;
    const { contents: code, loader = "js", sourcefile: path = "<stdin>" } = stdin;
    return { ...stdin, ...await this.#rewrite({ code, loader, path, origin: "options" }) };
  }

  /** Rewrite what a plugin loaded. */
  async ofPlugin(result: OnLoadResult, args: OnLoadArgs): Promise<OnLoadResult> {
    const { contents, loader } = result;
    if (contents === undefined || contents === null) return result;
    const code = typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
    const name = loader === "default" ? loaderForPath(args.path, this.#settings) : loader ?? "js";
    const origin = args.namespace === "file" ? "plugin" : "options";
    // An address has the whole source, which is too long for the command line of a check.
    const path = args.namespace === "dataurl" ? "<data>" : args.path;
    return await this.#load({ code, loader: name, path, origin }, result) ?? result;
  }

  onResolved(path: string): void {
    this.#resolvedByPlugin.add(path);
  }

  /** Rewrites files that no plugin loaded. Has to be the last plugin of a build. */
  plugin(prepare: (result: OnLoadResult, args: OnLoadArgs) => Promise<OnLoadResult>): Plugin {
    const load = async (file: SourceFile, args: OnLoadArgs) => {
      const result = await this.#load(file);
      // The framework keeps loader names extensible; esbuild validates its supported names.
      return (result && await prepare(result, args)) as EsbuildOnLoadResult | null;
    };
    return {
      name: "veryfront-short-lines",
      setup: (build: PluginBuild) => {
        build.onStart(() => {
          this.#messageSize = 0;
        });
        build.onLoad({ filter: /./, namespace: "file" }, async (args: OnLoadArgs) => {
          const { path } = args;
          // An import can name the type of a file, such as "json" or "text".
          const loader = args.with?.type ?? loaderForPath(path, this.#settings);
          if (!isCode(loader)) return null;
          let code: string;
          try {
            code = await readFile(path, "utf8");
          } catch {
            return null; // esbuild reports a file that it cannot read.
          }
          return await load({ code, loader, path, origin: "disk" }, args);
        });
        build.onLoad({ filter: /^data:/, namespace: "dataurl" }, (args: OnLoadArgs) => {
          const { path } = args;
          const isOther = (args.with?.type ?? "json") !== "json";
          const comma = path.indexOf(",");
          const type = path.slice("data:".length, comma);
          const loader = DATA_URL_LOADERS[type.split(";", 1)[0]!];
          if (!loader || isOther || path.length < LINE_LIMIT) return null;
          let code = path.slice(comma + 1);
          try {
            code = type.endsWith(";base64")
              ? Buffer.from(code, "base64").toString("utf8")
              : decodeURIComponent(code);
          } catch {
            return null; // esbuild reports an address that it cannot decode.
          }
          return load({ code, loader, path: "<data>", origin: "options" }, args);
        });
      },
    };
  }

  async #load(file: SourceFile, result: OnLoadResult = {}): Promise<OnLoadResult | null> {
    try {
      const short = await this.#rewrite(file);
      if (!short) return null;
      return { ...result, ...short };
    } catch (error) {
      if (error instanceof SourceCheckError) return { errors: error.errors } as OnLoadResult;
      throw error;
    }
  }

  async #rewrite(file: SourceFile): Promise<{ contents: string; loader: Loader } | null> {
    const { code, loader } = file;
    if (!isCode(loader)) return null;
    const size = messageSize(code);
    const isFull = this.#messageSize + size > MAX_BUILD_MESSAGE_SIZE && size > MIN_MESSAGE_SIZE;
    if (!isFull && !needsSourceCheck(code)) {
      this.#messageSize += size;
      return null;
    }
    this.#hasLargeFiles = true;
    let contents = loader === "json"
      ? shortJson(code)
      : await this.#print(file).catch(async (error: unknown) => {
        // The text of an error about a settings file can quote it.
        const settings = error instanceof SourceCheckError && error.settingsFile;
        if (!settings || await this.#mayRead(settings)) throw error;
        throw new SourceCheckError(REFUSED_SETTINGS, file.path);
      });
    if (this.#settings.sourcemap && STYLES.has(loader)) contents = withOwnReference(contents);
    // A TypeScript file stays a module when all it imports and exports are types.
    if (
      loader.startsWith("ts") && MODULE_SYNTAX.test(code) && !MODULE_SYNTAX.test(contents) &&
      !COMMONJS.test(contents)
    ) contents += "\nexport {};";
    this.#messageSize += contents.length * LINE_LIMIT;
    let printed = loader;
    if (SCRIPTS.has(loader)) {
      // Printed scripts have no types. They keep JSX when the build preserves it.
      // Only in TypeScript may an exported name from another file turn out to be a type.
      const isTypeScript = loader.startsWith("ts") && EXPORTED_NAMES.test(contents) &&
        (!LIKE_TYPE_ARGUMENTS.test(contents) || await this.#isSameInTypeScript(contents));
      printed = (isTypeScript ? "ts" : "js") + (loader.endsWith("x") ? "x" : "");
    }
    return { contents, loader: printed as Loader };
  }

  /** Whether printed JavaScript is known to mean the same when esbuild reads it as TypeScript. */
  async #isSameInTypeScript(code: string): Promise<boolean> {
    const command = await this.#getCommand();
    const { signal } = this.#settings;
    const failed = new AbortController();
    const args = [
      `--line-limit=${LINE_LIMIT}`,
      "--platform=neutral",
      "--jsx=preserve",
      // Without this, TypeScript leaves out imports that nothing uses.
      '--tsconfig-raw={"compilerOptions":{"verbatimModuleSyntax":true}}',
    ];
    const print = (loader: string) =>
      runCheck({
        command,
        args: [`--loader=${loader}`, ...args],
        code,
        size: code.length,
        signal: signal ? AbortSignal.any([signal, failed.signal]) : failed.signal,
        output: true,
      });
    try {
      // Text that is ambiguous in one of the two is printed in a different way, or refused.
      const [script, typeScript] = await Promise.all([print("jsx"), print("tsx")]);
      return script === typeScript;
    } catch {
      // The file was printed, so it can still be built as JavaScript.
      signal?.throwIfAborted();
      return false;
    } finally {
      failed.abort();
    }
  }

  /** Print a file with short lines. Newer syntax stays, and the build itself converts it. */
  async #print({ code, loader, path, origin }: SourceFile): Promise<string> {
    const { absWorkingDir: cwd = process.cwd(), signal, sourcemap, keepNames, define } =
      this.#settings;
    // Printing must not resolve the names of a CSS module yet.
    const name = STYLES.has(loader!) ? "css" : loader;
    const settings = { ...this.#settings, target: undefined, supported: undefined };
    // Any other platform sets process.env.NODE_ENV, which only the build itself may do.
    const args = [`--line-limit=${LINE_LIMIT}`, "--platform=neutral", ...parserArguments(settings)];
    args.push(...keyedArguments("log-override", onlyErrors(this.#settings.logOverride)));
    // Printing replaces the outer "this" of a module, and computes the values of an enum.
    const defined = Object.entries(define ?? {})
      .filter(([key]) => key === "this" || (name!.startsWith("ts") && /\benum\b/.test(code)));
    args.push(...keyedArguments("define", Object.fromEntries(defined)));
    if (sourcemap) args.push("--sourcemap=inline");
    if (keepNames === true) args.push("--keep-names");
    const command = await this.#getCommand();
    const run = { command, size: code.length, file: path, cwd, signal, output: true };
    const printFile = (file: string, tsconfig?: string) => {
      const options = tsconfig ? [...args, `--tsconfig=${tsconfig}`] : [...args];
      if (name === "css") options.push("--loader:.module.css=css");
      return runCheck({ ...run, args: [file, `--loader:${extname(file)}=${name}`, ...options] });
    };

    const isPlain = extname(path) !== "" && path.search(SPECIAL) === -1;
    if (origin === "disk" && isPlain && !this.#resolvedByPlugin.has(path)) {
      const { tsconfig } = this.#settings;
      const printed = await printFile(path, tsconfig && resolve(cwd, tsconfig));
      return sourcemap ? moveSources(printed, cwd, dirname(await realpath(path))) : printed;
    }
    const tsconfig = await this.#findTsconfig(path, origin);
    if (!tsconfig) {
      const options = [`--loader=${name}`, `--sourcefile=${path}`, ...args];
      const printed = await runCheck({ ...run, code, args: options });
      return sourcemap ? moveSources(printed, cwd, dirname(resolve(cwd, path))) : printed;
    }
    // esbuild reads a tsconfig.json only for a source that is a file.
    const dir = await realpath(await mkdtemp(join(tmpdir(), "vf-short-lines-")));
    try {
      const file = join(dir, `${basename(path, extname(path)).replace(SPECIAL, "_")}.${name}`);
      await writeFile(file, code);
      const printed = (await printFile(file, tsconfig)).replaceAll(relative(cwd, file), path);
      return sourcemap ? moveSources(printed, cwd, dir) : printed;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The tsconfig.json that esbuild uses for a file. */
  async #findTsconfig(path: string, origin: SourceFile["origin"]): Promise<string | undefined> {
    const { tsconfig, tsconfigRaw, absWorkingDir = "" } = this.#settings;
    if (tsconfigRaw !== undefined) return;
    if (tsconfig !== undefined) return resolve(absWorkingDir, tsconfig);
    if (origin === "options" || this.#resolvedByPlugin.has(path) || !isAbsolute(path)) return;
    if (/[\\/]node_modules[\\/]/.test(path)) return;
    for (let dir = dirname(path);; dir = dirname(dir)) {
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const file = join(dir, name);
        if (await access(file).then(() => true, () => false)) return file;
      }
      if (dir === dirname(dir)) return;
    }
  }
}

/** Make the sources in the map of a printed file relative to the folder of the file. */
function moveSources(printed: string, from: string, to: string): string {
  const prefix = "sourceMappingURL=data:application/json;base64,";
  const start = printed.lastIndexOf(prefix) + prefix.length;
  if (start < prefix.length) return printed;
  const end = /[^\w+/=]|$/.exec(printed.slice(start))!.index + start;
  const map = JSON.parse(Buffer.from(printed.slice(start, end), "base64").toString("utf8"));
  const sources = (map.sources as (string | null)[]).map((source) =>
    source === null || /^[a-z][\w+.-]+:/i.test(source)
      ? source
      : relative(to, resolve(from, source)).replaceAll("\\", "/")
  );
  const encoded = Buffer.from(JSON.stringify({ ...map, sources })).toString("base64");
  return printed.slice(0, start) + encoded + printed.slice(end);
}

/**
 * Keep only the map that was added to a printed style. Printing leaves out comments between the
 * parts of a value, so the parts can form a new reference.
 */
function withOwnReference(printed: string): string {
  const start = printed.lastIndexOf("\n/*# sourceMappingURL=data:application/json;base64,");
  if (start === -1) return withoutMapReferences(printed);
  return withoutMapReferences(printed.slice(0, start)) + printed.slice(start);
}

function isCode(loader: string | undefined): loader is string {
  return loader !== undefined &&
    (SCRIPTS.has(loader) || STYLES.has(loader) || loader === "json");
}

/** Start new lines after commas and comments. The values stay as they are written. */
function shortJson(code: string): string {
  const parts: string[] = [];
  let start = 0;
  let quote = "";
  let isEscaped = false;
  for (let index = 0; index < code.length; index++) {
    const character = code[index]!;
    if (isEscaped) isEscaped = false;
    else if (quote) {
      if (character === "\\") isEscaped = true;
      else if (character === quote) quote = "";
    } else if (character === '"' || character === "'") quote = character;
    else if (character === "," || (character === "/" && code[index - 1] === "*")) {
      parts.push(code.slice(start, index + 1));
      start = index + 1;
    }
  }
  parts.push(code.slice(start));
  return parts.join("\n");
}
