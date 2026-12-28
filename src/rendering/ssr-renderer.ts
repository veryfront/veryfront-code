import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { RENDER_ERROR } from "#veryfront/errors";
import { SSR_MAX_BUFFERED_BYTES, SSR_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { pipeToReadableStream } from "../react/compat/ssr-adapter/pipeable-stream.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import {
  getReactVersionInfo,
  renderToStreamAdapter,
  renderToStringAdapter,
} from "#veryfront/react";
import { isCompiledBinary, rendererLogger as logger } from "#veryfront/utils";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import type * as React from "react";
import { awaitAbortable, createAbortError, throwIfAborted } from "#veryfront/utils/abort.ts";
import { streamToString } from "./utils/index.ts";
import { setupSSRGlobals } from "./ssr-globals.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import {
  normalizeReactVersion,
  resolveProjectReactDeclaration,
  resolveProjectReactVersion,
  stripSemverRange,
} from "#veryfront/transforms/esm/package-registry.ts";
import type { ServerRenderContextValue } from "#veryfront/react/server-render-context.ts";
import {
  type ReactServerRuntime,
  resolveSSRRuntime,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

function supportsStreamingReactVersion(version: string): boolean {
  return Number(version.split(".")[0]) >= 18;
}

function attachAllReady<T extends ReadableStream<Uint8Array>>(
  stream: T,
  allReady?: Promise<unknown>,
): T {
  if (!allReady) return stream;
  return Object.assign(stream, { allReady });
}

export interface SSRRenderOptions {
  reactPeers?: LocalReactPeerSnapshot;
  mode: string;
  wantsStream: boolean;
  /** Realm-local renderer modules owned by the selected artifact generation. */
  reactRuntime?: ReactServerRuntime;
  /** Response-scoped CSP nonce for React-owned bootstrap scripts. */
  nonce?: string;
  /** Request capabilities that must survive async React retries. */
  renderContext?: ServerRenderContextValue;
  debugMode?: boolean;
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  /** Maximum UTF-8 bytes retained when the result must be buffered. */
  maxBufferedBytes?: number;
  /** Stops the render and rejects it with the abort reason. */
  signal?: AbortSignal;
}

export interface SSRRenderResult {
  html: string;
  stream: ReadableStream | null;
}

export class SSRRenderer {
  private readonly mode: string;
  private readonly projectDir?: string;
  private readonly config?: VeryfrontConfig;
  private resolvedReactVersion: string | null = null;

  constructor(
    mode: string,
    private readonly adapter?: RuntimeAdapter,
    projectDir?: string,
    _projectId?: string,
    config?: VeryfrontConfig,
  ) {
    this.mode = mode;
    this.projectDir = projectDir;
    this.config = config;
    const legacyVersions = config?.client?.cdn?.versions;
    const configuredVersion = config?.react?.version ??
      (legacyVersions && legacyVersions !== "auto" ? legacyVersions.react : undefined);
    if (configuredVersion) {
      // Preserve early version metadata without selecting host peers. Rendering
      // resolves the actual graph lazily, including caller-supplied runtimes.
      this.resolvedReactVersion = normalizeReactVersion(stripSemverRange(configuredVersion));
    }
  }

  private async getReactVersion(
    dependencyPinningCacheKey?: string,
    dependencyPinningDependencies?: Readonly<Record<string, string>>,
    dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      dependencyPinningDependencies !== undefined ||
      dependencyPinningCacheKey?.startsWith("on:")
    ) {
      return await awaitAbortable(
        resolveProjectReactVersion({
          adapter: this.adapter,
          projectDir: this.projectDir,
          config: this.config,
          dependencyPinningCacheKey,
          dependencyPinningDependencies,
          dependencyPinningConfiguredVersions,
        }),
        signal,
      );
    }

    this.resolvedReactVersion = await awaitAbortable(
      resolveProjectReactVersion({
        adapter: this.adapter,
        projectDir: this.projectDir,
        config: this.config,
      }),
      signal,
    );
    return this.resolvedReactVersion;
  }

  async renderToHTML(
    pageElement: React.ReactElement,
    options: SSRRenderOptions,
  ): Promise<SSRRenderResult> {
    const { signal } = options;
    throwIfAborted(signal);
    setupSSRGlobals();

    let reactVersion: string;
    let reactRuntime = options.reactRuntime;
    if (reactRuntime || options.reactPeers || getRuntimeModuleLoader(this.adapter)) {
      const requestedVersion = await awaitAbortable(
        resolveProjectReactDeclaration({
          projectDir: this.projectDir,
          config: this.config,
          dependencyPinningCacheKey: options.dependencyPinningCacheKey,
          dependencyPinningDependencies: options.dependencyPinningDependencies,
          dependencyPinningConfiguredVersions: options.dependencyPinningConfiguredVersions,
        }),
        signal,
      );
      const runtime = await awaitAbortable(
        resolveSSRRuntime({
          reactRuntime,
          reactVersion: requestedVersion,
          renderContext: options.renderContext,
          reactPeers: options.reactPeers,
        }, this.adapter),
        signal,
      );
      if (!runtime.react) {
        throw RENDER_ERROR.create({ detail: "Prepared React runtime is unavailable" });
      }
      reactRuntime = { react: runtime.react, server: runtime.server };
      reactVersion = runtime.react.version;
      this.resolvedReactVersion = reactVersion;
    } else {
      reactVersion = await this.getReactVersion(
        options.dependencyPinningCacheKey,
        options.dependencyPinningDependencies,
        options.dependencyPinningConfiguredVersions,
        signal,
      );
    }
    const wantsStreamingMode = this.mode === "production" || options.wantsStream;
    const compiledBinary = isCompiledBinary();
    const maxBufferedBytes = options.maxBufferedBytes ?? SSR_MAX_BUFFERED_BYTES;

    if (compiledBinary && wantsStreamingMode) {
      logger.debug(
        "Streaming SSR disabled in compiled binary (using string rendering)",
        {
          reactVersion,
          reason: "Workers with blob URLs not supported in deno compile binaries",
        },
      );
    }

    const useStreaming = !compiledBinary &&
      wantsStreamingMode &&
      supportsStreamingReactVersion(reactVersion);

    if (!useStreaming) {
      logger.debug("Using string SSR", {
        mode: this.mode,
        reactVersion,
      });

      const html = await withSpan(
        SpanNames.SSR_REACT_RENDER,
        () =>
          renderToStringAdapter(pageElement, {
            identifierPrefix: "vf",
            maxBufferedBytes,
            nonce: options.nonce,
            renderContext: options.renderContext,
            reactVersion,
            reactRuntime,
            signal,
          }, this.adapter),
        {
          "ssr.method": "string",
          "ssr.react_version": reactVersion,
        },
      );

      throwIfAborted(signal);
      return { html, stream: null };
    }

    logger.debug("Rendering via streaming adapter", {
      reactVersion,
      delivery: options.wantsStream ? "stream" : "string",
    });

    const renderResult = await withSpan(
      SpanNames.SSR_REACT_RENDER,
      () =>
        renderToStreamAdapter(pageElement, {
          identifierPrefix: "vf",
          maxBufferedBytes,
          nonce: options.nonce,
          renderContext: options.renderContext,
          reactVersion,
          reactRuntime,
          signal,
        }, this.adapter),
      {
        "ssr.method": "streaming",
        "ssr.react_version": reactVersion,
        "ssr.wants_stream": options.wantsStream,
      },
    );

    if (renderResult.stream) {
      if (options.wantsStream) {
        if (signal?.aborted) {
          const reason = createAbortError(signal.reason);
          renderResult.stream.cancel(reason).catch(() => {
            /* expected: the stream may already be closed or errored */
          });
          throw reason;
        }
        logger.debug("True streaming SSR - returning stream without buffering");
        return { html: "", stream: attachAllReady(renderResult.stream, renderResult.allReady) };
      }

      const html = await streamToString(
        renderResult.stream,
        SSR_TIMEOUT_MS,
        maxBufferedBytes,
        signal,
      );

      if (options.debugMode) {
        logger.debug("Streaming SSR completed (buffered)", { htmlLength: html.length });
      }

      return { html, stream: null };
    }

    if (renderResult.pipe) {
      if (options.wantsStream) {
        if (signal?.aborted) {
          renderResult.abort?.();
          throw createAbortError(signal.reason);
        }
        logger.debug("Converting pipeable stream to ReadableStream for true streaming");
        const source = pipeToReadableStream(renderResult.pipe, renderResult.abort);
        const stream = renderResult.guardStream?.(source) ?? source;
        return { html: "", stream: attachAllReady(stream, renderResult.allReady) };
      }

      logger.debug("Converting pipeable stream to string (Node.js renderToPipeableStream)");
      const html = await streamToString(
        renderResult.guardStream?.(pipeToReadableStream(renderResult.pipe, renderResult.abort)) ??
          pipeToReadableStream(renderResult.pipe, renderResult.abort),
        SSR_TIMEOUT_MS,
        maxBufferedBytes,
        signal,
      );

      if (options.debugMode) {
        logger.debug("Pipeable SSR completed", { htmlLength: html.length });
      }

      return { html, stream: null };
    }

    throwIfAborted(signal);
    if (renderResult.html) return { html: renderResult.html, stream: null };

    throw RENDER_ERROR.create({
      detail: "SSR failed - no output",
    });
  }

  getRenderingStrategy(): {
    method: "streaming" | "string";
    reactVersion: string;
    features: {
      streaming: boolean;
      suspense: boolean;
      concurrent: boolean;
    };
  } {
    const reactVersion = this.resolvedReactVersion ?? getReactVersionInfo().version;
    const hasStreamingSupport = supportsStreamingReactVersion(reactVersion);
    const useStreaming = this.mode === "production" && hasStreamingSupport;

    return {
      method: useStreaming ? "streaming" : "string",
      reactVersion,
      features: {
        streaming: hasStreamingSupport,
        suspense: hasStreamingSupport,
        concurrent: hasStreamingSupport,
      },
    };
  }

  supportsStreaming(): boolean {
    const reactVersion = this.resolvedReactVersion ?? getReactVersionInfo().version;
    return supportsStreamingReactVersion(reactVersion);
  }
}
