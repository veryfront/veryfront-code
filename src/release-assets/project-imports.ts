/** Resolves the imports of project files to the project files they name. */

import type { VeryfrontConfig } from "#veryfront/config";
import { mergeImportMaps } from "#veryfront/modules/import-map/index.ts";
import {
  isFrameworkOwnedImportMapSpecifier,
  normalizeImportMapForRuntime,
} from "#veryfront/modules/import-map/loader.ts";
import { isRuntimeImportMapSpecifier } from "#veryfront/transforms/import-rewriter/strategies/import-map-strategy.ts";
import {
  extractDependencyPinningPathKey,
  isEsmShUrl,
} from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { snapshotImportMap } from "#veryfront/transforms/pipeline/cache-identity.ts";
import { resolveEsmShThroughImportMap } from "#veryfront/transforms/shared/esm-sh-import-map.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";
import { hasControlCharacters } from "./string-validation.ts";

/** Browser module source extensions eligible for transform. */
export const BROWSER_MODULE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".mdx"];
/** Runtime-loadable extensions eligible for server-only import traversal. */
export const SERVER_MODULE_EXTENSIONS = [
  ".json",
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".mdx",
  ".md",
];
/** Directories used as browser graph entry seeds. Imports may reach any project directory. */
export const BROWSER_MODULE_DIRS = ["components/", "layouts/", "lib/", "src/"];
const PROJECT_IMPORT_ROOTS = ["app/", "pages/", ...BROWSER_MODULE_DIRS];

/** True when authored source can be traversed without publishing it to the browser. */
export function isTraversableServerModule(
  path: string,
  extensions: readonly string[] = SERVER_MODULE_EXTENSIONS,
): boolean {
  if (!extensions.some((ext) => path.endsWith(ext))) return false;
  return !/\.d\.(?:ts|mts|cts)$/.test(path);
}

const SCRIPT_EXTENSIONS = new Set([".tsx", ".ts", ".jsx", ".js", ".mjs", ".mdx", ".md"]);

export function resolveKnownModulePathWithExtensions(
  path: string,
  knownPaths: Set<string>,
  extensions: readonly string[],
): string | null {
  const isModuleAddress = /^\/?_vf_modules\//.test(path);
  const normalized = normalizeLogicalPath(
    path
      .replace(/^\/?_vf_modules\//, "")
      .replace(/^\/+/, "")
      .replace(/[?#].*$/s, ""),
  );
  if (!normalized) return null;

  if (normalized.startsWith("_veryfront/")) return null;
  // Only module endpoint addresses carry a transport suffix. Authored filenames
  // may themselves have multiple endings and must retain their exact identity.
  // Addresses keep the source ending before the transport suffix. The exact
  // file wins; an import with another ending falls back like the server render.
  // A bare `.js` module address is the transport suffix of an import without
  // ending, so it resolves in lookup order like the module server.
  const qualified = isModuleAddress && /\.(tsx?|jsx?|mjs|mdx?|json)\.js$/.test(normalized);
  const bareScript = isModuleAddress && !qualified && normalized.endsWith(".js");
  const sourcePath = qualified || bareScript ? normalized.slice(0, -3) : normalized;
  // The transport of an import without ending names no file by itself, so an
  // extensionless file never shadows the module it stands for.
  if (!bareScript && knownPaths.has(sourcePath)) return sourcePath;
  // A script address never falls back to a file of another kind, such as a
  // stylesheet.
  const isScriptAddress = qualified || bareScript ||
    (isModuleAddress && /\.(?:tsx?|jsx?|mjs|mdx?|json)$/.test(sourcePath));
  if (isScriptAddress && !extensions.some((ext) => SCRIPT_EXTENSIONS.has(ext))) {
    return null;
  }

  // A module address names its source ending even where this resolver does
  // not admit it (`X.md.js`), so its stem follows the module server's rules.
  const ownExtension = isModuleAddress
    ? /\.(?:tsx?|jsx?|mjs|mdx?)$/.exec(sourcePath)?.[0]
    : extensions.find((ext) => sourcePath.endsWith(ext));
  // JSON is data, so a JSON module address never falls back to a script.
  if (isModuleAddress && sourcePath.endsWith(".json")) return null;
  const withoutExt = ownExtension ? sourcePath.slice(0, -ownExtension.length) : sourcePath;
  // A script address never resolves to JSON.
  const existingExtension = bareScript ? ".js" : ownExtension;
  let fallbackExtensions = extensions;
  if (existingExtension === ".mjs") {
    // A native .mjs import names only .mjs files, as in the module server.
    fallbackExtensions = [".mjs"];
  } else if (existingExtension !== undefined && existingExtension !== ".json") {
    fallbackExtensions = extensions.filter((ext) => ext !== ".json");
  }
  // Try the named file and the index of its folder first.
  const stems = [withoutExt, `${withoutExt}/index`];
  for (const stem of stems) {
    for (const ext of fallbackExtensions) {
      const candidate = `${stem}${ext}`;
      if (knownPaths.has(candidate)) return candidate;
    }
  }

  // A qualified browser address retains the authored source ending.
  // Match the exact src/ fallback only after the root and its index miss.
  if (
    qualified && ownExtension && /^\.(?:tsx?|jsx?|mjs)$/.test(ownExtension) &&
    extensions.includes(ownExtension)
  ) {
    const source = `src/${sourcePath}`;
    if (knownPaths.has(source)) return source;
  }

  return null;
}

export function resolveKnownModulePath(path: string, knownPaths: Set<string>): string | null {
  return resolveKnownModulePathWithExtensions(path, knownPaths, BROWSER_MODULE_EXTENSIONS);
}

export function resolveKnownServerModulePath(
  path: string,
  knownPaths: Set<string>,
  extensions: readonly string[] = SERVER_MODULE_EXTENSIONS,
): string | null {
  const resolved = resolveKnownModulePathWithExtensions(path, knownPaths, extensions);
  return resolved && isTraversableServerModule(resolved, extensions) ? resolved : null;
}

export function normalizeLogicalPath(path: string): string | null {
  if (path.includes("\\") || hasControlCharacters(path)) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

export function normalizeReleaseModuleSpecifier(specifier: string): string | null {
  const { path } = splitSpecifierSuffix(specifier);
  let pathname = path;
  if (/^https?:\/\//i.test(path) || path.startsWith("//")) {
    try {
      const absolute = new URL(path, "https://veryfront.invalid");
      if (
        (absolute.protocol !== "http:" && absolute.protocol !== "https:") ||
        absolute.username !== "" ||
        absolute.password !== ""
      ) {
        return specifier;
      }
      pathname = absolute.pathname;
    } catch {
      return specifier;
    }
  }

  const extracted = extractDependencyPinningPathKey(pathname);
  if (extracted.malformed) return null;
  return extracted.found ? extracted.pathname : specifier;
}

export function normalizeProjectSpecifier(specifier: string, logicalPath: string): string | null {
  const normalizedSpecifier = normalizeReleaseModuleSpecifier(specifier);
  if (normalizedSpecifier === null) return null;
  if (
    normalizedSpecifier.startsWith("//") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalizedSpecifier) ||
    normalizedSpecifier.startsWith("#")
  ) {
    return null;
  }

  if (normalizedSpecifier.startsWith("/_vf_modules/_veryfront/")) return null;
  if (normalizedSpecifier.startsWith("/_vf_modules/")) return normalizedSpecifier;
  if (normalizedSpecifier.startsWith("_veryfront/")) return null;
  if (normalizedSpecifier.startsWith("@/")) return normalizedSpecifier.slice(2);

  if (normalizedSpecifier.startsWith("./") || normalizedSpecifier.startsWith("../")) {
    const dir = logicalPath.includes("/")
      ? logicalPath.slice(0, logicalPath.lastIndexOf("/"))
      : ".";
    return `${dir}/${normalizedSpecifier}`;
  }

  if (normalizedSpecifier.startsWith("/")) return normalizedSpecifier;

  if (PROJECT_IMPORT_ROOTS.some((dir) => normalizedSpecifier.startsWith(dir))) {
    return normalizedSpecifier;
  }

  return null;
}

export interface ProjectImportAliasResolution {
  readonly matched: boolean;
  readonly path?: string | null;
  readonly external?: string;
}

/**
 * External alias targets reach browser finalization verbatim, and
 * assertFinalModuleImports accepts only parseable absolute URLs. A
 * protocol-relative target such as `//cdn.example/sdk.js` is valid at
 * runtime because the canonical resolver upgrades it to an absolute URL
 * (canonicalizeHttpSpecifier in src/transforms/esm/specifier-resolver.ts).
 * A release asset has no plaintext dev module-server base to inherit a
 * scheme from, so remote executable code always canonicalizes to https --
 * the same scheme the runtime enforces for any host other than a local dev
 * origin.
 */
export function canonicalizeExternalProjectImportAliasTarget(mapped: string): string {
  return mapped.startsWith("//") ? `https:${mapped}` : mapped;
}

function isExternalProjectImportAliasTarget(mapped: string): boolean {
  if (mapped.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(mapped)) return true;
  if (
    mapped.startsWith("./") || mapped.startsWith("../") ||
    mapped.startsWith("/") || mapped.startsWith("@/") ||
    PROJECT_IMPORT_ROOTS.some((directory) => mapped.startsWith(directory))
  ) {
    return false;
  }
  return true;
}

function selectProjectImportAliasKey(
  specifier: string,
  aliases: ReadonlyMap<string, string>,
  key: string | undefined,
): { key: string | undefined; suffix: string } {
  let suffix = "";
  if (
    key === undefined &&
    (specifier.endsWith(".js") || specifier.endsWith(".mjs") || specifier.endsWith(".cjs"))
  ) {
    const base = specifier.replace(/\.[mc]?js$/, "");
    if (aliases.has(base)) key = base;
  }
  if (key === undefined) {
    for (
      let separator = specifier.indexOf("/");
      separator >= 0;
      separator = specifier.indexOf("/", separator + 1)
    ) {
      const candidate = specifier.slice(0, separator + 1);
      if (aliases.has(candidate)) key = candidate;
    }
    if (key !== undefined) suffix = specifier.slice(key.length);
  }
  return { key, suffix };
}

const importTables = new WeakMap<ReadonlyMap<string, string>, Record<string, string>>();

/** Get the aliases as an import map. It is built once, because a project can have many. */
function toImportTable(aliases: ReadonlyMap<string, string>): Record<string, string> {
  let table = importTables.get(aliases);
  if (!table) {
    table = Object.fromEntries(aliases);
    importTables.set(aliases, table);
  }
  return table;
}

export function resolveProjectImportAlias(
  specifier: string,
  aliases: ReadonlyMap<string, string>,
  knownPaths: Set<string>,
  resolveKnownPath: (path: string, knownPaths: Set<string>) => string | null =
    resolveKnownServerModulePath,
  seenKeys: Set<string> = new Set(),
): ProjectImportAliasResolution {
  if (!isRuntimeImportMapSpecifier(specifier)) {
    return { matched: false, path: null };
  }
  let key = aliases.has(specifier) ? specifier : undefined;
  let suffix = "";
  if (key === undefined && isEsmShUrl(specifier)) {
    const esmShMapping = resolveEsmShThroughImportMap(
      specifier,
      undefined,
      toImportTable(aliases),
    );
    if (esmShMapping !== null) {
      if (
        !aliases.has(esmShMapping) && !esmShMapping.startsWith("#") &&
        !/^file:/i.test(esmShMapping) &&
        isExternalProjectImportAliasTarget(esmShMapping)
      ) {
        return {
          matched: true,
          external: canonicalizeExternalProjectImportAliasTarget(esmShMapping),
        };
      }
      return resolveProjectImportAliasTarget(
        specifier,
        esmShMapping,
        aliases,
        knownPaths,
        resolveKnownPath,
        seenKeys,
      );
    }
  }
  const selected = selectProjectImportAliasKey(specifier, aliases, key);
  key = selected.key;
  suffix = selected.suffix;
  if (key === undefined) return { matched: false, path: null };
  if (seenKeys.has(key)) return { matched: true, path: null };
  seenKeys.add(key);

  const mapped = aliases.get(key)! + suffix;
  return resolveProjectImportAliasTarget(
    specifier,
    mapped,
    aliases,
    knownPaths,
    resolveKnownPath,
    seenKeys,
  );
}

function resolveProjectImportAliasTarget(
  specifier: string,
  mapped: string,
  aliases: ReadonlyMap<string, string>,
  knownPaths: Set<string>,
  resolveKnownPath: (path: string, knownPaths: Set<string>) => string | null,
  seenKeys: Set<string>,
): ProjectImportAliasResolution {
  const nested = resolveProjectImportAlias(
    mapped,
    aliases,
    knownPaths,
    resolveKnownPath,
    seenKeys,
  );
  if (nested.matched) {
    return specifier.startsWith("@/") && nested.external !== undefined
      ? { matched: false, path: null }
      : nested;
  }
  if (mapped.startsWith("#")) return { matched: true, path: null };
  if (/^file:/i.test(mapped)) return { matched: true, path: null };
  if (mapped.startsWith("/_vf_modules/") || mapped.startsWith("_vf_modules/")) {
    return { matched: true, path: resolveKnownPath(mapped, knownPaths) };
  }
  if (mapped.startsWith("@/")) {
    return { matched: true, path: resolveKnownPath(mapped.slice(2), knownPaths) };
  }
  if (isExternalProjectImportAliasTarget(mapped)) {
    if (specifier.startsWith("@/")) return { matched: false, path: null };
    return { matched: true, external: canonicalizeExternalProjectImportAliasTarget(mapped) };
  }
  return { matched: true, path: null };
}

export function readReleaseProjectImportAliases(
  sourceByPath: ReadonlyMap<string, string>,
  config: VeryfrontConfig,
): ReadonlyMap<string, string> {
  const source = sourceByPath.get("deno.json");
  const denoImports: Record<string, string> = {};
  if (source !== undefined) {
    try {
      const parsed = JSON.parse(source) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const imports = (parsed as { imports?: unknown }).imports;
        const scopes = (parsed as { scopes?: unknown }).scopes;
        if (imports !== undefined || scopes !== undefined) {
          const snapshot = snapshotImportMap({
            imports: imports ?? {},
            scopes: scopes ?? {},
          });
          Object.assign(denoImports, snapshot.imports ?? {});
        }
      }
    } catch {
      // Optional malformed Deno maps do not override validated config aliases.
    }
  }
  // A project can also declare aliases in veryfront.config.ts under
  // resolve.importMap.imports. loadImportMap merges deno.json first and the
  // config map last at serve time, so the release traversal mirrors that
  // order: a config mapping overrides the deno.json one for the same key.
  const merged = mergeImportMaps(
    { imports: denoImports },
    config.resolve?.importMap ?? {},
  );
  const normalized = normalizeImportMapForRuntime(merged);
  const aliases = new Map<string, string>();
  for (const [key, value] of Object.entries(normalized.imports ?? {})) {
    if (typeof value === "string" && !isFrameworkOwnedImportMapSpecifier(key)) {
      aliases.set(key, value);
    }
  }
  return aliases;
}
