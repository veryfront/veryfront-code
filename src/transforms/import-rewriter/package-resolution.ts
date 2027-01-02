import * as pathHelper from "#veryfront/compat/path";

const supportsModuleSync = (globalThis as {
  process?: { features?: { require_module?: boolean } };
}).process?.features?.require_module === true;

interface PackagePathHelper {
  resolve(packagePath: string, entryPoint: string): string;
}

function normalizePathSeparators(path: string): string {
  return path.replaceAll("\\", "/");
}

// Split `react/jsx-runtime` -> { name: "react", subpath: "./jsx-runtime" } and
// `@scope/pkg/sub/path` -> { name: "@scope/pkg", subpath: "./sub/path" }.
export function splitPackageSubpath(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/");
  const segments = specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1);
  const name = segments.join("/");
  const rest = parts.slice(segments.length).join("/");
  return { name, subpath: rest ? `./${rest}` : "." };
}

export function packageExportCondition(kind: string): "import" | "require" {
  return kind === "require-call" || kind === "require-resolve" ? "require" : "import";
}

// Pick the relative file path from a `package.json#exports` entry, which can
// be a string, a conditional object (`{ import, default, ... }`), or an array.
// An unmatched nested condition falls through. An explicit null blocks that path.
export function pickPackageExportEntry(
  entry: unknown,
  mode: "import" | "require" = "import",
): string | null | undefined {
  if (typeof entry === "string" || entry === null) return entry;
  if (Array.isArray(entry)) return pickExportFallback(entry, mode);
  if (typeof entry === "object") {
    // The package author sets precedence by ordering the condition keys.
    for (const [condition, candidate] of Object.entries(entry)) {
      if (
        condition !== mode && condition !== "node" && condition !== "default" &&
        !(condition === "module-sync" && supportsModuleSync)
      ) continue;
      const match = pickPackageExportEntry(candidate, mode);
      if (match !== undefined) return match;
    }
  }
  return undefined;
}

function pickExportFallback(
  entries: unknown[],
  mode: "import" | "require",
): string | null | undefined {
  if (!entries.length) return null;
  let fallback: null | undefined;
  for (const candidate of entries) {
    const match = pickPackageExportEntry(candidate, mode);
    if (match) return match;
    if (match === null) fallback = null;
  }
  return fallback;
}

// Resolve a subpath (`.` or `./foo/bar`) against a `package.json#exports` map.
// Literal keys win over `./*`-style glob patterns; the longest glob prefix wins.
// Only undefined allows callers to try legacy or require resolution.
export function resolvePackageExportPath(
  exports: unknown,
  subpath: string,
  mode: "import" | "require" = "import",
): string | null | undefined {
  if (exports == null) return undefined;
  if (subpath === ".") {
    if (typeof exports === "string" || Array.isArray(exports)) {
      return pickPackageExportEntry(exports, mode);
    }
    if (typeof exports === "object" && !Object.keys(exports).some((key) => key.startsWith("."))) {
      return pickPackageExportEntry(exports, mode);
    }
  }
  if (typeof exports !== "object") return undefined;
  const map = exports as Record<string, unknown>;

  if (subpath in map) return pickPackageExportEntry(map[subpath], mode);

  return resolveExportPattern(map, subpath, mode);
}

// A blocked root must never fall back to a legacy main or module field.
export function resolvePackageRoot(manifest: Record<string, unknown>): string | null {
  const entry = resolvePackageExportPath(manifest.exports, ".");
  if (entry !== undefined) return entry;
  if (typeof manifest.module === "string" && manifest.module) return manifest.module;
  if (typeof manifest.main === "string" && manifest.main) return manifest.main;
  return "index.js";
}

function resolveExportPattern(
  map: Record<string, unknown>,
  subpath: string,
  mode: "import" | "require",
): string | null | undefined {
  let bestKey: string | null = null;
  let bestPrefixLen = -1;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (subpath.length < prefix.length + suffix.length) continue;
    if (prefix.length > bestPrefixLen) {
      bestKey = key;
      bestPrefixLen = prefix.length;
    }
  }
  if (!bestKey) return undefined;

  const star = bestKey.indexOf("*");
  const captured = subpath.slice(
    bestKey.slice(0, star).length,
    subpath.length - bestKey.slice(star + 1).length,
  );
  const template = pickPackageExportEntry(map[bestKey], mode);
  if (!template) return template;
  return template.replaceAll("*", () => captured);
}

export function resolveContainedPackagePath(
  packagePath: string,
  entryPoint: string,
  helper: PackagePathHelper = pathHelper,
): string | null {
  const resolved = helper.resolve(packagePath, entryPoint);
  const normalizedPackagePath = normalizePathSeparators(packagePath);
  const normalizedResolved = normalizePathSeparators(resolved);
  const packagePathPrefix = normalizedPackagePath.endsWith("/")
    ? normalizedPackagePath
    : `${normalizedPackagePath}/`;
  return normalizedResolved === normalizedPackagePath ||
      normalizedResolved.startsWith(packagePathPrefix)
    ? resolved
    : null;
}
