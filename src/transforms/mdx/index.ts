import { getModuleSourceId, loadFromModuleSource } from "#veryfront/modules/environment-source.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * Transforms Mdx
 *
 * @module transforms/mdx
 */

import { rendererLogger as logger } from "#veryfront/utils";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { waitForSharedPromise } from "#veryfront/utils/singleflight.ts";
import { MDX_RENDERER_MAX_ENTRIES, MDX_RENDERER_TTL_MS } from "#veryfront/utils/constants/cache.ts";
import React from "react";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { type ESMLoaderContext, loadModuleESM } from "./esm-module-loader/index.ts";
import type { MDXComponents, MDXFrontmatter, MDXGlobals, MDXModule } from "./types.ts";
import {
  type DependencyPinningSourceInput,
  resolveDependencyPinningSnapshot,
} from "#veryfront/transforms/esm/package-registry.ts";

export interface MDXRenderOptions {
  components?: MDXComponents;
  frontmatter?: MDXFrontmatter;
  globals?: MDXGlobals;
  extractLayout?: boolean;
  children?: React.ReactNode;
}

/** Options for {@link MDXRenderer.loadModuleESM}. */
export interface MDXLoadModuleOptions {
  reactPeers?: LocalReactPeerSnapshot;
  adapter?: RuntimeAdapter;
  /** Original source identity, required by an executor-owned module loader. */
  sourcePath?: string;
  projectId?: string;
  projectDir?: string;
  projectSlug?: string;
  contentSourceId?: string;
  /**
   * Render mode for this load. It selects the compile mode of every
   * `/_vf_modules/*` import the compiled entry pulls in. Absent means
   * production.
   */
  mode?: "development" | "production";
  reactVersion?: string;
  serverExternalPackages?: readonly string[];
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  moduleServerOrigin?: string;
  isLocalProject?: boolean;
  /** Cancels module resolution when the render that owns this load is aborted. */
  signal?: AbortSignal;
}

function isRuntimeAdapter(value: unknown): value is RuntimeAdapter {
  return typeof value === "object" && value !== null &&
    !("adapter" in value) &&
    ("fs" in value || "env" in value);
}

export class MDXRenderer {
  private moduleCache: LRUCache<string, MDXModule> = new LRUCache({
    maxEntries: MDX_RENDERER_MAX_ENTRIES,
    ttlMs: MDX_RENDERER_TTL_MS,
  });

  constructor(
    private readonly resolveDependencySnapshot: typeof resolveDependencyPinningSnapshot =
      resolveDependencyPinningSnapshot,
  ) {}

  clearCache(): void {
    this.moduleCache.destroy();
  }

  loadModuleESM(compiledProgramCode: string, options?: MDXLoadModuleOptions): Promise<MDXModule>;
  loadModuleESM(
    compiledProgramCode: string,
    adapter?: RuntimeAdapter,
    projectId?: string,
    projectDir?: string,
    projectSlug?: string,
    contentSourceId?: string,
    reactVersion?: string,
    dependencyPinningCacheKey?: string,
    dependencyPinningDependencies?: Readonly<Record<string, string>>,
    dependencyPinningSource?: DependencyPinningSourceInput,
    moduleServerOrigin?: string,
    isLocalProject?: boolean,
    dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration,
  ): Promise<MDXModule>;
  async loadModuleESM(
    compiledProgramCode: string,
    optionsOrAdapter: MDXLoadModuleOptions | RuntimeAdapter | undefined = {},
    legacyProjectId?: string,
    legacyProjectDir?: string,
    legacyProjectSlug?: string,
    legacyContentSourceId?: string,
    legacyReactVersion?: string,
    legacyDependencyPinningCacheKey?: string,
    legacyDependencyPinningDependencies?: Readonly<Record<string, string>>,
    legacyDependencyPinningSource?: DependencyPinningSourceInput,
    legacyModuleServerOrigin?: string,
    legacyIsLocalProject?: boolean,
    legacyDependencyPinningConfiguredVersions?: CapturedDependencyConfiguration,
  ): Promise<MDXModule> {
    const options: MDXLoadModuleOptions =
      arguments.length <= 2 && !isRuntimeAdapter(optionsOrAdapter)
        ? (optionsOrAdapter ?? {}) as MDXLoadModuleOptions
        : {
          adapter: optionsOrAdapter as RuntimeAdapter | undefined,
          projectId: legacyProjectId,
          projectDir: legacyProjectDir,
          projectSlug: legacyProjectSlug,
          contentSourceId: legacyContentSourceId,
          reactVersion: legacyReactVersion,
          dependencyPinningCacheKey: legacyDependencyPinningCacheKey,
          dependencyPinningDependencies: legacyDependencyPinningDependencies,
          dependencyPinningConfiguredVersions: legacyDependencyPinningConfiguredVersions,
          dependencyPinningSource: legacyDependencyPinningSource,
          moduleServerOrigin: legacyModuleServerOrigin,
          isLocalProject: legacyIsLocalProject,
        };
    options.signal?.throwIfAborted();
    const prepared = getRuntimeModuleLoader(options.adapter);
    if (prepared) {
      if (!options.sourcePath) {
        throw INVALID_ARGUMENT.create({ detail: "Prepared MDX imports require sourcePath" });
      }
      // The prepared loader takes no signal, and module evaluation, such as a
      // top-level await, may never settle. An aborted render stops waiting.
      const module = await waitForSharedPromise(
        prepared.importModule({ kind: "source", path: options.sourcePath }),
        options.signal,
      );
      // Older prepared modules expose the compiler-private layout under this alias.
      return !module.MDXLayout && module.__vfLayout
        ? { ...module, MDXLayout: module.__vfLayout } as MDXModule
        : module as MDXModule;
    }
    const {
      adapter,
      projectId,
      projectDir,
      projectSlug,
      contentSourceId,
      mode,
      reactVersion,
      reactPeers,
      serverExternalPackages,
      dependencyPinningCacheKey,
      dependencyPinningDependencies,
      dependencyPinningConfiguredVersions,
      dependencyPinningSource,
      moduleServerOrigin,
      isLocalProject,
      signal,
    } = options;
    const resolvedDependencyPinningSource = dependencyPinningSource ?? projectDir;
    // Package metadata reads and snapshot-store writes may stall. Other renders
    // can share that work, so an aborted render stops waiting without
    // cancelling it.
    const dependencySnapshot = await waitForSharedPromise(
      this.resolveDependencySnapshot(
        resolvedDependencyPinningSource,
        dependencyPinningCacheKey,
        dependencyPinningDependencies,
        dependencyPinningConfiguredVersions,
      ),
      signal,
    );
    signal?.throwIfAborted();
    const context: ESMLoaderContext = {
      esmCacheDir: undefined,
      moduleCache: this.moduleCache,
      adapter,
      projectId,
      projectDir,
      projectSlug,
      contentSourceId: getModuleSourceId(projectId ?? projectDir ?? "", contentSourceId),
      mode,
      reactVersion,
      reactPeers,
      serverExternalPackages,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource: resolvedDependencyPinningSource,
      moduleServerOrigin: dependencySnapshot.cacheKey.startsWith("on:")
        ? moduleServerOrigin
        : undefined,
      isLocalProject,
      signal,
    };

    // Module resolution stops on the signal itself; evaluating the compiled
    // module does not, so an aborted render also stops waiting for it.
    return await loadFromModuleSource(
      context.contentSourceId,
      () => waitForSharedPromise(loadModuleESM(compiledProgramCode, context), signal),
    );
  }

  render(_compiledCode: string, _options: MDXRenderOptions = {}): React.ReactElement {
    logger.error(
      "[MDX] Synchronous render() called but string-based factories are disabled for security. " +
        "Please use: await mdxRenderer.loadModuleESM(compiledCode) instead.",
    );

    return React.createElement(
      "div",
      {
        style: {
          padding: "1rem",
          backgroundColor: "#fff3cd",
          border: "1px solid #ffc107",
          borderRadius: "0.375rem",
          color: "#856404",
        },
      },
      React.createElement("strong", {}, "Migration Required: "),
      "Synchronous render() is no longer supported for security reasons. ",
      React.createElement("br"),
      "Please update to: ",
      React.createElement("code", {}, "await mdxRenderer.loadModuleESM(compiledCode)"),
    );
  }
}

let mdxRendererInstance: MDXRenderer | undefined;

function getMDXRendererInstance(): MDXRenderer {
  mdxRendererInstance ??= new MDXRenderer();
  return mdxRendererInstance;
}

export const mdxRenderer = new Proxy({} as MDXRenderer, {
  get(_target, prop) {
    const instance = getMDXRendererInstance();
    const value = instance[prop as keyof MDXRenderer];
    return typeof value === "function" ? value.bind(instance) : value;
  },
  set(_target, prop, value) {
    const instance = getMDXRendererInstance();
    (instance as MDXRenderer & Record<string | symbol, unknown>)[prop] = value;
    return true;
  },
  has(_target, prop) {
    return prop in getMDXRendererInstance();
  },
  ownKeys() {
    return Reflect.ownKeys(getMDXRendererInstance());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getMDXRendererInstance(), prop);
  },
});

export function clearMDXRendererCache(): void {
  getMDXRendererInstance().clearCache();
}

export {
  MDXCacheAdapter,
  type MDXCacheAdapterOptions,
  type MDXCompilationResult,
} from "./mdx-cache-adapter.ts";
