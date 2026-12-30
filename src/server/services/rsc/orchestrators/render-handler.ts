import { renderErrorForResponse } from "#veryfront/rendering/response-error.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import {
  captureLocalReactPeers,
  type LocalReactPeerSnapshot,
} from "#veryfront/platform/compat/react-paths.ts";
import type * as React from "react";
import { serverLogger } from "#veryfront/utils";
import { RSCProductionOptimizer } from "#veryfront/rendering/rsc/production-optimizer.ts";
import type { RSCRenderer } from "#veryfront/rendering/rsc/server-renderer/index.ts";
import type { RSCPayload } from "#veryfront/rendering/rsc/types.ts";
import {
  COMPONENT_ERROR,
  createError,
  createErrorResponse,
  getErrorMessage,
  PAGE_NOT_FOUND,
  RENDER_ERROR,
  toError,
  wrapUnknownError,
} from "#veryfront/errors";
import { extractParams, resolveRenderComponent } from "./component-resolver.ts";
import type { RenderProps } from "./types.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import {
  getProjectReact,
  getReactDOMServer,
  type ReactServerRuntime,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import { loadModuleFromSource } from "#veryfront/modules/react-loader/index.ts";
import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { compileContent, extractFrontmatter } from "#veryfront/transforms/mdx/compiler/index.ts";
import { withDeadlineSignal } from "#veryfront/rendering/utils/stream-utils.ts";
import { MODULE_LOAD_TIMEOUT_MS } from "#veryfront/rendering/orchestrator/module-collection.ts";
import { awaitAbortable, throwIfAborted } from "#veryfront/utils/abort.ts";
import { mdxRenderer } from "#veryfront/transforms/mdx/index.ts";
import {
  type DependencyPinningSnapshot,
  type DependencyPinningSourceInput,
  resolveRequestedDependencyPinningSnapshot,
} from "#veryfront/transforms/esm/package-registry.ts";
import { RSC_DEPENDENCY_PINNING_HEADER } from "#veryfront/rendering/rsc/constants.ts";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import { DEPENDENCY_SNAPSHOT_STORE_UNAVAILABLE } from "#veryfront/errors/error-registry/server.ts";

export interface RenderHandlerModuleOptions {
  adapter?: RuntimeAdapter;
  projectId?: string;
  projectSlug?: string;
  contentSourceId?: string;
  serverExternalPackages?: readonly string[];
  dependencyPinningSource?: DependencyPinningSourceInput;
  /** Server-trusted local-project identity for dev-only module-server fallback. */
  isLocalProject?: boolean;
  reactVersion?: (
    snapshot: DependencyPinningSnapshot,
    peers?: LocalReactPeerSnapshot,
  ) => Promise<string>;
  runtimeAdapter?: () => Promise<RuntimeAdapter>;
  moduleLoader?: typeof loadModuleFromSource;
}

const logger = serverLogger.component("rsc");

function isContentComponent(componentPath: string): boolean {
  return /\.(?:md|mdx)$/i.test(componentPath);
}

export class RenderHandler {
  constructor(
    private projectDir: string,
    private getRenderer: () => RSCRenderer | null,
    private mode: "development" | "production" = "production",
    private appDir: string = "app",
    private moduleOptions: RenderHandlerModuleOptions = {},
  ) {}

  async handle(
    pathname: string,
    searchParams: URLSearchParams,
    request?: Request,
  ): Promise<Response> {
    const signal = request?.signal;
    throwIfAborted(signal);
    // Snapshot failures belong to the transport boundary, not renderer fallback.
    const requestedPinKey = request?.headers.get(RSC_DEPENDENCY_PINNING_HEADER) ?? undefined;
    const dependencySnapshot = await awaitAbortable(
      resolveRequestedDependencyPinningSnapshot(
        this.moduleOptions.dependencyPinningSource ?? this.projectDir,
        requestedPinKey,
      ),
      signal,
    );
    if (!dependencySnapshot) {
      return new Response(request?.method === "HEAD" ? null : "Unknown dependency snapshot", {
        status: 409,
        headers: { "cache-control": "no-store", vary: RSC_DEPENDENCY_PINNING_HEADER },
      });
    }
    try {
      const adapter = this.moduleOptions.adapter ??
        await awaitAbortable(
          (this.moduleOptions.runtimeAdapter ?? (async () => {
            const { runtime } = await import("#veryfront/platform/adapters/detect.ts");
            return await runtime.get();
          }))(),
          signal,
        );
      const reactPeers = (isNode || isBun) && !getRuntimeModuleLoader(adapter)
        ? captureLocalReactPeers()
        : undefined;
      const reactVersion = await awaitAbortable(
        this.moduleOptions.reactVersion?.(dependencySnapshot, reactPeers),
        signal,
      );
      const moduleServerOrigin = dependencySnapshot.cacheKey.startsWith("on:") && request
        ? new URL(request.url).origin
        : undefined;
      const { component, componentPath } = await awaitAbortable(
        this.loadComponent(
          pathname,
          adapter,
          dependencySnapshot,
          reactVersion,
          moduleServerOrigin,
          reactPeers,
          signal,
        ),
        signal,
      );
      const props = this.buildProps(pathname, searchParams, componentPath);
      const reactRuntime = getRuntimeModuleLoader(adapter) || reactPeers
        ? {
          react: await awaitAbortable(getProjectReact(reactVersion, adapter, reactPeers), signal),
          server: await awaitAbortable(
            getReactDOMServer(reactVersion, adapter, reactPeers),
            signal,
          ),
        }
        : undefined;
      throwIfAborted(signal);
      const renderedPayload = await awaitAbortable(
        this.renderPayload(
          component,
          props,
          relative(this.projectDir, componentPath).replaceAll("\\", "/"),
          reactVersion,
          reactRuntime,
        ),
        signal,
      );
      const payload = dependencySnapshot.cacheKey === "off" ? renderedPayload : {
        ...renderedPayload,
        dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      };
      return this.createResponse(payload, request);
    } catch (error) {
      throwIfAborted(signal);
      if (snapshotVeryfrontError(error)?.slug === DEPENDENCY_SNAPSHOT_STORE_UNAVAILABLE.slug) {
        throw error;
      }
      return this.createErrorResponse(error);
    }
  }

  private async loadComponent(
    pathname: string,
    adapter: RuntimeAdapter,
    dependencySnapshot: DependencyPinningSnapshot,
    reactVersion?: string,
    moduleServerOrigin?: string,
    reactPeers?: LocalReactPeerSnapshot,
    signal?: AbortSignal,
  ): Promise<{ component: React.ComponentType<RenderProps>; componentPath: string }> {
    const componentPath = await resolveRenderComponent(
      pathname,
      this.projectDir,
      adapter,
      this.appDir,
      signal,
    );
    throwIfAborted(signal);
    if (!componentPath) {
      throw toError(
        createError({
          type: "render",
          message: "Component not found",
        }),
      );
    }

    const load = (owner?: AbortSignal) =>
      this.loadComponentModule(
        componentPath,
        adapter,
        dependencySnapshot,
        reactVersion,
        moduleServerOrigin,
        reactPeers,
        owner,
      );
    const module = isContentComponent(componentPath)
      ? await withDeadlineSignal(load, MODULE_LOAD_TIMEOUT_MS, "RSC content module", signal)
      : await load(signal);
    const Component = (module.default ?? module.Page ?? module) as unknown;

    if (typeof Component !== "function") {
      throw toError(
        createError({
          type: "config",
          message: "Invalid component",
        }),
      );
    }

    return { component: Component as React.ComponentType<RenderProps>, componentPath };
  }

  private async loadComponentModule(
    componentPath: string,
    adapter: RuntimeAdapter,
    dependencySnapshot: DependencyPinningSnapshot,
    reactVersion?: string,
    moduleServerOrigin?: string,
    reactPeers?: LocalReactPeerSnapshot,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const prepared = getRuntimeModuleLoader(adapter);
    if (prepared) return await prepared.importModule({ kind: "source", path: componentPath });

    if (isContentComponent(componentPath)) {
      const source = await awaitAbortable(adapter.fs.readFile(componentPath), signal);
      const { body, frontmatter } = extractFrontmatter(source);
      const compiled = await awaitAbortable(
        compileContent(
          this.mode,
          this.projectDir,
          body,
          frontmatter,
          componentPath,
          "server",
        ),
        signal,
      );

      return await mdxRenderer.loadModuleESM(compiled.compiledCode, {
        signal,
        adapter,
        sourcePath: componentPath,
        projectId: this.moduleOptions.projectId ?? this.projectDir,
        projectDir: this.projectDir,
        projectSlug: this.moduleOptions.projectSlug,
        contentSourceId: this.moduleOptions.contentSourceId,
        mode: this.mode,
        reactVersion,
        reactPeers,
        serverExternalPackages: this.moduleOptions.serverExternalPackages,
        dependencyPinningCacheKey: dependencySnapshot.cacheKey,
        dependencyPinningDependencies: dependencySnapshot.dependencies,
        dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
        dependencyPinningSource: this.moduleOptions.dependencyPinningSource,
        moduleServerOrigin,
        isLocalProject: this.moduleOptions.isLocalProject === true,
      }) as Record<string, unknown>;
    }

    const source = await adapter.fs.readFile(componentPath);
    const moduleLoader = this.moduleOptions.moduleLoader ?? loadModuleFromSource;
    return await moduleLoader(source, componentPath, this.projectDir, adapter, {
      projectId: this.moduleOptions.projectId ?? this.projectDir,
      projectSlug: this.moduleOptions.projectSlug,
      contentSourceId: this.moduleOptions.contentSourceId,
      dev: this.mode === "development",
      mode: this.mode === "development" ? "preview" : "production",
      reactVersion,
      reactPeers,
      serverExternalPackages: this.moduleOptions.serverExternalPackages,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource: this.moduleOptions.dependencyPinningSource,
      moduleServerOrigin,
    });
  }

  private buildProps(
    pathname: string,
    searchParams: URLSearchParams,
    componentPath?: string,
  ): RenderProps {
    return {
      params: extractParams(pathname, componentPath, this.appDir, this.projectDir),
      searchParams: Object.fromEntries(searchParams),
    };
  }

  private async renderPayload(
    component: React.ComponentType<RenderProps>,
    props: RenderProps,
    componentId: string,
    reactVersion?: string,
    reactRuntime?: ReactServerRuntime,
  ): Promise<RSCPayload> {
    const renderer = this.getRenderer();
    if (!renderer) {
      throw toError(
        createError({
          type: "render",
          message: "Renderer not initialized",
        }),
      );
    }

    const payload = await renderer.renderToPayload(component, props, {
      componentId,
      reactVersion,
      reactRuntime,
    });
    if (!payload) {
      throw toError(
        createError({
          type: "render",
          message: "Failed to render RSC payload",
        }),
      );
    }

    return this.mode === "development" ? payload : RSCProductionOptimizer.optimizePayload(payload);
  }

  private createResponse(payload: RSCPayload, request?: Request): Response {
    const etag = RSCProductionOptimizer.generateETag(payload);

    if (request && this.shouldReturn304(request, etag)) {
      return new Response(null, { status: 304, headers: this.buildHeaders(etag) });
    }

    return new Response(JSON.stringify(payload), {
      headers: this.buildHeaders(etag),
    });
  }

  private shouldReturn304(request: Request, etag: string): boolean {
    return RSCProductionOptimizer.checkETag(request.headers.get("if-none-match"), etag);
  }

  private buildHeaders(etag: string): Record<string, string> {
    const isProd = this.mode === "production";

    const headers: Record<string, string> = {
      "content-type": "application/json",
      vary: RSC_DEPENDENCY_PINNING_HEADER,
      etag,
      ...RSCProductionOptimizer.getCacheHeaders({
        isStatic: false,
        maxAge: isProd ? 60 : 0,
      }),
    };

    if (isProd) {
      headers["content-security-policy"] = RSCProductionOptimizer.generateCSP();
    }

    return headers;
  }

  private createErrorResponse(error: unknown): Response {
    logger.error("Render error:", contentSourceDiagnostic(error) ?? error);

    const message = getErrorMessage(error);
    let vfError;

    // Map specific error messages to appropriate error types
    if (message === "Component not found") {
      vfError = PAGE_NOT_FOUND.create({
        detail: "The requested component could not be found",
      });
    } else if (message === "Invalid component") {
      vfError = COMPONENT_ERROR.create({
        detail: "Component module must export a valid React component",
      });
    } else if (
      message === "Renderer not initialized" || message === "Failed to render RSC payload"
    ) {
      vfError = RENDER_ERROR.create({
        detail: message,
        cause: error instanceof Error ? error : undefined,
      });
    } else {
      // Wrap unknown errors in RFC 9457 format
      vfError = wrapUnknownError(error);
    }

    const response = createErrorResponse(renderErrorForResponse(vfError));
    const varyValues = (response.headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (
      !varyValues.includes("*") &&
      !varyValues.some((value) =>
        value.toLowerCase() === RSC_DEPENDENCY_PINNING_HEADER.toLowerCase()
      )
    ) {
      varyValues.push(RSC_DEPENDENCY_PINNING_HEADER);
      response.headers.set("vary", varyValues.join(", "));
    }
    return response;
  }
}
