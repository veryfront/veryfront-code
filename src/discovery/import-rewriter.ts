/**
 * Import Rewriter
 *
 * Transforms import statements for different runtime environments
 * (Deno, Node.js) and handles veryfront package resolution.
 */

import { ensureDefaultBundlerContracts } from "#veryfront/extensions/bundler/defaults.ts";
import type { ImportSpecifier, ModuleLexer } from "#veryfront/extensions/bundler/module-lexer.ts";
import { resolve as resolveContract } from "#veryfront/extensions/contracts.ts";
import {
  replaceSourceSpans,
  type SourceSpanReplacement,
} from "#veryfront/transforms/mdx/esm-module-loader/utils/source-spans.ts";
import { resolveEarlierFrameworkImport } from "#veryfront/platform/compat/earlier-package-exports.ts";
import { isDenoCompiled, isNode } from "#veryfront/platform/compat/runtime.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import {
  resolveContainedPackagePath,
  resolvePackageExportPath,
  splitPackageSubpath,
} from "#veryfront/transforms/import-rewriter/package-resolution.ts";

export const DISCOVERY_GLOBAL_VERYFRONT_MODULES = [
  "veryfront",
  "veryfront/agent",
  "veryfront/tool",
  "veryfront/platform",
  "veryfront/prompt",
  "veryfront/resource",
  "veryfront/embedding",
  "veryfront/knowledge",
  "veryfront/workflow",
  "veryfront/eval",
  "veryfront/metrics",
  "veryfront/schemas",
  "veryfront/integrations",
  // Reuse the middleware helpers already registered by discovery.
  "veryfront/middleware",
  // Server-side chat upload route handler (app/api/uploads/route.ts).
  "veryfront/chat/uploads",
  // Conversations SDK (`import { Conversation } from "veryfront/conversations"`).
  "veryfront/conversations",
] as const;

interface DenoRewriteOptions {
  compiled?: boolean;
  resolveSpecifier?: (specifier: string) => string;
}

type LiteralImport = ImportSpecifier & { n: string };

// Discovery bundles can contain source code as data, such as a tool seeded by an eval.
// Use offsets from the same bundle for both dependency lookup and replacement.
async function discoveryImports(code: string): Promise<LiteralImport[]> {
  await ensureDefaultBundlerContracts();
  const lexer = resolveContract<ModuleLexer>("ModuleLexer");
  await lexer.init?.();
  return lexer.parse(code).filter((entry): entry is LiteralImport =>
    !!entry.n &&
    !(entry.d === -1 && /^(?:import|export)\s+type\b/.test(code.slice(entry.ss, entry.s)))
  );
}

function specifierEdit(entry: LiteralImport, target: string): SourceSpanReplacement {
  // Static offsets exclude the quotes. Dynamic offsets include them.
  const padding = entry.d === -1 ? 1 : 0;
  return { start: entry.s - padding, end: entry.e + padding, replacement: JSON.stringify(target) };
}

function isVeryfrontSpecifier(specifier: string): boolean {
  return specifier === "veryfront" || specifier.startsWith("veryfront/");
}

function toDestructuredBindings(imports: string): string {
  return imports
    .split(",")
    .map((part) => part.trim().replace(/(?<!\s)\s+as\s+/g, ": "))
    .filter(Boolean)
    .join(", ");
}

function compiledBinding(code: string, entry: LiteralImport): SourceSpanReplacement | undefined {
  if (entry.d !== -1 || !DISCOVERY_GLOBAL_VERYFRONT_MODULES.some((mod) => mod === entry.n)) {
    return;
  }
  const statement = code.slice(entry.ss, entry.se);
  const named = /^import\s*\{([^}]+)\}\s*from\s*/.exec(statement);
  const binding = named
    ? `{ ${toDestructuredBindings(named[1]!)} }`
    : /^import\s*\*\s*as\s+(\w+)\s*from\s*/.exec(statement)?.[1];
  if (!binding) return;
  return {
    start: entry.ss,
    end: code[entry.se] === ";" ? entry.se + 1 : entry.se,
    replacement: `const ${binding} = globalThis.__VERYFRONT_MODULES__[${JSON.stringify(entry.n)}];`,
  };
}

/**
 * True for bare npm imports that need an `npm:` prefix for Deno to resolve
 * them when the discovery module is loaded from a temp directory. Excludes
 * relative paths, absolute URLs, Node built-ins, and the veryfront package
 * (handled by the dedicated rewrites above).
 */
function isUnprefixedNpmSpecifier(specifier: string): boolean {
  if (!specifier) return false;
  if (specifier.startsWith(".") || specifier.startsWith("/")) return false;
  if (specifier.startsWith("npm:") || specifier.startsWith("jsr:")) return false;
  if (specifier.startsWith("node:")) return false;
  if (
    specifier.startsWith("file:") ||
    specifier.startsWith("http:") ||
    specifier.startsWith("https:")
  ) return false;
  return !isVeryfrontSpecifier(specifier);
}

function isNotFoundError(error: unknown): boolean {
  const DenoNotFound = globalThis.Deno?.errors?.NotFound;
  if (DenoNotFound && error instanceof DenoNotFound) return true;
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function resolveRuntimeSpecifierToFileUrl(
  specifier: string,
  resolve: (specifier: string) => string,
): string | null {
  try {
    const resolved = resolve(specifier);
    return resolved && resolved !== specifier ? resolved : null;
  } catch {
    // Leave unknown exports for the runtime to diagnose.
    return null;
  }
}

/**
 * Rewrite imports for Deno runtime
 * - Converts npm package imports to npm: specifier format
 * - Resolves relative imports to absolute file:// URLs
 * - For compiled binaries, rewrites veryfront imports to use globals
 */
export async function rewriteForDeno(
  code: string,
  fileDir: string,
  options: DenoRewriteOptions = {},
): Promise<string> {
  const compiled = options.compiled ?? isDenoCompiled;
  const resolve = options.resolveSpecifier ?? resolveDiscoveryRuntimeImport;
  const edits: SourceSpanReplacement[] = [];
  for (const entry of await discoveryImports(code)) {
    const specifier = entry.n;
    if (specifier.startsWith("../")) {
      edits.push(specifierEdit(entry, `file://${pathHelper.resolve(fileDir, specifier)}`));
    } else if (isVeryfrontSpecifier(specifier)) {
      // Reuse bootstrapped globals where available. Other library entries
      // must resolve from the framework, outside the temporary module.
      const edit = compiled && compiledBinding(code, entry);
      if (edit) {
        edits.push(edit);
        continue;
      }
      const resolved = resolveRuntimeSpecifierToFileUrl(specifier, resolve);
      if (resolved) edits.push(specifierEdit(entry, resolved));
    } else if (isUnprefixedNpmSpecifier(specifier)) {
      edits.push(specifierEdit(entry, `npm:${specifier}`));
    }
  }
  return replaceSourceSpans(code, edits);
}

// Memoizes resolved bare-specifier → file:// URL lookups across all
// `rewriteDiscoveryImports` calls. Keyed by `${projectDir}::${specifier}`.
// Most projects re-resolve the same handful of packages (react, zod,
// pdf-parse, …) across every discovered tool/agent file — without this
// cache, each discovery pass re-reads the same package.json files.
// Bounded so the per-project specifier map cannot grow without limit in a
// long-running server. Only positive resolutions are stored (see below), so
// entries are deterministic and safe to evict/recompute.
const RESOLVED_SPECIFIER_CACHE_MAX_ENTRIES = 1000;
const resolvedSpecifierCache = new LRUCache<string, string>({
  maxEntries: RESOLVED_SPECIFIER_CACHE_MAX_ENTRIES,
});

const NODE_MODULES_VERYFRONT_SEGMENT = "/node_modules/veryfront/";

/**
 * The installed `veryfront` package a resolved framework module belongs to, or
 * `null` when the running framework is not an npm install (source checkouts,
 * `jsr:`/`https:` specifiers).
 */
function getInstalledVeryfrontPackageUrl(moduleUrl: string): string | null {
  if (!moduleUrl.startsWith("file://")) return null;
  const index = moduleUrl.lastIndexOf(NODE_MODULES_VERYFRONT_SEGMENT);
  if (index === -1) return null;
  return moduleUrl.slice(0, index + NODE_MODULES_VERYFRONT_SEGMENT.length - 1);
}

/** @internal Resolve from the same package scope that rewrites discovery modules. */
export function resolveDiscoveryRuntimeImport(specifier: string): string {
  // Only the npm package lacks the import map that keeps earlier imports working.
  const usesPackageExports = isNode || import.meta.url.endsWith(".js");
  return (usesPackageExports ? resolveEarlierFrameworkImport(specifier) : null) ??
    import.meta.resolve(specifier);
}

interface DiscoveryRewriteOptions {
  /**
   * Resolves a bare specifier against the framework instance executing this
   * process. Defaults to `import.meta.resolve`; injectable for tests.
   */
  resolveSpecifier?: (specifier: string) => string;
}

/**
 * Rewrite imports for Node.js runtime
 * - Resolves relative imports to file:// URLs
 * - Resolves npm package imports to their node_modules location
 * - Handles veryfront package resolution
 */
export async function rewriteDiscoveryImports(
  code: string,
  projectDir: string,
  fs: ReturnType<typeof createFileSystem>,
  fileDir: string,
  options: DiscoveryRewriteOptions = {},
): Promise<string> {
  const imports = await discoveryImports(code);
  if (imports.length === 0) return code;
  const targets = new Map<string, string>();
  const veryfrontSpecifiers = new Set<string>();
  const packages = new Set<string>();

  try {
    const { pathToFileURL } = await import("node:url");
    const projectRoot = pathHelper.resolve(projectDir);

    for (const { n: specifier } of imports) {
      if (specifier.startsWith("../")) {
        targets.set(specifier, pathToFileURL(pathHelper.resolve(fileDir, specifier)).href);
      } else if (isVeryfrontSpecifier(specifier)) {
        veryfrontSpecifiers.add(specifier);
      } else if (isUnprefixedNpmSpecifier(specifier)) {
        packages.add(specifier);
      }
    }

    // Resolve a bare specifier (optionally with subpath) to a file:// URL,
    // honoring the package's `exports` map for subpath imports such as
    // `react/jsx-runtime` or `lodash-es/debounce`. Successful resolutions
    // are memoized per (projectDir, specifier); failures are NOT cached
    // so a subsequent `npm install` of the missing dep is picked up
    // without a process restart.
    const resolvePackageToFileUrl = async (specifier: string): Promise<string | null> => {
      const cacheKey = `${projectRoot}::${specifier}`;
      const cached = resolvedSpecifierCache.get(cacheKey);
      if (cached !== undefined) return cached;

      const { name: packageName, subpath } = splitPackageSubpath(specifier);
      let searchDir = projectRoot;

      for (let i = 0; i < 10; i++) {
        const packagePath = pathHelper.resolve(searchDir, "node_modules", packageName);
        const packageJsonPath = pathHelper.join(packagePath, "package.json");

        try {
          const pkgJson = JSON.parse(await fs.readTextFile(packageJsonPath));
          const exportPath = resolvePackageExportPath(pkgJson.exports, subpath);
          if (exportPath === null) return null;

          const entryPoint = exportPath ??
            (subpath === "."
              ? (pkgJson.module ?? pkgJson.main ?? "index.js")
              // No exports entry matched: fall back to joining the subpath
              // onto the package dir (e.g. `dotenv/config.js`).
              : subpath.replace(/^\.\//, ""));

          const normalized = resolveContainedPackagePath(packagePath, entryPoint);
          if (!normalized) return null;

          const resolved = pathToFileURL(normalized).href;
          resolvedSpecifierCache.set(cacheKey, resolved);
          return resolved;
        } catch (_) {
          /* expected: package.json not found at this level, walk up */
          const parent = pathHelper.dirname(searchDir);
          if (parent === searchDir) break;
          searchDir = parent;
        }
      }

      // Intentionally do NOT cache nulls — a missing-then-installed package
      // should be resolvable on the next pass without a process restart.
      return null;
    };

    await Promise.all([...packages].map(async (pkg) => {
      const resolved = await resolvePackageToFileUrl(pkg);
      if (resolved) targets.set(pkg, resolved);
    }));

    const resolveSpecifier = options.resolveSpecifier ?? resolveDiscoveryRuntimeImport;

    type VeryfrontExportSource =
      | { kind: "absent" }
      | { kind: "present"; packagePath: string; exportsMap: unknown };

    const findVeryfrontExportSource = async (): Promise<VeryfrontExportSource> => {
      const nodePackagePath = pathHelper.resolve(projectRoot, "node_modules", "veryfront");
      const vfPackageJsonPath = pathHelper.join(nodePackagePath, "package.json");
      let hasNodePackagePath = false;
      try {
        await fs.stat(nodePackagePath);
        hasNodePackagePath = true;
      } catch (error) {
        if (!isNotFoundError(error)) {
          return { kind: "present", packagePath: nodePackagePath, exportsMap: undefined };
        }

        /* expected: veryfront directory absent, fallback to deno.json search */
      }

      if (hasNodePackagePath) {
        try {
          const packageJsonText = await fs.readTextFile(vfPackageJsonPath);
          const pkgJson = JSON.parse(packageJsonText);
          return { kind: "present", packagePath: nodePackagePath, exportsMap: pkgJson.exports };
        } catch (_) {
          return { kind: "present", packagePath: nodePackagePath, exportsMap: undefined };
        }
      }

      // Search for deno.json in parent directories.
      let searchDir = projectRoot;
      for (let i = 0; i < 5; i++) {
        try {
          const denoJsonPath = pathHelper.join(searchDir, "deno.json");
          const denoJson = JSON.parse(await fs.readTextFile(denoJsonPath));
          if (denoJson.name === "veryfront" && "exports" in denoJson) {
            return {
              kind: "present",
              packagePath: pathHelper.resolve(searchDir),
              exportsMap: denoJson.exports,
            };
          }
        } catch (_) {
          /* expected: deno.json not found at this level */
        }
        const parent = pathHelper.dirname(searchDir);
        if (parent === searchDir) break;
        searchDir = parent;
      }

      return { kind: "absent" };
    };

    const veryfrontExportSource = await findVeryfrontExportSource();

    const resolveVeryfrontExportToFileUrl = (
      specifier: string,
    ): { kind: "resolved"; url: string } | { kind: "rejected" } => {
      if (veryfrontExportSource.kind === "absent") return { kind: "rejected" };

      const subpath = specifier === "veryfront" ? "." : "./" + specifier.replace("veryfront/", "");
      const exportPath = resolvePackageExportPath(veryfrontExportSource.exportsMap, subpath);
      if (!exportPath) return { kind: "rejected" };

      const packagePath = veryfrontExportSource.packagePath;
      const resolvedPath = resolveContainedPackagePath(packagePath, exportPath);
      if (!resolvedPath) return { kind: "rejected" };

      return { kind: "resolved", url: pathToFileURL(resolvedPath).href };
    };

    // Discovery modules are emitted outside the project tree, so they must be
    // bound to the framework instance that is actually executing: registries
    // that discovered primitives land in (extension contracts, tool registry)
    // are module-local to that instance. The project's own package is normally
    // that instance — a project-local CLI launch — and stays preferred.
    //
    // A globally installed CLI runs from a *different* npm install. Binding
    // there would load a second framework instance whose extension contracts
    // were never bootstrapped, so `defineSchema()` throws
    // `Missing extension for contract "SchemaValidator"`, tool discovery aborts
    // for that file, and the project's tools silently never register.
    const projectVeryfrontPackageUrl = veryfrontExportSource.kind === "present"
      ? pathToFileURL(veryfrontExportSource.packagePath).href.replace(/\/$/, "")
      : null;

    for (const specifier of veryfrontSpecifiers) {
      if (veryfrontExportSource.kind === "absent") continue;

      const runtimeUrl = resolveRuntimeSpecifierToFileUrl(specifier, resolveSpecifier);
      const runningPackageUrl = runtimeUrl === null
        ? null
        : getInstalledVeryfrontPackageUrl(runtimeUrl);
      if (
        runtimeUrl !== null &&
        runningPackageUrl !== null &&
        runningPackageUrl !== projectVeryfrontPackageUrl
      ) {
        targets.set(specifier, runtimeUrl);
        continue;
      }

      const result = resolveVeryfrontExportToFileUrl(specifier);
      if (result.kind === "resolved") {
        targets.set(specifier, result.url);
      }
    }

    if (veryfrontExportSource.kind === "absent") {
      for (const specifier of veryfrontSpecifiers) {
        const resolvedUrl = resolveRuntimeSpecifierToFileUrl(specifier, resolveSpecifier);
        if (resolvedUrl) {
          targets.set(specifier, resolvedUrl);
        }
      }
    }
  } catch (_) {
    /* expected: Node.js URL module unavailable in non-Node runtime */
  }

  const edits: SourceSpanReplacement[] = [];
  for (const entry of imports) {
    const target = targets.get(entry.n);
    if (target) edits.push(specifierEdit(entry, target));
  }
  return replaceSourceSpans(code, edits);
}
