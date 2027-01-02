import { isCompiledBinary, serverLogger } from "#veryfront/utils";
import { redactedErrorMessage } from "./path-redaction.ts";
import { type FileSystem, realPath } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";
import { resolveEarlierFrameworkImport } from "#veryfront/platform/compat/earlier-package-exports.ts";
import { isDeno, isNode } from "#veryfront/platform/compat/runtime.ts";
import { rewriteNpmImports } from "#veryfront/transforms/npm-import-rewrites.ts";
import {
  resolveContainedPackagePath,
  resolvePackageExportPath,
  resolvePackageRoot,
} from "#veryfront/transforms/import-rewriter/package-resolution.ts";
import { parseImports, replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import {
  getNodeExternalPackagesToResolveForRoute,
  NODE_BUILTINS as ROUTE_NODE_BUILTINS,
  readProjectDependenciesForRoute,
  resolveEsmUserDependenciesForRoute,
  rewriteCompiledUserDependencyImportsForRoute,
  rewriteCompiledVeryfrontImportsForRoute,
  rewriteDenoNodeBuiltinsForRoute,
  rewriteDenoNpmDependencyImportsForRoute,
} from "#veryfront/transforms/import-rewriter/route-adapter.ts";
import type {
  EsmDependencyLocation as RouteEsmDependencyLocation,
} from "#veryfront/transforms/import-rewriter/route-adapter.ts";
import {
  ProjectBoundaryViolationError,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";
import {
  isFrameworkSpecifier,
  resolveWorkerFrameworkModuleUrl,
  type WorkerFrameworkLinkageOptions,
} from "#veryfront/security/sandbox/worker-framework-linkage.ts";
import { cacheSourceRunnerPackages } from "#veryfront/security/sandbox/project-runner-process.ts";
import {
  getHostEnvBoolean,
  WORKER_ISOLATION_PROCESS_ENV,
} from "#veryfront/security/sandbox/worker-pool.ts";

const logger = serverLogger.component("api");
type SourceReader = Pick<FileSystem, "readTextFile">;

/** Node.js built-in module names — shared across the CJS shim, esbuild externals, and Deno rewrites. */
export const NODE_BUILTINS = ROUTE_NODE_BUILTINS;

function splitImportSuffix(specifier: string): { path: string; suffix: string } {
  const queryIndex = specifier.indexOf("?");
  const hashIndex = specifier.indexOf("#");
  const suffixIndex = queryIndex === -1
    ? hashIndex
    : hashIndex === -1
    ? queryIndex
    : Math.min(queryIndex, hashIndex);
  if (suffixIndex === -1) return { path: specifier, suffix: "" };
  return {
    path: specifier.slice(0, suffixIndex),
    suffix: specifier.slice(suffixIndex),
  };
}

export async function readProjectDependencies(
  projectDir: string,
  fs: Pick<FileSystem, "readTextFile">,
): Promise<Map<string, string>> {
  return await readProjectDependenciesForRoute(projectDir, fs);
}

/**
 * The `require` of a route in a compiled Deno binary: the runtime's own
 * `createRequire`, bound to the dependency root, so CommonJS dependencies load with
 * the runtime's resolution and module cache (`exports`, `#imports`, nested
 * `node_modules`, `module.parent`, Node's error codes).
 *
 * The route's own requires, and each CommonJS dependency the route imports
 * (see {@link createNativeCommonJSPlugin}), resolve first and load only a file
 * whose real path is inside the dependency root (VULN-FS-5): a symlinked
 * `node_modules` entry cannot pull in code from outside it. Requires a
 * dependency makes itself are the runtime's own, as on every other runtime.
 *
 * `__vf_native_require` is the loader that the dependency wrappers call.
 */
export function generateCompiledBinaryRequireShim(
  projectDir: string,
  dependencyRoot = projectDir,
): string {
  const safeManifest = JSON.stringify(dependencyRoot + "/package.json");
  const safeProjectRoot = JSON.stringify(pathHelper.resolve(dependencyRoot));

  return `
import { createRequire as __vf_createRequire } from "node:module";
import { realpathSync as __vf_realpathSync } from "node:fs";
import { isAbsolute as __vf_isAbsolute, sep as __vf_sep } from "node:path";
var __vf_nativeRequire = __vf_createRequire(${safeManifest});
// VULN-FS-5: compare canonical paths, so a project reached through a symlink
// still contains its own dependencies.
var __vf_projectRoot = ${safeProjectRoot};
try { __vf_projectRoot = __vf_realpathSync(__vf_projectRoot); } catch (_) { /* expected: the root may not exist yet */ }
function __vf_contained(id, options) {
  var resolved = __vf_nativeRequire.resolve(id, options);
  // A built-in resolves to its name.
  if (!__vf_isAbsolute(resolved)) return resolved;
  var real = __vf_realpathSync(resolved);
  if (real !== __vf_projectRoot && !real.startsWith(__vf_projectRoot + __vf_sep)) {
    throw new Error("CJS loader blocked path outside project: " + JSON.stringify(String(id)));
  }
  return real;
}
function __vf_native_require(id) {
  return __vf_nativeRequire(__vf_contained(id));
}
var require = function (id) { return __vf_native_require(id); };
require.resolve = function (id, options) { return __vf_contained(id, options); };
require.resolve.paths = __vf_nativeRequire.resolve.paths;
require.cache = __vf_nativeRequire.cache;
`.trim();
}

export function getNodeExternalPackagesToResolve(userDeps: Map<string, string>): string[] {
  return getNodeExternalPackagesToResolveForRoute(userDeps);
}

export async function resolveNodePackageToFileUrl(
  projectDir: string,
  packageName: string,
  fs: SourceReader,
  pathToFileURL: typeof import("node:url").pathToFileURL,
): Promise<string | null> {
  const packagePath = pathHelper.join(projectDir, "node_modules", packageName);
  const packageJsonPath = pathHelper.join(packagePath, "package.json");

  try {
    const pkgJson = JSON.parse(await fs.readTextFile(packageJsonPath));
    const entryPoint = resolvePackageRoot(pkgJson);
    if (!entryPoint) return null;
    const target = resolveContainedPackagePath(pathHelper.resolve(packagePath), entryPoint);
    return target ? pathToFileURL(target).href : null;
  } catch (error) {
    rethrowProjectBoundaryViolation(error);
    /* expected: package.json may not exist or be invalid */
    return null;
  }
}

export type EsmDependencyLocation = RouteEsmDependencyLocation;

/**
 * Identify the subset of user dependencies that are ESM-only and resolve each
 * to file:// URLs so the compiled-binary loader can import them as real ES
 * modules instead of transpiling them to CommonJS. CJS dependencies are omitted
 * and continue to load through the `createRequire`-based shim.
 */
export async function resolveEsmUserDependencies(
  projectDir: string,
  fs: SourceReader,
  userDeps: Map<string, string>,
): Promise<Map<string, EsmDependencyLocation>> {
  return await resolveEsmUserDependenciesForRoute(projectDir, fs, userDeps);
}

export async function loadVeryfrontExportsMap(
  projectDir: string,
  fs: SourceReader,
): Promise<Record<string, unknown>> {
  const vfPackagePath = pathHelper.join(projectDir, "node_modules", "veryfront");
  const vfPackageJsonPath = pathHelper.join(vfPackagePath, "package.json");

  try {
    const pkgJson = JSON.parse(await fs.readTextFile(vfPackageJsonPath));
    return pkgJson.exports || {};
  } catch (error) {
    rethrowProjectBoundaryViolation(error);
    logger.debug("Could not read veryfront package.json");
    return {};
  }
}

/** Resolve a filename only. The caller validates the target against its source snapshot. */
export async function resolveNativePackagePath(
  importer: string,
  specifier: string,
): Promise<string> {
  const { createRequire } = await import("node:module");
  return createRequire(importer).resolve(specifier);
}

export async function rewriteNodeExternalImports(
  code: string,
  projectDir: string,
  fs: SourceReader,
  userDeps: Map<string, string>,
  options: {
    loadRunningPackage?: () => Promise<RunningVeryfrontPackage | null>;
    dependencyRoot?: string;
  } = {},
): Promise<string> {
  const dependencyRoot = options.dependencyRoot ?? projectDir;
  const { pathToFileURL } = await import("node:url");
  const replacements = new Map<string, string>();

  // These logs name specifiers, not their targets: a target is an absolute
  // file URL into the host's node_modules.
  logger.debug("Rewriting external imports for Node.js");

  const importedSpecifiers = new Set(
    (await parseImports(code))
      .map((imp) => imp.n)
      .filter((specifier): specifier is string => typeof specifier === "string"),
  );
  const packages = getNodeExternalPackagesToResolve(userDeps);

  for (const specifier of importedSpecifiers) {
    const pkg = packages.find((name) => specifier === name || specifier.startsWith(`${name}/`));
    if (!pkg) continue;

    const { path: specifierPath, suffix } = splitImportSuffix(specifier);
    const subpath = specifierPath.slice(pkg.length);
    if (options.dependencyRoot !== undefined) {
      const packageDir = pathHelper.resolve(dependencyRoot, "node_modules", pkg);
      let manifest;
      try {
        manifest = JSON.parse(await fs.readTextFile(pathHelper.join(packageDir, "package.json")));
      } catch (error) {
        rethrowProjectBoundaryViolation(error);
        continue;
      }
      const key = subpath ? `.${subpath}` : ".";
      let entry: string | undefined;
      if (manifest.exports !== undefined) {
        const target = resolvePackageExportPath(manifest.exports, key);
        if (target === null) continue;
        entry = target;
      } else {
        entry = subpath ? `.${subpath}` : manifest.module || manifest.main || "index.js";
      }
      if (!entry || manifest.exports === undefined) {
        try {
          const resolved = await resolveNativePackagePath(
            pathHelper.resolve(dependencyRoot, "package.json"),
            specifierPath,
          );
          await fs.readTextFile(resolved);
          const canonicalRoot = await realPath(dependencyRoot);
          const logical = pathHelper.resolve(
            dependencyRoot,
            pathHelper.relative(canonicalRoot, resolved),
          );
          await fs.readTextFile(logical);
          replacements.set(specifier, `${pathToFileURL(logical).href}${suffix}`);
          continue;
        } catch (error) {
          rethrowProjectBoundaryViolation(error);
        }
      }
      if (!entry) continue;
      const target = resolveContainedPackagePath(packageDir, entry);
      if (!target) throw new ProjectBoundaryViolationError("Import escapes the project directory");
      let resolved = target;
      if (manifest.exports === undefined) {
        const candidates = [
          target,
          `${target}.js`,
          `${target}.cjs`,
          `${target}.mjs`,
          pathHelper.join(target, "index.js"),
          pathHelper.join(target, "index.cjs"),
          pathHelper.join(target, "index.mjs"),
        ];
        let found = false;
        for (const candidate of candidates) {
          try {
            await fs.readTextFile(candidate);
            resolved = candidate;
            found = true;
            break;
          } catch (error) {
            rethrowProjectBoundaryViolation(error);
          }
        }
        if (!found) continue;
      } else {
        await fs.readTextFile(target);
      }
      replacements.set(specifier, `${pathToFileURL(resolved).href}${suffix}`);
      continue;
    }
    if (subpath) {
      // The subpath comes from the handler source; reject any that escape the
      // package directory (e.g. "pkg/../../secret") by leaving the import
      // untouched so it fails to resolve rather than reading outside
      // node_modules.
      const packageDir = pathHelper.resolve(dependencyRoot, "node_modules", pkg);
      const target = resolveContainedPackagePath(packageDir, `.${subpath}`);
      if (!target) {
        logger.warn(`Skipping subpath import that escapes package directory: ${specifier}`);
        continue;
      }
      const resolvedSubpath = `${pathToFileURL(target).href}${suffix}`;
      logger.debug(`Resolved ${specifier} to a project package file`);
      replacements.set(specifier, resolvedSubpath);
      continue;
    }

    const resolvedUrl = await resolveNodePackageToFileUrl(dependencyRoot, pkg, fs, pathToFileURL);
    if (!resolvedUrl) continue;
    logger.debug(`Resolved ${pkg} to a project package`);
    replacements.set(specifier, resolvedUrl);
  }

  const veryfrontSpecifiers = [...importedSpecifiers].filter(
    (specifier) => specifier === "veryfront" || specifier.startsWith("veryfront/"),
  );

  if (veryfrontSpecifiers.length > 0) {
    // A route's `veryfront/*` import must land on the SAME module instance the
    // server is running, or the route gets a second, empty copy of every
    // registry (`toolRegistry.get()` returns undefined for tools the server has
    // loaded). The project's node_modules copy is only the same instance by
    // coincidence — a global install, an npx cache, or a hoisted monorepo store
    // all break it. The Deno path already resolves against the running package.
    const runningPackage = await (options.loadRunningPackage ?? loadRunningVeryfrontPackage)();
    let projectExports: Record<string, unknown> | undefined;

    // Fallback for a subpath the running copy does not export — an older global
    // CLI against a newer project dependency. A split instance still beats a
    // bare specifier the temp handler module cannot resolve at all.
    const resolveFromProjectCopy = async (specifier: string, subpath: string): Promise<void> => {
      projectExports ??= await loadVeryfrontExportsMap(dependencyRoot, fs);
      const exportEntry = resolvePackageExportPath(projectExports, subpath);
      if (!exportEntry) {
        if (subpath !== ".") logger.warn(`No export found for ${subpath}`);
        return;
      }

      const vfPackagePath = pathHelper.join(dependencyRoot, "node_modules", "veryfront");
      const resolvedPath = resolveContainedPackagePath(
        pathHelper.resolve(vfPackagePath),
        exportEntry,
      );
      if (!resolvedPath) return;
      if (options.dependencyRoot !== undefined) await fs.readTextFile(resolvedPath);
      logger.debug(`Resolved ${specifier} from the project's veryfront copy`);
      replacements.set(specifier, pathToFileURL(resolvedPath).href);
    };

    for (const specifier of veryfrontSpecifiers) {
      const subpath = specifier === "veryfront" ? "." : "./" + specifier.slice("veryfront/".length);

      if (runningPackage) {
        const earlier = await resolveEarlierImportForProject(
          specifier,
          runningPackage,
          dependencyRoot,
          fs,
        );
        if (earlier) {
          replacements.set(specifier, earlier);
          continue;
        }
        try {
          const resolved = resolveVeryfrontPackageExport(specifier, runningPackage);
          logger.debug(`Resolved ${specifier} from the running package`);
          replacements.set(specifier, resolved);
          continue;
        } catch (error) {
          if (error instanceof BlockedVeryfrontExport) continue;
          logger.warn(
            `Running package does not export ${specifier} (${redactedErrorMessage(error)}); ` +
              `falling back to the project copy`,
          );
        }
      }

      await resolveFromProjectCopy(specifier, subpath);
    }
  }

  if (replacements.size === 0) return code;

  return await replaceSpecifiers(code, (specifier) => replacements.get(specifier));
}

export function rewriteCompiledBinaryVeryfrontImports(
  code: string,
  shims?: Map<string, string>,
): Promise<string> {
  return rewriteCompiledVeryfrontImportsForRoute(code, shims);
}

export function rewriteCompiledBinaryUserDependencyImports(
  code: string,
  userDeps: Map<string, string>,
  esmDeps: Map<string, EsmDependencyLocation> = new Map(),
): string {
  return rewriteCompiledUserDependencyImportsForRoute(code, userDeps, esmDeps);
}

export async function rewriteDenoNpmDependencyImports(
  code: string,
  projectDir: string,
  fs: SourceReader,
  userDeps: Map<string, string>,
  forWorker = false,
  dependencyRoot?: string,
): Promise<string> {
  if (dependencyRoot !== undefined) {
    return await rewriteNodeExternalImports(code, projectDir, fs, userDeps, { dependencyRoot });
  }
  const packages = forWorker && getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV)
    ? new Set<string>()
    : undefined;
  const source = await rewriteDenoNpmDependencyImportsForRoute(
    code,
    projectDir,
    fs,
    userDeps,
    packages,
  );
  if (packages?.size) await cacheSourceRunnerPackages([...packages]);
  return source;
}

export function rewriteDenoNodeBuiltinImports(code: string): string {
  return rewriteDenoNodeBuiltinsForRoute(code);
}

export interface RunningVeryfrontPackage {
  packageUrl: URL;
  exports: Record<string, unknown>;
}

let runningVeryfrontPackage: Promise<RunningVeryfrontPackage | null> | null = null;

/**
 * Read the package.json of the veryfront copy that is currently executing.
 * Deno reads it directly; Node needs `node:fs`, and Node is exactly where this
 * matters — the npm CLI falls back to the packaged ESM build.
 */
async function readRunningPackageJson(packageUrl: URL): Promise<string> {
  if (isDeno) return await Deno.readTextFile(packageUrl);
  const [{ readFile }, { fileURLToPath }] = await Promise.all([
    import("node:fs/promises"),
    import("node:url"),
  ]);
  return await readFile(fileURLToPath(packageUrl), "utf8");
}

function loadRunningVeryfrontPackage(): Promise<RunningVeryfrontPackage | null> {
  runningVeryfrontPackage ??= (async () => {
    const packageUrl = new URL("../../../../../package.json", import.meta.url);
    try {
      const raw = await readRunningPackageJson(packageUrl);
      const pkg = JSON.parse(raw) as { name?: unknown; exports?: unknown };
      if (pkg.name !== "veryfront" || !pkg.exports || typeof pkg.exports !== "object") {
        return null;
      }
      return {
        packageUrl,
        exports: pkg.exports as Record<string, unknown>,
      };
    } catch {
      return null;
    }
  })();
  return runningVeryfrontPackage;
}

/**
 * The module an earlier framework import loaded, for a project without its own
 * `veryfront` package. A project that has one gets the package exports.
 */
async function resolveEarlierImportForProject(
  specifier: string,
  runningPackage: RunningVeryfrontPackage,
  projectDir: string,
  fs: SourceReader,
): Promise<string | null> {
  const earlier = resolveEarlierFrameworkImport(
    specifier,
    new URL("esm/src/platform/compat/module.js", runningPackage.packageUrl).href,
  );
  if (!earlier) return null;
  try {
    const projectExports = await loadVeryfrontExportsMap(projectDir, fs);
    return Object.keys(projectExports).length === 0 ? earlier : null;
  } catch (error) {
    // A package linked from outside the project is still the project's own.
    if (error instanceof ProjectBoundaryViolationError) return null;
    throw error;
  }
}

async function resolveDenoVeryfrontImport(
  specifier: string,
  projectDir: string,
  fs: SourceReader,
  loadRunningPackage: () => Promise<RunningVeryfrontPackage | null>,
): Promise<string> {
  const runningPackage = await loadRunningPackage();
  if (!runningPackage) return import.meta.resolve(specifier);

  return await resolveEarlierImportForProject(specifier, runningPackage, projectDir, fs) ??
    resolveVeryfrontPackageExport(specifier, runningPackage);
}

class BlockedVeryfrontExport extends TypeError {}

export function resolveVeryfrontPackageExport(
  specifier: string,
  runningPackage: RunningVeryfrontPackage,
): string {
  const exportKey = specifier === "veryfront" ? "." : `./${specifier.slice("veryfront/".length)}`;
  const exportPath = resolvePackageExportPath(runningPackage.exports, exportKey);
  if (exportPath === null) {
    throw new BlockedVeryfrontExport(`Veryfront package blocks ${exportKey}`);
  }
  if (!exportPath) {
    throw new TypeError(`Veryfront package does not export ${exportKey}`);
  }

  const packageRoot = new URL("./", runningPackage.packageUrl);
  const resolved = new URL(exportPath, packageRoot);
  if (!resolved.href.startsWith(packageRoot.href)) {
    throw new TypeError(`Veryfront package export escapes its package root: ${exportKey}`);
  }
  return resolved.href;
}

export async function rewriteDenoVeryfrontImports(
  code: string,
  projectDir: string,
  fs: SourceReader,
  options: {
    loadRunningPackage?: () => Promise<RunningVeryfrontPackage | null>;
  } = {},
): Promise<string> {
  const loadRunningPackage = options.loadRunningPackage ?? loadRunningVeryfrontPackage;
  const replacements = new Map<string, string>();

  for (const imported of await parseImports(code)) {
    const specifier = imported.n;
    if (
      typeof specifier !== "string" ||
      (specifier !== "veryfront" && !specifier.startsWith("veryfront/"))
    ) {
      continue;
    }

    replacements.set(
      specifier,
      await resolveDenoVeryfrontImport(specifier, projectDir, fs, loadRunningPackage),
    );
  }

  if (replacements.size === 0) return code;
  return await replaceSpecifiers(code, (specifier) => replacements.get(specifier));
}

/** Where rewritten route source is evaluated, which decides how it links the framework. */
export type FrameworkLinkage = "host" | "worker";

export interface RewriteExternalImportsOptions {
  /** Installed package root; the reader must enforce this root boundary. */
  dependencyRoot?: string;
  /**
   * `host` (default) source is imported from a temp file in the host realm.
   * `defer` keeps bare imports in the host cache until the loader writes its sidecars.
   * `worker` source is imported by a project worker from a `data:` URL.
   */
  frameworkLinkage?: FrameworkLinkage | "defer";
  /** Override compiled-binary detection, for tests. */
  compiled?: boolean;
  /** Override framework module resolution for worker linkage, for tests. */
  workerFrameworkLinkage?: WorkerFrameworkLinkageOptions;
}

/**
 * Link `veryfront` imports in worker-bound source of a compiled binary to the
 * embedded framework modules' absolute URLs. Every framework import must
 * resolve inside the worker's framework read scope, or preparation fails.
 */
export async function linkCompiledWorkerVeryfrontImports(
  code: string,
  options: WorkerFrameworkLinkageOptions = {},
): Promise<string> {
  const replacements = new Map<string, string>();
  for (const imported of await parseImports(code)) {
    const specifier = imported.n;
    if (typeof specifier !== "string" || !isFrameworkSpecifier(specifier)) continue;
    if (replacements.has(specifier)) continue;
    replacements.set(specifier, resolveWorkerFrameworkModuleUrl(specifier, options));
  }

  if (replacements.size === 0) return code;
  return await replaceSpecifiers(code, (specifier) => replacements.get(specifier));
}

export async function rewriteExternalImports(
  code: string,
  projectDir: string,
  fs: SourceReader,
  userDeps: Map<string, string> = new Map(),
  options: RewriteExternalImportsOptions = {},
): Promise<string> {
  let transformed = code;
  const compiled = options.compiled ?? isCompiledBinary();

  if (isNode) {
    try {
      transformed = await rewriteNodeExternalImports(
        transformed,
        projectDir,
        fs,
        userDeps,
        options,
      );
    } catch (e) {
      rethrowProjectBoundaryViolation(e);
      logger.warn(`Failed to import node:module: ${redactedErrorMessage(e)}`);
    }
  }

  if (isDeno) {
    transformed = rewriteNpmImports(transformed, projectDir);
    transformed = rewriteDenoNodeBuiltinImports(transformed);

    if (!compiled) {
      transformed = await rewriteDenoVeryfrontImports(
        transformed,
        options.dependencyRoot ?? projectDir,
        fs,
      );
    }

    // Rewrite user-installed npm dependencies.
    // In non-compiled Deno: use npm: specifiers (resolved by Deno's npm support).
    // In compiled binaries: use the createRequire-based `require` shim (already
    // injected as a collision-safe bundler symbol) to load CJS packages from node_modules,
    // since npm: specifiers only work for packages embedded at compile time.
    if (compiled) {
      const esmDeps = await resolveEsmUserDependencies(
        options.dependencyRoot ?? projectDir,
        fs,
        userDeps,
      );
      transformed = rewriteCompiledBinaryUserDependencyImports(transformed, userDeps, esmDeps);
      if (options.dependencyRoot !== undefined) {
        for (const imported of await parseImports(transformed)) {
          if (imported.n?.startsWith("file:")) {
            await fs.readTextFile(pathHelper.fromFileUrl(imported.n));
          }
        }
      }
    } else {
      transformed = await rewriteDenoNpmDependencyImports(
        transformed,
        projectDir,
        fs,
        userDeps,
        options.frameworkLinkage === "worker",
        options.dependencyRoot,
      );
    }

    // In compiled binaries, "veryfront" resolves to embedded source that can't be
    // imported from external temp files. Host-realm source links to local
    // runtime shims written beside it. Worker source is imported from a data:
    // URL, where those relative shims cannot resolve, so it links to the
    // embedded framework modules directly.
    if (compiled && options.frameworkLinkage !== "defer") {
      transformed = options.frameworkLinkage === "worker"
        ? await linkCompiledWorkerVeryfrontImports(
          transformed,
          options.workerFrameworkLinkage,
        )
        : await rewriteCompiledBinaryVeryfrontImports(transformed);
    }
  }

  return transformed;
}
