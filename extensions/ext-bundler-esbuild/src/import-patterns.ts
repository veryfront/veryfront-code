/**
 * Decides where the bundler looks for the files of imports that are only known when they run.
 *
 * For an import such as `./lib/${name}.js` the bundler searches a folder on disk before it asks
 * a plugin. A build whose files are not on this computer has nothing to find there, so for a file
 * with such an import the bundler starts in an empty folder. The other imports of that file are
 * resolved from its own folder.
 *
 * @module extensions/ext-bundler-esbuild/import-patterns
 */

import type {
  BundleOptions,
  BundlerMessage,
  OnLoadArgs,
  OnLoadResult,
  OnResolveArgs,
} from "veryfront/extensions/bundler";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { logger } from "veryfront/internal/utils/logger";
import { loaderForPath } from "./short-lines.ts";

/** The name of the plugin, which messages leave out. */
export const IMPORT_PATTERNS = "veryfront-import-patterns";
const UNKNOWN_IMPORT = "The build has an import that it cannot resolve";
const LITERAL = /(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`$\\]*`)\s*[,)]/.source;
/**
 * Code that can have such an import, also in an unusual form such as `(require)(name)` or with
 * escaped letters. The bundler then says what the code has.
 */
const COMPUTED_IMPORT = new RegExp(
  [
    `\\brequire\\b(?!\\s*(?:\\.\\s*[A-Za-z]|\\(\\s*${LITERAL}))`,
    `\\bimport\\s*(?:\\((?!\\s*${LITERAL})|/[/*]|\\.\\s*(?:defer|source|/[/*]|\\\\))`,
    "\\\\u\\{?0*[67]",
  ].join("|"),
);
const UNRESOLVED = /^Could not resolve (?:import(?:\.defer|\.source)?|require)\("(.*)"\)$/s;
const MISSING = /^Could not resolve "(.*)"$/s;
/** A script can handle that nothing is found for these. */
const HANDLED_KINDS = new Set(["require-call", "require-resolve", "dynamic-import"]);
const SCRIPTS = new Set(["js", "jsx", "ts", "tsx"]);
/** An error that the bundler reports for any code that it reads to the end. */
const LAST_ERROR = "\n;{let a;let a}";
/** No folder has this name, so the bundler finds no files in it. */
const NO_FOLDER = "/veryfront-no-folder";
/** The end of a step to the folder above, in printed code. Texts can be put together. */
const STEP_UP = /[."'`}]\.(?=[/"'`$\\])/g;
const MAX_STEPS_UP = 10_000;
/** A folder this far down still has a path that every system accepts. */
const MAX_FOLDERS = 64;
/** The options that decide how a file is read. */
const PARSER_OPTIONS = [
  "define",
  "drop",
  "dropLabels",
  "ignoreAnnotations",
  "jsx",
  "jsxDev",
  "jsxFactory",
  "jsxFragment",
  "jsxImportSource",
  "jsxSideEffects",
  "keepNames",
  "minify",
  "minifyIdentifiers",
  "minifySyntax",
  "minifyWhitespace",
  "platform",
  "pure",
  "treeShaking",
  "tsconfigRaw",
] as const;

/** The options that decide which of its imports a build looks for. */
const OUTPUT_OPTIONS = ["charset", "format", "supported", "target"] as const;

/** Whether code can have an import that is only known when it runs. */
export function mayComputeImports(code: string): boolean {
  return COMPUTED_IMPORT.test(code);
}

type Build = (options: Record<string, unknown>) => Promise<unknown>;
type Answer = {
  errors?: BundlerMessage[];
  warnings?: BundlerMessage[];
  outputFiles?: { text: string }[];
};

/** The part of a path before the first unknown part, up to its last folder. */
function fixedFolder(path: string): string {
  const fixed = path.slice(0, path.indexOf("*"));
  return fixed.slice(0, fixed.lastIndexOf("/") + 1);
}

/** How many folders a path goes up before it goes down. */
function foldersUp(path: string): number {
  return posix.normalize(fixedFolder(path)).split("/").filter((it) => it === "..").length;
}

/** A folder that does not exist, with folders above it that do not exist either. */
function missingFolder(depth: number): string {
  return `${NO_FOLDER}${"/none".repeat(depth + 1)}`;
}

/** Escapes that messages use, but JSON does not have. */
const ESCAPE = /\\(?:x([\da-f]{2})|U([\da-f]{8})|([av])|.)/gs;

/** The path that a message says is missing. The message has it with escapes. */
function missingPath(text: string): string | undefined {
  const path = MISSING.exec(text)?.[1]?.replace(ESCAPE, (all, byte, point, letter) => {
    if (letter) return letter === "a" ? "\\u0007" : "\\u000b";
    if (byte) return `\\u00${byte}`;
    return point ? String.fromCodePoint(parseInt(point, 16)) : all;
  });
  if (path === undefined) return undefined;
  try {
    return JSON.parse(`"${path}"`);
  } catch {
    return path;
  }
}

/** The paths that messages say are missing. */
function missingPaths(messages: readonly BundlerMessage[]): string[] {
  return messages.flatMap(({ text }) => missingPath(text) ?? []);
}

function importKey(kind: string, path: string): string {
  return `${kind} ${path}`;
}

/** The bundler treats an empty setting as one that is left out. */
function isEmpty(setting: string | undefined): setting is "" | undefined {
  return setting === undefined || setting === "";
}

function isAnswer(error: unknown): error is Answer {
  return Array.isArray((error as Answer | null)?.errors);
}

/** Fail as the bundler does. */
function failure(errors: BundlerMessage[]): Error {
  return Object.assign(new Error(errors[0]?.text ?? UNKNOWN_IMPORT), { errors, warnings: [] });
}

/** What the bundler says about the imports of a file that it finds nothing for. */
interface Imports {
  /** Paths with "*" for the parts that are not known. */
  patterns: string[];
  /** The keys of other imports that have to be found: the script handles no failure. */
  required: Set<string>;
}

interface MovedFile {
  /** Its own folder. It is empty for the one that the bundler's process started in. */
  folder: string;
  required: Set<string>;
}

/** Keeps the result of one build independent of the files on this computer. */
export class ImportPatterns {
  readonly #options: BundleOptions;
  readonly #build: Build;
  readonly #hasLocalFiles: boolean;
  /** The empty folders to start in, by the folder that they stand for. */
  readonly #starts = new Map<string, Promise<string>>();
  /** What the empty folders stand for. */
  readonly #moved = new Map<string, MovedFile>();
  #empty: Promise<string> | undefined;

  constructor(options: BundleOptions, build: Build, hasLocalFiles: boolean) {
    this.#options = options;
    this.#build = build;
    this.#hasLocalFiles = hasLocalFiles;
  }

  /** Whether an import comes from a file that starts in an empty folder. */
  isMoved({ resolveDir }: Pick<OnResolveArgs, "resolveDir">): boolean {
    return this.#moved.has(resolveDir);
  }

  /** Resolves the other imports of a file from its own folder. Has to be the first plugin. */
  plugin() {
    return {
      name: IMPORT_PATTERNS,
      // deno-lint-ignore no-explicit-any
      setup: (build: any) => {
        // deno-lint-ignore no-explicit-any
        build.onResolve({ filter: /.*/ }, async ({ path, ...args }: any) => {
          const file = this.#moved.get(args.resolveDir);
          if (!file) return;
          const { errors, ...result } = await build.resolve(path, {
            ...args,
            resolveDir: file.folder,
          });
          if (errors.length === 0) return result;
          // A script can handle a missing file. The bundler then leaves the import as it is.
          const isHandled = HANDLED_KINDS.has(args.kind) &&
            !file.required.has(importKey(args.kind, path)) &&
            errors.every((it: BundlerMessage) => !it.pluginName);
          return isHandled ? { path, external: true } : { errors };
        });
      },
    };
  }

  /** Remove the empty folders. */
  async dispose(): Promise<void> {
    const empty = await this.#empty?.catch(() => null);
    this.#empty = undefined;
    this.#starts.clear();
    if (!empty) return;
    try {
      await rm(empty, { recursive: true, force: true });
    } catch (error) {
      // The build has its result, or its own error, already.
      logger.warn("[ext-bundler-esbuild] Could not remove a temporary folder", {
        code: (error as { code?: string }).code,
      });
    }
  }

  /** Prepare what a plugin loaded, or what the adapter read. */
  async ofPlugin(result: OnLoadResult, args: OnLoadArgs): Promise<OnLoadResult> {
    const { contents, loader, resolveDir } = result;
    if (contents === undefined || contents === null) return result;
    // Without a folder, the bundler uses the one of the file.
    const ownFolder = args.namespace === "file" ? dirname(args.path) : "";
    const folder = isEmpty(resolveDir) ? ownFolder : resolveDir;
    const code = typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
    try {
      const start = await this.#startOf(code, loader, args.path, folder);
      return start === null ? result : { ...result, resolveDir: start };
    } catch (error) {
      if (!isAnswer(error)) throw error;
      return { errors: error.errors } as OnLoadResult;
    }
  }

  /** Prepare the source that is part of the options. */
  async ofOptions(stdin: BundleOptions["stdin"]): Promise<BundleOptions["stdin"]> {
    if (!stdin) return stdin;
    const { contents, loader, sourcefile, resolveDir = "" } = stdin;
    const start = await this.#startOf(contents, loader, sourcefile ?? "", resolveDir);
    if (start === null) return stdin;
    // The bundler names the source after its folder.
    const { absWorkingDir = "" } = this.#options as { absWorkingDir?: string };
    const name = sourcefile && resolve(absWorkingDir, resolveDir, sourcefile);
    return { ...stdin, resolveDir: start, sourcefile: name };
  }

  /** The empty folder that a file has to start in, or null when it can start in its own. */
  async #startOf(
    code: string,
    loader: string | undefined,
    path: string,
    folder: string,
  ): Promise<string | null> {
    if (this.#hasLocalFiles || !this.#options.bundle || !this.#mayCompute(code)) return null;
    const named = isEmpty(loader) ? "js" : loader;
    const kind = named === "default" ? this.#loaderOf(path) : named;
    if (!SCRIPTS.has(kind)) return null;
    const { patterns, required } = await this.#find(code, kind, path);
    if (patterns.length === 0) return null;
    const depth = Math.max(...patterns.map(foldersUp));
    const key = JSON.stringify([depth, folder, path, [...required]]);
    const start = this.#starts.get(key) ?? this.#nameStart(depth);
    this.#starts.set(key, start);
    const name = await start;
    // Something else can have removed it since the last build.
    if (depth <= MAX_FOLDERS) await mkdir(name, { recursive: true });
    this.#moved.set(name, { folder, required });
    return name;
  }

  async #nameStart(depth: number): Promise<string> {
    const index = String(this.#starts.size);
    this.#empty ??= mkdtemp(join(tmpdir(), "vf-imports-")).then((it) => realpath(it));
    const empty = await this.#empty;
    // The bundler reports the import either way.
    if (depth > MAX_FOLDERS) return `${missingFolder(depth)}${join(empty, index)}`;
    return join(empty, index, ...Array.from({ length: depth }, () => basename(empty)));
  }

  #loaderOf(path: string): string {
    const loaders = this.#options.loader as Record<string, string> | undefined;
    if (!basename(path).includes(".")) return loaders?.[""] ?? "js";
    return loaderForPath(path, this.#options) ?? "";
  }

  #mayCompute(code: string): boolean {
    const { define = {} } = this.#options;
    return mayComputeImports(code) ||
      Object.values(define).some((it) => /\brequire\b|\\/.test(String(it)));
  }

  /**
   * Let the bundler name the paths, with "*" for the parts that are not known. It starts in a
   * place where it finds no folder to search.
   */
  async #find(code: string, loader: string, path: string): Promise<Imports> {
    const settings = this.#options as Record<string, unknown>;
    const pick = (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, settings[name]]));
    const quiet = { write: false, logLevel: "silent", logLimit: 0 };
    const options: Record<string, unknown> = { ...pick(PARSER_OPTIONS), ...quiet };
    const stdin = { contents: code, loader, sourcefile: path || "<stdin>" };
    // Printed code has the values of constants, so it shows the longest path.
    let printed = await this.#run({ ...options, stdin });
    if (!printed.outputFiles) {
      const contents = `${code}${LAST_ERROR}`;
      const all = await this.#run({ ...options, stdin: { ...stdin, contents } });
      // The bundler does not read the file to the end, so it searches nothing. It says why.
      if (all.errors?.length === printed.errors?.length) {
        return { patterns: [], required: new Set() };
      }
      // The settings of a project can switch on more syntax.
      const first = printed.errors ?? [];
      options.tsconfigRaw = { compilerOptions: { experimentalDecorators: true } };
      printed = await this.#run({ ...options, stdin });
      if (!printed.outputFiles && !this.#isPlain(code)) throw failure(first);
    }
    const stepsUp = printed.outputFiles
      ? printed.outputFiles[0]?.text.match(STEP_UP)?.length ?? 0
      : code.match(/[.\\]/g)?.length ?? 0;
    if (stepsUp > MAX_STEPS_UP) throw failure([{ text: UNKNOWN_IMPORT }]);
    const kinds = new Map<string, Set<string>>();
    /** Nothing is found for imports of these kinds, which shows whether a script handles that. */
    const look = async (missing: ReadonlySet<string>) =>
      await this.#run({
        ...options,
        ...pick(OUTPUT_OPTIONS),
        bundle: true,
        stdin: { ...stdin, resolveDir: missingFolder(stepsUp) },
        plugins: [{
          name: IMPORT_PATTERNS,
          // deno-lint-ignore no-explicit-any
          setup: (build: any) => {
            build.onResolve({ filter: /.*/ }, ({ path, kind }: OnResolveArgs) => {
              kinds.set(path, (kinds.get(path) ?? new Set()).add(kind));
              return missing.has(kind) ? undefined : { path, external: true };
            });
            build.onLoad({ filter: /.*/ }, () => ({ contents: "" }));
          },
        }],
      });
    const { errors = [], warnings = [] } = await look(HANDLED_KINDS);
    const patterns = [...errors, ...warnings]
      .map(({ text }) => UNRESOLVED.exec(text)?.[1] ?? "")
      .filter((it) => it.includes("*"));
    const paths = missingPaths(errors);
    const required = new Set<string>();
    if (patterns.length === 0 || paths.length === 0) return { patterns, required };
    // A message does not name the kind of the import.
    const used = new Set(paths.flatMap((path) => [...kinds.get(path) ?? HANDLED_KINDS]));
    for (const kind of used) {
      const found = used.size === 1 ? errors : (await look(new Set([kind]))).errors ?? [];
      for (const path of missingPaths(found)) required.add(importKey(kind, path));
    }
    return { patterns, required };
  }

  /** Whether each text in the code is used once at most, so its size limits every path. */
  #isPlain(code: string): boolean {
    const { define = {}, minify, minifySyntax } = this.#options;
    return !minify && !minifySyntax && !/\benum\b/.test(code) &&
      !Object.values(define).some((it) => /[.\\]/.test(String(it)));
  }

  /** Run a check. Its messages say what the bundler found. */
  async #run(options: Record<string, unknown>): Promise<Answer> {
    this.#options.signal?.throwIfAborted();
    try {
      return await this.#build(options) as Answer;
    } catch (error) {
      if (isAnswer(error)) return error;
      throw error;
    }
  }
}
