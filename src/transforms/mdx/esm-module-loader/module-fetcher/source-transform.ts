import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import { resolveInstalledReactRange } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * Source-file transform phase for the MDX ESM module fetcher.
 *
 * @module transforms/mdx/esm-module-loader/module-fetcher/source-transform
 */

import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { fingerprintImportMap } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { cacheHttpImportsToLocal } from "#veryfront/transforms/esm/http-cache.ts";
import { loadImportMap } from "#veryfront/modules/import-map/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { transformToESM } from "#veryfront/transforms/esm-transform.ts";
import { getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { Logger } from "#veryfront/utils";
import {
  type DependencyPinningSourceInput,
  parsePackageDependencySections,
} from "#veryfront/transforms/esm/package-registry.ts";
import { LOG_PREFIX_MDX_LOADER } from "../constants.ts";
import { frameworkSourceKeyOf } from "../resolution/module-path.ts";
import { rewriteDntImports, rewriteVeryfrontImports } from "./import-rewriter.ts";
import { transformFrameworkSource } from "#veryfront/transforms/pipeline/stages/ssr-vf-modules/transform.ts";

import { isNodeBuiltinSpecifier } from "#veryfront/transforms/import-rewriter/node-builtins.ts";
import {
  findDynamicImportSpans,
  findStaticImportFromSpans,
  findStaticSideEffectImportSpans,
  replaceSourceSpans,
} from "../utils/source-spans.ts";
import { resolveImport } from "#veryfront/modules/import-map/resolver.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { join } from "#veryfront/compat/path";
import { CONFIG_INVALID } from "#veryfront/errors";
import { rangeAdmitsVersion } from "#veryfront/platform/compat/semver.ts";
import { parseBarePackageSpecifier } from "#veryfront/transforms/shared/package-specifier.ts";
import {
  assertMdxModuleImportCount,
  MAX_MDX_MODULE_CODE_BYTES,
  MAX_MDX_MODULE_IMPORTS_PER_FILE,
} from "./limits.ts";

function isRegistryVersion(version: string): boolean {
  return rangeAdmitsVersion(version, "0.0.0") !== null ||
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(version);
}

function declaredRegistryPackage(name: string, declaration: string | undefined): string | null {
  const version = declaration?.trim();
  if (version === undefined) return null;
  if (version.startsWith("npm:")) {
    const target = version.slice("npm:".length);
    const parsed = parseBarePackageSpecifier(target);
    if (
      parsed && !parsed.subpath &&
      /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(parsed.packageName) &&
      (parsed.version === null || isRegistryVersion(parsed.version))
    ) {
      return target;
    }
    return null;
  }
  return isRegistryVersion(version) ? `${name}@${version || "*"}` : null;
}

/** Normalize server built-ins after checking project-owned mappings and packages. */
async function rewriteNodeBuiltins(
  code: string,
  input: TransformResolvedModuleSourceInput,
): Promise<string> {
  const match = (specifier: string) =>
    !specifier.startsWith("node:") && isNodeBuiltinSpecifier(specifier) ? specifier : null;
  const builtins = [
    ...findStaticImportFromSpans(code, match, MAX_MDX_MODULE_IMPORTS_PER_FILE + 1).map((span) => ({
      ...span,
      prefix: "from ",
    })),
    ...findStaticSideEffectImportSpans(code, match, MAX_MDX_MODULE_IMPORTS_PER_FILE + 1).map((
      span,
    ) => ({ ...span, prefix: "import " })),
    ...findDynamicImportSpans(code, match, MAX_MDX_MODULE_IMPORTS_PER_FILE + 1).map((span) => ({
      ...span,
      prefix: "",
    })),
  ];
  assertMdxModuleImportCount(input.normalizedPath, builtins.length);
  if (builtins.length === 0) return code;
  const importMap = await (input.loadImportMap ?? loadImportMap)(input.projectDir, input.adapter);
  const unmapped = builtins.filter(({ path }) =>
    resolveImport(path, importMap, input.actualFilePath) === path
  );
  if (unmapped.length === 0) return code;

  const dependencies = input.dependencyPinningDependencies ?? await readProjectDependencies(input);
  const replacements = [];
  for (const { path: specifier, prefix, ...span } of unmapped) {
    const root = specifier.split("/")[0]!;
    const pkg = declaredRegistryPackage(root, dependencies[root]);
    const target = pkg ? `npm:${pkg}${specifier.slice(root.length)}` : `node:${specifier}`;
    replacements.push({
      ...span,
      expected: span.original,
      replacement: prefix + JSON.stringify(target),
    });
  }
  return replaceSourceSpans(code, replacements);
}

async function readProjectDependencies(
  input: TransformResolvedModuleSourceInput,
): Promise<Readonly<Record<string, string>>> {
  const manifestPath = join(input.projectDir, "package.json");
  if (!(await input.adapter.fs.exists(manifestPath))) return {};
  const manifest = await captureBoundedTextReader(input.adapter.fs).readUtf8(
    manifestPath,
    MAX_MDX_MODULE_CODE_BYTES,
    "Project package manifest",
  );
  try {
    const parsed = parsePackageDependencySections(manifest.content);
    return { ...parsed.devDependencies, ...parsed.dependencies };
  } catch {
    throw CONFIG_INVALID.create({
      detail: "Invalid project package.json. Use valid JSON and string dependency versions.",
    });
  }
}

type TransformToEsmFn = typeof transformToESM;
type LoadImportMapFn = typeof loadImportMap;
type CacheHttpImportsToLocalFn = typeof cacheHttpImportsToLocal;
type TransformFrameworkSourceFn = typeof transformFrameworkSource;
type SourceTransformLogger = Pick<Logger, "debug" | "error">;

const RECURSIVE_REACT_RUNTIME_SOURCE_KEY = "react/runtime/core.js";

function isRecursiveReactRuntimeEntry(normalizedPath: string): boolean {
  return frameworkSourceKeyOf(normalizedPath) === RECURSIVE_REACT_RUNTIME_SOURCE_KEY;
}

export interface TransformResolvedModuleSourceInput {
  /** Physical peers captured once for this SSR graph. */
  reactPeers?: LocalReactPeerSnapshot;
  sourceCode: string;
  actualFilePath: string;
  projectDir: string;
  projectId: string;
  normalizedPath: string;
  projectSlug: string;
  /**
   * Compile the module in development mode. Production renders must leave this
   * false: development output is unminified, not tree-shaken and carries an
   * inline sourcemap that discloses the project source.
   */
  dev: boolean;
  reactVersion?: string;
  serverExternalPackages?: readonly string[];
  moduleServerOrigin?: string;
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  adapter: RuntimeAdapter;
  log: SourceTransformLogger;
  transformToEsm?: TransformToEsmFn;
  loadImportMap?: LoadImportMapFn;
  cacheHttpImportsToLocal?: CacheHttpImportsToLocalFn;
  transformFrameworkSource?: TransformFrameworkSourceFn;
}

function logFrameworkTransformFailure(
  input: TransformResolvedModuleSourceInput,
  transformError: unknown,
): void {
  input.log.error(`${LOG_PREFIX_MDX_LOADER} Transform failed for module`, {
    normalizedPath: input.normalizedPath,
    actualFilePath: input.actualFilePath,
    sourceLength: input.sourceCode.length,
    sourcePreview: input.sourceCode.slice(0, 200),
    error: transformError instanceof Error ? transformError.message : String(transformError),
  });
}

/**
 * Transform a resolved source file into cache-safe ESM module code.
 */
export async function transformResolvedModuleSource(
  input: TransformResolvedModuleSourceInput,
): Promise<string> {
  input.log.debug(`${LOG_PREFIX_MDX_LOADER} [fetchAndCacheModule] transformToESM START`, {
    projectSlug: input.projectSlug,
    normalizedPath: input.normalizedPath,
    actualFilePath: input.actualFilePath,
    sourceLength: input.sourceCode.length,
  });

  // Head, Router, and context share this public runtime entry. Keep its full
  // framework graph on one transformed React runtime. Other framework entries
  // retain the generic path because it applies the project's dependency pins.
  if (isRecursiveReactRuntimeEntry(input.normalizedPath)) {
    const readImportMap = input.loadImportMap ?? loadImportMap;
    const importMap = await readImportMap(input.projectDir);
    const importMapFingerprint = await fingerprintImportMap(importMap);
    const transformFramework = input.transformFrameworkSource ?? transformFrameworkSource;
    try {
      return await transformFramework(
        input.sourceCode,
        input.actualFilePath,
        input.reactVersion ?? resolveInstalledReactRange() ?? REACT_DEFAULT_VERSION,
        input.projectDir,
        createFileSystem(),
        undefined,
        importMap,
        importMapFingerprint,
        undefined,
        input.reactPeers,
      );
    } catch (transformError) {
      logFrameworkTransformFailure(input, transformError);
      throw transformError;
    }
  }

  const preprocessedSource = await rewriteNodeBuiltins(
    rewriteVeryfrontImports(input.sourceCode),
    input,
  );
  const transform = input.transformToEsm ?? transformToESM;
  const transformStart = performance.now();
  let moduleCode: string;
  try {
    moduleCode = await transform(
      preprocessedSource,
      input.actualFilePath,
      input.projectDir,
      input.adapter,
      {
        projectId: input.projectId,
        dev: input.dev,
        ssr: true,
        reactVersion: input.reactVersion,
        ...(input.reactPeers ? { reactPeers: input.reactPeers } : {}),
        serverExternalPackages: input.serverExternalPackages,
        moduleServerOrigin: input.moduleServerOrigin,
        dependencyPinningCacheKey: input.dependencyPinningCacheKey,
        ...(input.dependencyPinningDependencies === undefined
          ? {}
          : { dependencyPinningDependencies: input.dependencyPinningDependencies }),
        ...(input.dependencyPinningConfiguredVersions === undefined
          ? {}
          : { dependencyPinningConfiguredVersions: input.dependencyPinningConfiguredVersions }),
        ...(input.dependencyPinningSource === undefined
          ? {}
          : { dependencyPinningSource: input.dependencyPinningSource }),
      },
    );
  } catch (transformError) {
    input.log.error(
      `${LOG_PREFIX_MDX_LOADER} Transform failed for module`,
      contentSourceDiagnostic(transformError) ?? transformError,
    );
    throw transformError;
  }

  input.log.debug(`${LOG_PREFIX_MDX_LOADER} [fetchAndCacheModule] transformToESM DONE`, {
    projectSlug: input.projectSlug,
    normalizedPath: input.normalizedPath,
    transformMs: (performance.now() - transformStart).toFixed(1),
    outputLength: moduleCode.length,
  });

  moduleCode = await rewriteDntImports(moduleCode, input.actualFilePath);

  input.log.debug(`${LOG_PREFIX_MDX_LOADER} Caching HTTP imports to local files`, {
    normalizedPath: input.normalizedPath,
  });
  const readImportMap = input.loadImportMap ?? loadImportMap;
  const cacheHttpImports = input.cacheHttpImportsToLocal ?? cacheHttpImportsToLocal;
  const importMap = await readImportMap(input.projectDir);
  const cacheResult = await cacheHttpImports(moduleCode, {
    cacheDir: getHttpBundleCacheDir(),
    importMap,
    reactVersion: input.reactVersion,
    ...(input.reactPeers ? { reactPeers: input.reactPeers } : {}),
    serverExternalPackages: input.serverExternalPackages,
  });

  return cacheResult.code;
}
