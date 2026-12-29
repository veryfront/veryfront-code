/**
 * Finds the project files that an import in server code can name.
 *
 * Server code can use aliases from more places than browser code: Deno and
 * TypeScript settings, `package.json` and import maps. An alias can depend on the
 * file that uses it, so every match counts.
 *
 * @module modules/server/server-import-names
 */

import type { VeryfrontConfig } from "#veryfront/config";
import { NODE_BUILTINS } from "#veryfront/transforms/import-rewriter/node-builtins.ts";
import { normalizeLogicalPath } from "#veryfront/release-assets/project-imports.ts";

const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|mdx)$/;
/** Files that can declare aliases. */
const ALIAS_FILE =
  /(?:^|\/)(?:(?:deno|tsconfig[^/]*|jsconfig[^/]*|package|import[_-]?map)\.jsonc?)$/;
const PACKAGE_VERSION = /^(?:npm:|[\^~<>=v\s]*\d|\*|latest$|next$)/;
const FRAMEWORK_PACKAGE = /^(?:veryfront|@veryfront\/.+|react|react-dom)$/;
/** Settings that can declare aliases in files or ways this module does not read. */
const INDIRECT_ALIASES = /"(?:extends|workspaces?|links|references)"\s*:|\\u/;
const ALIAS_ENTRY = /"([^"\n]+)"\s*:\s*(?:\[\s*)?"([^"\n]+)"/g;
const BUILTINS: ReadonlySet<string> = new Set(NODE_BUILTINS);
/** Longer import paths name no project file. */
const MAX_SPECIFIER_LENGTH = 2_000;
const OTHER_SITE = /^(?:(?:https?|npm|node|jsr|data|bun):|\/\/)/;
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/|$)/i;

interface ServerAlias {
  key: string;
  target: string;
  /** Folder of the file that declares the alias, with a trailing slash. */
  base: string;
}

/** Read every pair that can be an alias, in any section and with or without comments. */
function readAliases(source: string, path: string): ServerAlias[] {
  const base = path.slice(0, path.lastIndexOf("/") + 1);
  return Array.from(source.matchAll(ALIAS_ENTRY), ([, key, target]) => ({
    key: key!,
    target: target!,
    base,
  }));
}

/** Apply one alias. Returns null when it does not cover the specifier. */
function applyAlias(alias: ServerAlias, specifier: string): string | null {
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

export interface ServerImportSources {
  paths: ReadonlySet<string>;
  config?: VeryfrontConfig;
  read: (path: string) => Promise<string | null>;
  /** Find the files that a project path names. */
  resolve: (path: string) => readonly string[];
}

export class ServerImportNames {
  readonly #sources: ServerImportSources;
  readonly #aliases: ServerAlias[];
  /** Packages that a `package.json` in the project describes. */
  readonly #localPackages = new Set<string>();
  /** Packages that a `package.json` depends on. */
  readonly #packages = new Set<string>();
  /** Names of every folder and file, without extensions. */
  readonly #names = new Set<string>();
  /** Files by the last part of their path without an extension, or of their folder. */
  readonly #stems = new Map<string, { stem: string; path: string }[]>();
  /** Text of every file that can declare aliases. */
  #settings = "";
  /** Code that can declare aliases. */
  #code = "";

  private constructor(sources: ServerImportSources) {
    this.#sources = sources;
    const configured = sources.config?.resolve?.importMap;
    this.#aliases = [configured?.imports ?? {}, ...Object.values(configured?.scopes ?? {})]
      .flatMap((imports) =>
        Object.entries(imports).map(([key, target]) => ({ key, target, base: "" }))
      );
    for (const path of sources.paths) {
      for (const name of path.split("/")) this.#names.add(name.replace(/\..*$/, ""));
      const stem = path.replace(SCRIPT_EXTENSION, "");
      this.#addStem(stem, path);
      if (stem.endsWith("/index")) this.#addStem(stem.slice(0, -"/index".length), path);
    }
  }

  static async load(sources: ServerImportSources): Promise<ServerImportNames> {
    const names = new ServerImportNames(sources);
    await names.#readSettings();
    return names;
  }

  /** Add the files a specifier can name. Returns false when none of its aliases names one. */
  addFiles(specifier: string, files: Set<string>): boolean {
    if (specifier.length > MAX_SPECIFIER_LENGTH) return false;
    const hasAlias = this.addAliased(specifier, files);
    const isRelative = /^\.{0,2}\//.test(specifier);
    if (!isRelative && specifier.includes("/") && !this.isPackage(specifier)) {
      this.addNamed(specifier.slice(specifier.indexOf("/") + 1), files);
    }
    return hasAlias;
  }

  addAliased(specifier: string, files: Set<string>): boolean {
    let isFound = false;
    for (const alias of this.#aliases) {
      const target = applyAlias(alias, specifier);
      if (target === null) continue;
      const path = /^(?:@?\/|_vf_modules\/)/.test(target)
        ? target.replace(/^@/, "")
        : alias.base + target;
      // `baseUrl` can move the target to another folder.
      if (!OTHER_SITE.test(target)) this.addNamed(target, files);
      for (const file of this.#sources.resolve(path)) {
        files.add(file);
        isFound = true;
      }
    }
    return isFound;
  }

  /** True when a specifier is known not to name a project file. */
  isPackage(specifier: string): boolean {
    if (OTHER_SITE.test(specifier)) return true;
    const targets = this.#aliases.flatMap((alias) => applyAlias(alias, specifier) ?? []);
    if (targets.some((target) => /^(?:\.{0,2}\/|@\/|file:)/.test(target))) return false;
    if (targets.some((target) => OTHER_SITE.test(target))) return true;
    if (BUILTINS.has(specifier)) return true;
    if (!PACKAGE_NAME.test(specifier) || this.isLocalPackage(specifier)) return false;

    const parts = specifier.split("/");
    const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (this.#packages.has(name) || FRAMEWORK_PACKAGE.test(name)) return true;
    // Without a declaration, nothing in the project may hint at an alias or folder.
    return !this.#names.has(parts[0]!.replace(/^@/, "")) && !this.#code.includes(parts[0]!) &&
      !['"', "/", "\\", "*"].some((end) => this.#settings.includes(`"${parts[0]}${end}`)) &&
      !INDIRECT_ALIASES.test(this.#settings);
  }

  /** True for a package whose own code is in the project. */
  isLocalPackage(specifier: string): boolean {
    const parts = specifier.split("/", 2);
    return this.#localPackages.has(parts[0]!) || this.#localPackages.has(parts.join("/"));
  }

  async #readSettings(): Promise<void> {
    const { paths, read } = this.#sources;
    const texts: string[] = [];
    const code: string[] = [];
    const readFile = async (path: string) => {
      const source = await read(path);
      if (source === null) return;
      texts.push(source);
      const aliases = readAliases(source, path);
      this.#aliases.push(...aliases);
      if (!/(?:^|\/)package\.json$/.test(path)) return;
      for (const { key, target } of aliases) {
        if (key === "name") this.#localPackages.add(target);
        if (PACKAGE_VERSION.test(target)) this.#packages.add(key);
      }
    };
    for (const path of paths) if (ALIAS_FILE.test(path)) await readFile(path);
    // `"importMap": "./maps/server.json"` names one more file.
    for (const { key, target, base } of [...this.#aliases]) {
      const path = key === "importMap" ? normalizeLogicalPath(base + target) : null;
      if (path && paths.has(path)) await readFile(path);
    }
    for (const path of paths) {
      if (path.startsWith("veryfront.config.")) code.push(await read(path) ?? "");
    }
    this.#settings = texts.join("\n");
    this.#code = code.join("\n");
  }

  #addStem(stem: string, path: string): void {
    const name = stem.slice(stem.lastIndexOf("/") + 1);
    const files = this.#stems.get(name) ?? [];
    files.push({ stem: `/${stem}`, path });
    this.#stems.set(name, files);
  }

  /**
   * Add every file whose path ends with this one. An alias may stand for another
   * folder than the one a lookup finds first.
   */
  addNamed(path: string, files: Set<string>): void {
    if (path.length > MAX_SPECIFIER_LENGTH) return;
    const parts = path.split("/").filter((part) => part !== "" && part !== "." && part !== "..");
    const stem = parts.join("/").replace(SCRIPT_EXTENSION, "");
    if (stem === "") return;
    for (const file of this.#stems.get(stem.slice(stem.lastIndexOf("/") + 1)) ?? []) {
      if (file.stem.endsWith(`/${stem}`)) files.add(file.path);
    }
  }
}
