import type { captureSSRReactRuntimeIdentity } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * VF module resolver for SSR transformed code.
 *
 * Extracts and resolves /_vf_modules/* imports into file:// cache paths.
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { DependencyPinningSourceInput } from "#veryfront/transforms/esm/package-registry.ts";
import { rendererLogger } from "#veryfront/utils";
import { parseImports, replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import { getMdxEsmSsrCacheDir } from "#veryfront/transforms/mdx/esm-module-loader/cache/index.ts";
import {
  createModuleFetcherContext,
  fetchAndCacheModule,
  TransformTreeTimeoutError,
} from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/index.ts";

const logger = rendererLogger.component("ssr-module-loader");

interface VfModuleImport {
  specifier: string;
  path: string;
}

interface ResolveVfModuleImportsOptions {
  filePath: string;
  projectId: string;
  contentSourceId: string;
  adapter: RuntimeAdapter;
  projectDir: string;
  /**
   * Compile mode of the render that resolves these imports. Production renders
   * must pass false: development output is unminified, not tree-shaken and
   * carries an inline sourcemap that discloses the project source.
   */
  dev: boolean;
  reactVersion?: string;
  reactRuntimeIdentity?: ReturnType<typeof captureSSRReactRuntimeIdentity>;
  moduleServerOrigin?: string;
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  /** Cancels module resolution together with the transform that needs it. */
  signal?: AbortSignal;
}

/**
 * Find /_vf_modules/ imports in transformed code.
 * Matches both /_vf_modules/... and file:///_vf_modules/... forms.
 */
export async function findVfModuleImports(code: string): Promise<VfModuleImport[]> {
  const imports: VfModuleImport[] = [];
  const parsedImports = await parseImports(code);

  for (const importSpecifier of parsedImports) {
    const rawPath = importSpecifier.n;
    if (!rawPath) continue;

    // Normalize "file:///_vf_modules/..." and "/_vf_modules/..." to "_vf_modules/..."
    const path = rawPath.replace(/^(?:file:\/\/)?\/+/, "");
    if (!path.startsWith("_vf_modules/")) continue;

    const queryStart = path.indexOf("?");
    imports.push({
      specifier: rawPath,
      path: queryStart === -1 ? path : path.slice(0, queryStart),
    });
  }

  return imports;
}

/**
 * Resolve /_vf_modules/ imports to local cached modules and rewrite code.
 */
export async function resolveVfModuleImports(
  code: string,
  options: ResolveVfModuleImportsOptions,
): Promise<string> {
  const imports = await findVfModuleImports(code);
  if (imports.length === 0) return code;

  logger.debug("Processing _vf_modules imports", {
    file: options.filePath.slice(-40),
    count: imports.length,
    paths: imports.map((i) => i.path).slice(0, 5),
  });

  const esmCacheDir = getMdxEsmSsrCacheDir(options.projectId, options.contentSourceId);

  const fetcherContext = createModuleFetcherContext(
    esmCacheDir,
    options.adapter,
    options.projectDir,
    options.projectId,
    {
      contentSourceId: options.contentSourceId,
      dev: options.dev,
      reactVersion: options.reactVersion,
      ...(options.reactRuntimeIdentity
        ? {
          reactRuntimeIdentity: {
            ...options.reactRuntimeIdentity,
            reactVersion: options.reactVersion ?? options.reactRuntimeIdentity.reactVersion ??
              REACT_DEFAULT_VERSION,
          },
        }
        : {}),
      moduleServerOrigin: options.moduleServerOrigin,
      dependencyPinningCacheKey: options.dependencyPinningCacheKey,
      dependencyPinningDependencies: options.dependencyPinningDependencies,
      dependencyPinningConfiguredVersions: options.dependencyPinningConfiguredVersions,
      dependencyPinningSource: options.dependencyPinningSource,
      projectSlug: options.projectId,
      strictMissingModules: false,
      signal: options.signal,
    },
  );

  const results = await Promise.all(
    imports.map(async ({ specifier, path }) => {
      try {
        const cachedFilePath = await fetchAndCacheModule(path, fetcherContext);
        return { specifier, path, cachedFilePath };
      } catch (error) {
        // A cancelled transform, or one past its module resolution deadline,
        // must fail rather than emit unresolved imports.
        options.signal?.throwIfAborted();
        if (error instanceof TransformTreeTimeoutError) throw error;
        logger.warn("Failed to fetch _vf_modules import", {
          file: options.filePath.slice(-40),
          path,
          error: error instanceof Error ? error.message : String(error),
        });
        return { specifier, path, cachedFilePath: null };
      }
    }),
  );

  const replacements = new Map<string, string>();
  for (const { specifier, path, cachedFilePath } of results) {
    if (cachedFilePath) {
      replacements.set(specifier, `file://${cachedFilePath}`);
    } else {
      logger.warn("Failed to resolve _vf_modules import", {
        file: options.filePath.slice(-40),
        path,
      });
    }
  }

  if (replacements.size === 0) return code;
  return await replaceSpecifiers(code, (specifier) => replacements.get(specifier) ?? null);
}
