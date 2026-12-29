/**
 * Decides which files a build may read from disk.
 *
 * Plugins provide the files of most builds. The bundler reads the others itself, and only
 * from the folders that the caller named.
 *
 * @module extensions/ext-bundler-esbuild/file-access
 */

import type { BundleOptions, OnLoadArgs, OnLoadResult } from "veryfront/extensions/bundler";
import { Buffer } from "node:buffer";
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const REFUSED_FILE =
  "The build may not read this file. It is not in a folder that was named for the build.";
const SOURCE_MAP_REFERENCE = /([#@][ \t]*sourceMappingURL)=([^ \t\r\n]+)/g;
const EMBEDDED_MAP = /^data:[^,]*,/;
/** Files that can refer to a source map. */
const HAS_SOURCE_MAP = /\.(?:[cm]?[jt]s|[jt]sx|css)$/i;
const CODE_LOADERS = new Set(["js", "jsx", "ts", "tsx", "css", "global-css", "local-css"]);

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

interface SourceMap {
  sourceRoot?: unknown;
  sources?: unknown;
  sourcesContent?: unknown;
  sections?: unknown;
}

/** The sources of a map that the bundler would read from disk. */
function sourcesToRead(map: SourceMap | null): string[] {
  if (map === null || typeof map !== "object") return [];
  const sections = Array.isArray(map.sections) ? map.sections as { map?: SourceMap }[] : [];
  const nested = sections.flatMap((section) => sourcesToRead(section?.map ?? null));
  if (!Array.isArray(map.sources)) return nested;
  const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
  const root = typeof map.sourceRoot === "string" ? map.sourceRoot : "";
  const missing = map.sources.filter((source, index) =>
    typeof source === "string" && typeof contents[index] !== "string"
  ) as string[];
  return [...nested, ...missing.flatMap((source) => root ? [source, `${root}/${source}`] : source)];
}

/** Decode "%2F" and the like, also where the result is not valid text. */
function decoded(address: string): string {
  const bytes = Buffer.from(address, "utf8").toString("latin1")
    .replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** The files that an address in a source map can name. It is a path or a URL. */
function pathsOf(address: string, folder: string): string[] {
  const paths = [address, decoded(address), decoded(address.replace(/[?#].*$/s, ""))]
    .map((path) => resolve(folder, path));
  try {
    const url = new URL(address, pathToFileURL(resolve(folder, "_")));
    if (url.protocol === "file:") {
      const path = decoded(url.pathname);
      paths.push(resolve(sep === "\\" ? path.replace(/^\/(?=[a-z]:)/i, "") : path));
    }
  } catch {
    // The address is no URL.
  }
  return [...new Set(paths)];
}

/** The text of a source map that is part of a file, or null when it cannot be decoded. */
function embeddedMap(address: string): string | null {
  const header = EMBEDDED_MAP.exec(address)?.[0];
  if (header === undefined) return null;
  const data = address.slice(header.length);
  try {
    if (!header.endsWith(";base64,")) return decodeURIComponent(data) || null;
  } catch {
    return null;
  }
  if (!/^[\w+/-]+=*$/.test(data)) return null;
  return Buffer.from(data, "base64").toString("utf8");
}

/** Checks the files that one build reads. */
export class FileAccess {
  readonly #options: BundleOptions;
  readonly #folders = new Map<string, Promise<string | null>>();

  constructor(options: BundleOptions) {
    this.#options = options;
  }

  /** Whether the bundler itself may read a file. Links count as the file they lead to. */
  async allows(path: string): Promise<boolean> {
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
          if (!this.#options.sourcemap || args.with?.type || !this.#mayHaveMap(args.path)) {
            return null;
          }
          const code = await readFile(args.path, "utf8").catch(() => null);
          if (code === null) return null; // esbuild reports a file that it cannot read.
          const contents = await this.#withoutOtherMaps(code, dirname(args.path));
          if (contents === code) return null;
          return await load({ contents, loader: "default", resolveDir: dirname(args.path) }, args);
        });
      },
    };
  }

  #mayHaveMap(path: string): boolean {
    const loaders = Object.entries(this.#options.loader ?? {});
    return HAS_SOURCE_MAP.test(path) ||
      loaders.some(([extension, loader]) => path.endsWith(extension) && CODE_LOADERS.has(loader));
  }

  /** Prepare what a plugin loaded. */
  async ofPlugin(result: OnLoadResult, args: OnLoadArgs): Promise<OnLoadResult> {
    const { contents, loader = "js" } = result;
    if (!this.#options.sourcemap || contents === undefined || contents === null) return result;
    if (loader !== "default" && !CODE_LOADERS.has(loader)) return result;
    const code = typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
    const checked = await this.#withoutOtherMaps(
      code,
      result.resolveDir ?? resolve(this.#cwd, dirname(args.path)),
    );
    return checked === code ? result : { ...result, contents: checked };
  }

  /** Prepare the source that is part of the options. */
  async ofOptions(): Promise<BundleOptions["stdin"]> {
    const { stdin, sourcemap } = this.#options;
    if (!stdin || !sourcemap) return stdin;
    const folder = resolve(this.#cwd, stdin.resolveDir ?? "");
    const file = resolve(folder, stdin.sourcefile ?? "<stdin>");
    let contents = stdin.contents;
    for (const from of new Set([folder, dirname(file)])) {
      contents = await this.#withoutOtherMaps(contents, from);
    }
    return { ...stdin, contents };
  }

  get #cwd(): string {
    const { absWorkingDir } = this.#options;
    return typeof absWorkingDir === "string" ? absWorkingDir : process.cwd();
  }

  /**
   * Leave out references to source maps that need files the build may not read. A build that
   * writes source maps reads those maps, and the sources they name, without asking a plugin.
   */
  async #withoutOtherMaps(code: string, folder: string): Promise<string> {
    if (!code.includes("sourceMappingURL=")) return code;
    let checked = "";
    let end = 0;
    for (const match of code.matchAll(SOURCE_MAP_REFERENCE)) {
      if (await this.#mayReadMap(match[2]!, folder)) continue;
      // The same length, so that all positions stay as they are.
      checked += `${code.slice(end, match.index)}${match[1]} `;
      end = match.index + match[1]!.length + 1;
    }
    return checked + code.slice(end);
  }

  async #mayReadMap(reference: string, folder: string): Promise<boolean> {
    // A block comment can end right after the address.
    const [address = ""] = reference.split("*/", 1);
    const references = address === reference ? [reference] : [reference, address];
    for (const each of references) {
      if (each.startsWith("data:")) {
        const map = embeddedMap(each);
        if (map !== null && !await this.#mayReadSources(map, folder)) return false;
        continue;
      }
      for (const path of pathsOf(each, folder)) {
        if (await realPathOrNull(path) === null) continue; // There is nothing to read.
        if (!await this.allows(path)) return false;
        const map = await readFile(path, "utf8").catch(() => null);
        if (map !== null && !await this.#mayReadSources(map, dirname(path))) return false;
      }
    }
    return true;
  }

  async #mayReadSources(map: string, folder: string): Promise<boolean> {
    let sources: string[];
    try {
      sources = sourcesToRead(JSON.parse(map));
    } catch {
      return false;
    }
    for (const path of new Set(sources.flatMap((source) => pathsOf(source, folder)))) {
      if (await realPathOrNull(path) !== null && !await this.allows(path)) return false;
    }
    return true;
  }
}
