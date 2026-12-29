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
/** A name at the start of a text, up to its end, a folder or a `*`. */
const QUOTED_NAME = /"([^"/\\*\n]+)(?=["/\\*])/g;
const ALIAS_ENTRY = /"([^"\n]+)"\s*:\s*(?:\[\s*)?"([^"\n]+)"/g;
const BUILTINS: ReadonlySet<string> = new Set(NODE_BUILTINS);
/** More aliases with a `*` or a folder take too long to try on every import. */
const MAX_PATTERNS = 1_000;
/** Looking up more matches of aliases takes too long. */
const MAX_MATCHES = 100_000;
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

/** Apply an alias with a `*` or a folder. Returns null when it does not cover the specifier. */
function applyPattern(alias: ServerAlias, specifier: string): string | null {
  // Most aliases do not match, so rule them out first.
  if (!alias.key.startsWith("*") && !specifier.startsWith(alias.key.charAt(0))) return null;
  const [start, end] = alias.key.split("*") as [string, string?];
  if (end !== undefined) {
    if (!specifier.startsWith(start) || !specifier.endsWith(end)) return null;
    const rest = specifier.slice(start.length, specifier.length - end.length);
    return alias.target.replaceAll("*", () => rest);
  }
  return specifier.startsWith(alias.key) ? alias.target + specifier.slice(alias.key.length) : null;
}

interface AliasTarget {
  alias: ServerAlias;
  target: string;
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
  /** Aliases for one name. */
  readonly #exact = new Map<string, ServerAlias[]>();
  /** Aliases with a `*`, or for a folder. */
  readonly #patterns: ServerAlias[] = [];
  /** What the aliases make of each specifier, once every alias is known. */
  readonly #targets = new Map<string, readonly AliasTarget[]>();
  #matches = 0;
  /** Packages that a `package.json` in the project describes. */
  readonly #localPackages = new Set<string>();
  /** Packages that a `package.json` depends on. */
  readonly #packages = new Set<string>();
  /** Names of every folder and file, without extensions. */
  readonly #names = new Set<string>();
  /** Files by every end of their path, without an extension. */
  readonly #stems = new Map<string, string[]>();
  /** Names in files that can declare aliases. */
  readonly #hints = new Set<string>();
  #hasIndirectAliases = false;

  private constructor(sources: ServerImportSources) {
    this.#sources = sources;
    const configured = sources.config?.resolve?.importMap;
    for (const imports of [configured?.imports, ...Object.values(configured?.scopes ?? {})]) {
      for (const [key, target] of Object.entries(imports ?? {})) {
        this.#addAlias({ key, target, base: "" });
      }
    }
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

  /** False when aliases have too many matches to know what an import names. */
  get isKnown(): boolean {
    return this.#patterns.length <= MAX_PATTERNS && this.#matches <= MAX_MATCHES;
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
    const targets = this.#findTargets(specifier);
    this.#matches += targets.length;
    if (!this.isKnown) return false;

    let isFound = false;
    for (const { alias, target } of targets) {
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
    const targets = this.#findTargets(specifier).map(({ target }) => target);
    if (targets.some((target) => /^(?:\.{0,2}\/|@\/|file:)/.test(target))) return false;
    if (targets.some((target) => OTHER_SITE.test(target))) return true;
    if (BUILTINS.has(specifier)) return true;
    if (!PACKAGE_NAME.test(specifier) || this.isLocalPackage(specifier)) return false;

    const parts = specifier.split("/");
    const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (this.#packages.has(name) || FRAMEWORK_PACKAGE.test(name)) return true;
    // Without a declaration, nothing in the project may hint at an alias or folder.
    const hints = [parts[0]!, parts[0]!.split(".", 1)[0]!];
    return !this.#names.has(parts[0]!.replace(/^@/, "")) &&
      !hints.some((hint) => this.#hints.has(hint)) && !this.#hasIndirectAliases;
  }

  /** True for a package whose own code is in the project. */
  isLocalPackage(specifier: string): boolean {
    const parts = specifier.split("/", 2);
    return this.#localPackages.has(parts[0]!) || this.#localPackages.has(parts.join("/"));
  }

  #addAlias(alias: ServerAlias): void {
    if (alias.key.includes("*") || alias.key.endsWith("/")) this.#patterns.push(alias);
    if (alias.key.includes("*")) return;
    const aliases = this.#exact.get(alias.key) ?? [];
    aliases.push(alias);
    this.#exact.set(alias.key, aliases);
  }

  #findTargets(specifier: string): readonly AliasTarget[] {
    let targets = this.#targets.get(specifier);
    if (!targets) {
      targets = this.isKnown ? this.#applyAliases(specifier) : [];
      this.#targets.set(specifier, targets);
    }
    return targets;
  }

  #applyAliases(specifier: string): AliasTarget[] {
    const exact = this.#exact.get(specifier) ?? [];
    const found = exact.map((alias) => ({ alias, target: alias.target }));
    for (const alias of this.#patterns) {
      const target = alias.key === specifier ? null : applyPattern(alias, specifier);
      if (target !== null) found.push({ alias, target });
    }
    return found;
  }

  async #readSettings(): Promise<void> {
    const { paths, read } = this.#sources;
    const maps: string[] = [];
    const readFile = async (path: string) => {
      const source = await read(path);
      if (source === null) return;
      this.#hasIndirectAliases ||= INDIRECT_ALIASES.test(source);
      for (const match of source.matchAll(QUOTED_NAME)) this.#hints.add(match[1]!);
      const aliases = readAliases(source, path);
      for (const alias of aliases) {
        this.#addAlias(alias);
        // `"importMap": "./maps/server.json"` names one more file.
        if (alias.key === "importMap") maps.push(alias.base + alias.target);
      }
      if (!/(?:^|\/)package\.json$/.test(path)) return;
      for (const { key, target } of aliases) {
        if (key === "name") this.#localPackages.add(target);
        if (PACKAGE_VERSION.test(target)) this.#packages.add(key);
      }
    };
    for (const path of paths) if (ALIAS_FILE.test(path)) await readFile(path);
    for (const map of maps.splice(0)) {
      const path = normalizeLogicalPath(map);
      if (path && paths.has(path)) await readFile(path);
    }
    for (const path of paths) {
      if (!path.startsWith("veryfront.config.")) continue;
      for (const [name] of (await read(path) ?? "").matchAll(/[\w@-]+/g)) this.#hints.add(name);
    }
  }

  #addStem(stem: string, path: string): void {
    for (let end = stem; end !== ""; end = end.slice(end.indexOf("/") + 1 || end.length)) {
      const files = this.#stems.get(end) ?? [];
      files.push(path);
      this.#stems.set(end, files);
    }
  }

  /**
   * Add every file whose path ends with this one. An alias may stand for another
   * folder than the one a lookup finds first.
   */
  addNamed(path: string, files: Set<string>): void {
    if (path.length > MAX_SPECIFIER_LENGTH) return;
    const parts = path.split("/").filter((part) => part !== "" && part !== "." && part !== "..");
    const stem = parts.join("/").replace(SCRIPT_EXTENSION, "");
    for (const file of this.#stems.get(stem) ?? []) files.add(file);
  }
}
