/**
 * Dependency graph for import tracking and cache invalidation.
 * Computes depsHash for transform cache keys.
 */

import { computeHash, logger as baseLogger } from "#veryfront/utils";
import { parseAllImports } from "#veryfront/transforms/import-rewriter/parse-cache.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { getEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import {
  ESBUILD_SUPPORTED_FEATURES,
  getLoaderFromPath,
} from "#veryfront/transforms/esm/transform-utils.ts";
import { isEsbuildSourceDiagnostic } from "#veryfront/transforms/shared/source-diagnostics.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import { projectUsesExperimentalDecorators } from "#veryfront/transforms/shared/decorator-options.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

const logger = baseLogger.component("dependency-graph");

export class DependencyGraph {
  private dependencies = new Map<string, Set<string>>();
  private dependents = new Map<string, Set<string>>();

  addModule(filePath: string, dependencies: string[]): void {
    // REPLACE the dependency set rather than unioning: when a module is edited
    // and re-added, imports it no longer has must be dropped, otherwise removed
    // edges linger and invalidation is computed against stale dependencies.
    const nextDeps = new Set(dependencies);

    const prevDeps = this.dependencies.get(filePath);
    if (prevDeps) {
      for (const oldDep of prevDeps) {
        if (!nextDeps.has(oldDep)) {
          this.dependents.get(oldDep)?.delete(filePath);
        }
      }
    }

    for (const dep of nextDeps) {
      const depsOfDep = this.dependents.get(dep) ?? new Set<string>();
      depsOfDep.add(filePath);
      this.dependents.set(dep, depsOfDep);
    }

    this.dependencies.set(filePath, nextDeps);
  }

  getDirectDependencies(filePath: string): string[] {
    return Array.from(this.dependencies.get(filePath) ?? []);
  }

  getTransitiveDependencies(filePath: string): string[] {
    const visited = new Set<string>();
    const path = new Set<string>();

    this.collectDeps(filePath, visited, path);
    visited.delete(filePath);

    return Array.from(visited);
  }

  getDependents(filePath: string): string[] {
    const visited = new Set<string>();
    const path = new Set<string>();

    this.collectDependents(filePath, visited, path);
    visited.delete(filePath);

    return Array.from(visited);
  }

  removeModule(filePath: string): void {
    const previousDeps = this.dependencies.get(filePath);
    if (previousDeps) {
      for (const dep of previousDeps) {
        const dependents = this.dependents.get(dep);
        dependents?.delete(filePath);
        if (dependents?.size === 0) this.dependents.delete(dep);
      }
    }

    this.dependencies.delete(filePath);
  }

  wouldCreateCycle(from: string, to: string): boolean {
    return this.hasTransitiveDependency(to, from, new Set(), new Set());
  }

  clear(): void {
    this.dependencies.clear();
    this.dependents.clear();
  }

  getAllModules(): string[] {
    return Array.from(this.dependencies.keys());
  }

  private collectDeps(
    filePath: string,
    visited: Set<string>,
    path: Set<string>,
  ): void {
    if (path.has(filePath) || visited.has(filePath)) return;

    visited.add(filePath);
    path.add(filePath);

    for (const dep of this.dependencies.get(filePath) ?? []) {
      this.collectDeps(dep, visited, path);
    }

    path.delete(filePath);
  }

  private hasTransitiveDependency(
    filePath: string,
    target: string,
    visited: Set<string>,
    path: Set<string>,
  ): boolean {
    if (path.has(filePath) || visited.has(filePath)) return false;

    visited.add(filePath);
    path.add(filePath);

    for (const dep of this.dependencies.get(filePath) ?? []) {
      if (dep === target || this.hasTransitiveDependency(dep, target, visited, path)) {
        path.delete(filePath);
        return true;
      }
    }

    path.delete(filePath);
    return false;
  }

  private collectDependents(
    filePath: string,
    visited: Set<string>,
    path: Set<string>,
  ): void {
    if (path.has(filePath) || visited.has(filePath)) return;

    visited.add(filePath);
    path.add(filePath);

    for (const dep of this.dependents.get(filePath) ?? []) {
      this.collectDependents(dep, visited, path);
    }

    path.delete(filePath);
  }
}

export interface DependencyHashCache {
  graph: DependencyGraph;
  contentHashes: Map<string, string>;
  completedModules: Set<string>;
  inProgressModules: Map<string, Promise<void>>;
  buildQueue: Promise<void>;
}

export function createDependencyHashCache(): DependencyHashCache {
  return {
    graph: new DependencyGraph(),
    contentHashes: new Map<string, string>(),
    completedModules: new Set<string>(),
    inProgressModules: new Map<string, Promise<void>>(),
    buildQueue: Promise.resolve(),
  };
}

export function invalidateDependencyHashCache(
  cache: DependencyHashCache,
  changedPaths: Iterable<string>,
): number {
  const modulesToInvalidate = new Set<string>();

  for (const changedPath of changedPaths) {
    modulesToInvalidate.add(changedPath);
    for (const dependent of cache.graph.getDependents(changedPath)) {
      modulesToInvalidate.add(dependent);
    }
  }

  for (const filePath of modulesToInvalidate) {
    cache.completedModules.delete(filePath);
    cache.contentHashes.delete(filePath);
    cache.inProgressModules.delete(filePath);
    cache.graph.removeModule(filePath);
  }

  return modulesToInvalidate.size;
}

export async function extractImports(code: string): Promise<string[]> {
  const parsed = await parseAllImports(code);
  return parsed.imports.map((imp) => imp.specifier);
}

/**
 * Filter imports to only local/relative paths (excludes npm, URLs, and framework imports).
 */
export function filterLocalImports(specifiers: string[]): string[] {
  return specifiers.filter(isLocalImport);
}

function isLocalImport(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") ||
    spec.startsWith("@/") || spec.startsWith("file://");
}

export function normalizeSpecifierToPath(
  specifier: string,
  fromFile: string,
  projectDir: string,
): string {
  if (!isLocalImport(specifier)) return specifier;
  return normalizeExtension(resolveSourcePath(specifier, fromFile, projectDir));
}

function resolveSourcePath(specifier: string, fromFile: string, projectDir: string): string {
  if (specifier.startsWith("@/")) {
    return normalizeDependencyPath(`${projectDir}/${specifier.slice(2)}`, fromFile);
  }

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const fromDir = fromFile.substring(0, fromFile.lastIndexOf("/"));
    const parts = fromDir.split("/").filter(Boolean);

    for (const part of specifier.split("/").filter(Boolean)) {
      if (part === "..") parts.pop();
      else if (part !== ".") parts.push(part);
    }

    return normalizeDependencyPath(`/${parts.join("/")}`, fromFile);
  }

  if (specifier.startsWith("file://")) {
    return normalizeDependencyPath(specifier.slice(7), fromFile);
  }

  return specifier;
}

function normalizeDependencyPath(path: string, fromFile: string): string {
  if (
    fromFile.endsWith(".src") &&
    !path.endsWith(".src") &&
    /\.(?:[cm]?[jt]sx?|mdx?)$/.test(path)
  ) {
    return `${path}.src`;
  }

  return path;
}

function normalizeExtension(path: string): string {
  return path.replace(/\.(tsx?|jsx)$/, ".js");
}

export async function computeDepsHash(
  filePath: string,
  getContent: (path: string) => Promise<string>,
  projectDir: string,
  cache: DependencyHashCache = createDependencyHashCache(),
  adapter?: RuntimeAdapter,
): Promise<string> {
  await enqueueDependencyGraphBuild(cache, async () => {
    const visited = new Set<string>();
    try {
      const experimentalDecorators = await projectUsesExperimentalDecorators(
        projectDir,
        adapter,
        cache,
      );
      await buildDependencyGraph(
        filePath,
        cache,
        getContent,
        projectDir,
        visited,
        experimentalDecorators,
      );
    } catch (error) {
      // A sibling may have finished while another branch was still building
      // their shared dependency. Discard only this traversal's partial work.
      for (const path of visited) {
        cache.completedModules.delete(path);
        cache.contentHashes.delete(path);
        cache.graph.removeModule(path);
      }
      throw error;
    }
  });

  const deps = [filePath, ...cache.graph.getTransitiveDependencies(filePath)].sort(compareStrings);
  const combinedHash = deps
    .map((dep) => cache.contentHashes.get(dep) ?? "")
    .filter(Boolean)
    .join(":");

  return computeHash(combinedHash);
}

async function enqueueDependencyGraphBuild(
  cache: DependencyHashCache,
  build: () => Promise<void>,
): Promise<void> {
  const queuedBuild = cache.buildQueue.then(build);
  // Keep the queue chain alive for the next enqueue even if this build rejects,
  // but log rather than silently swallowing so build failures are observable.
  cache.buildQueue = queuedBuild.catch((error) => {
    logger.debug("Dependency graph build failed", { error });
  });
  await queuedBuild;
}

async function buildDependencyGraph(
  filePath: string,
  cache: DependencyHashCache,
  getContent: (path: string) => Promise<string>,
  projectDir: string,
  visited: Set<string>,
  experimentalDecorators: boolean,
  source?: string,
): Promise<void> {
  if (cache.completedModules.has(filePath)) return;
  if (visited.has(filePath)) return;
  // NOTE: a completed module whose file is edited in place while the SAME cache
  // is reused keeps its stale content hash here. That staleness must be resolved
  // by evicting the edited file (and its dependents) from the cache at the
  // watch/transform layer on the edit event — NOT by re-reading every completed
  // module on each traversal, which would defeat cross-root read de-duplication.
  // The stale-EDGE half of that hazard is handled in addModule() above, which
  // replaces (rather than unions) a module's dependency set when it is re-added.

  visited.add(filePath);

  const inProgress = cache.inProgressModules.get(filePath);
  if (inProgress) {
    await inProgress;
    return;
  }

  const buildPromise = buildDependencyGraphFresh(
    filePath,
    cache,
    getContent,
    projectDir,
    visited,
    experimentalDecorators,
    source,
  );
  cache.inProgressModules.set(filePath, buildPromise);

  try {
    await buildPromise;
  } finally {
    cache.inProgressModules.delete(filePath);
  }
}

async function buildDependencyGraphFresh(
  filePath: string,
  cache: DependencyHashCache,
  getContent: (path: string) => Promise<string>,
  projectDir: string,
  visited: Set<string>,
  experimentalDecorators: boolean,
  source?: string,
): Promise<void> {
  let content: string;
  try {
    content = source ?? await getContent(filePath);
  } catch (error) {
    // A partial graph cannot safely key a transform. Leave the traversal retryable
    // and let the caller avoid caching this build.
    logger.debug("Dependency read failed; will re-scan on next build", { filePath, error });
    throw error;
  }

  cache.contentHashes.set(filePath, await computeHash(content));

  let code: string;
  try {
    code = await compileForImportScan(content, filePath, projectDir, experimentalDecorators);
  } catch (error) {
    // A failed scan cannot prove the graph complete, even for deterministic
    // source diagnostics. Let the transform report the source error and avoid
    // reusing an output keyed by an empty dependency set.
    logger.debug("Dependency parse failed", { filePath, error });
    throw error;
  }

  const imports = filterLocalImports(await extractImports(code));
  const paths = new Set(imports.map((spec) => resolveSourcePath(spec, filePath, projectDir)));
  const deps = await Promise.all(Array.from(paths, async (path) => {
    // Keep the authored filename for reads and invalidation. Some readers
    // expose only compiled .js files, so retain that fallback for them.
    const normalized = normalizeExtension(path);
    if (path !== normalized && !cache.completedModules.has(path) && !visited.has(path)) {
      try {
        return { path, source: await getContent(path) };
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        return { path: normalized };
      }
    }
    return { path };
  }));
  cache.graph.addModule(filePath, deps.map((dep) => dep.path));

  // Drain sibling writes before the next queued build can reuse the cache.
  const results = await Promise.allSettled(
    deps.map((dep) =>
      buildDependencyGraph(
        dep.path,
        cache,
        getContent,
        projectDir,
        visited,
        experimentalDecorators,
        dep.source,
      )
    ),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }

  cache.completedModules.add(filePath);
}

async function compileForImportScan(
  content: string,
  filePath: string,
  projectDir: string,
  experimentalDecorators: boolean,
): Promise<string> {
  // Keep the existing raw Markdown scan where possible. Closing JSX tags in
  // MDX require the content compiler before JavaScript import lexing.
  if (/\.mdx?$/i.test(filePath)) {
    try {
      await extractImports(content);
      return content;
    } catch (error) {
      if (/\.md$/i.test(filePath)) throw error;
      const compiled = await compileContent(
        "development",
        projectDir,
        content,
        undefined,
        filePath,
        "server",
        undefined,
        undefined,
        true,
      );
      content = compiled.compiledCode;
    }
  }
  // A .js path can still return authored JSX. Lower it before import lexing.
  const loader = getLoaderFromPath(filePath);
  if (loader === "css" || loader === "json") return "";
  const esbuild = getEsbuild();
  const options = {
    loader: loader === "js" ? "tsx" as const : loader,
    format: "esm" as const,
    target: "esnext",
    supported: ESBUILD_SUPPORTED_FEATURES,
    jsx: "automatic" as const,
    treeShaking: false,
    // Keep value imports even when they have no local references.
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true, experimentalDecorators } },
  };
  const { code } = await esbuild.transform(content, options).catch((error: unknown) => {
    // Normalization also erases .ts: an angle assertion is valid TypeScript
    // but invalid TSX. Only a source diagnostic permits this syntax fallback.
    if (loader !== "js" || !isEsbuildSourceDiagnostic(error)) throw error;
    return esbuild.transform(content, { ...options, loader: "ts" });
  });
  return code;
}
