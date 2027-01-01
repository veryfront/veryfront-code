import type { PreviewVersion } from "../project-render-trial.ts";
import type { QueryReads } from "../query-reads.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { RenderResult } from "#veryfront/types";
import type { BuildVersion } from "#veryfront/utils/version.ts";
import type { PageFileManifest } from "#veryfront/release-assets/client-module-map.ts";
import type { DependencyPinningSourceInput } from "#veryfront/transforms/esm/package-registry.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";

export type { RenderResult };

/** A visit to a preview whose pages are checked or tried in the project's worker. */
export interface PreviewVisit extends PreviewVersion {
  /** Hears which file the visited page is. */
  onPage(path: string): void;
}

export interface RendererOptions {
  projectDir: string;
  /** Compile vocabulary. Selects minification and tree shaking. */
  mode: "development" | "production";
  /**
   * Request vocabulary. Selects preview-only instrumentation such as Studio
   * Navigator node positions. Defaults to "production" so an unset value never
   * turns that instrumentation on.
   */
  environment?: "preview" | "production";
  /** Whether browser-facing local filesystem module URLs are trusted. */
  isLocalProject?: boolean;
  port?: number;
  adapter?: RuntimeAdapter;
  moduleServerUrl?: string;
  config?: VeryfrontConfig;
  /** Project ID (UUID) for SSR cache isolation in multi-project mode */
  projectId?: string;
  /** Project slug for logging and HTTP fallback */
  projectSlug?: string;
  /** Content source identifier for cache isolation (branch or release) */
  contentSourceId?: string;
  directories?: {
    app?: string;
    pages?: string;
    components?: string[];
  };
}

export interface RenderOptions {
  /** Request snapshot shared by source loading and renderer imports. */
  reactPeers?: LocalReactPeerSnapshot;
  /** Internal cache identity derived from the captured peers at render admission. */
  reactRuntimeCacheScope?: string;
  params?: Record<string, string | string[]>;
  props?: Record<string, unknown>;
  delivery?: "string" | "stream";
  /** Set on the SSR error path: absolute path to the app-router error.tsx to hydrate. */
  errorPath?: string;
  request?: Request;
  /** Internal signal for the render owner's total deadline. */
  abortSignal?: AbortSignal;
  url?: URL;
  /** Restrict data fetching to static hooks, even when a request context exists. */
  staticDataOnly?: boolean;
  /** Optional cache key override; defaults to slug + normalized query params (without page/theme prefix) */
  cacheKey?: string;
  nonce?: string;
  studioEmbed?: boolean;
  projectId?: string;
  pageId?: string;
  colorScheme?: "light" | "dark";
  /** Whether colorScheme was set via color_mode URL param (needs localStorage persistence) */
  colorSchemeFromParam?: boolean;
  /** Whether colorScheme was set via Sec-CH-Prefers-Color-Scheme header */
  colorSchemeFromHeader?: boolean;
  /** Deployment environment (preview or production) */
  environment?: "preview" | "production";
  /** Project slug for HTTP fallback in multi-project mode */
  projectSlug?: string;
  /** Content source identifier for cache isolation (branch name or release ID) */
  contentSourceId?: string;
  /** Internal request-scoped dependency-pinning state for render/transform caches. */
  dependencyPinningCacheKey?: string;
  /** Immutable package map paired with dependencyPinningCacheKey. */
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  /** Exact package source namespace paired with the immutable snapshot. */
  dependencyPinningSource?: DependencyPinningSourceInput;
  /** Verified application identity admitted by the host-owned auth boundary. */
  applicationIdentity?: ApplicationIdentity | null;
  /** Release ID for production renders (drives release asset manifest consumption) */
  releaseId?: string;
  /** Request-scoped ready release asset manifest, shared by cache keys and HTML generation. */
  releaseAssetManifest?: PageFileManifest | null;
  /** Skip cache check in pipeline (cache already checked by Renderer) */
  skipCacheCheck?: boolean;
  /** Skip cache persistence (used for prefetch/aux renders like CSS generation) */
  skipCachePersist?: boolean;
  /** Disable HMR scripts (for embedded iframes where WebSocket is unwanted) */
  noHmr?: boolean;
  /** Force production client scripts even when rendering a local project */
  forceProductionScripts?: boolean;
  /** Internal record of the query params that the render read. */
  queryReads?: QueryReads;
  /** Internal: the request joined a render that failed, so its own failure is no new one. */
  repeatsFailure?: boolean;
  /**
   * Internal: when rendering was asked for (`performance.now()`), if the page may be tried in the
   * project's worker. Missing for a render whose result may not be the answer.
   */
  trialStartedAt?: number;
  /** Internal: the visited preview, when its project's previews have a stage. */
  previewVisit?: PreviewVisit;
  /** Internal SSR module-tracking session id for first-response manifest preloads */
  renderSessionId?: string;
  /** Project-relative layout props serialized for browser reconstruction. */
  layoutProps?: Record<string, Record<string, unknown>>;
  /** App Router server page whose client components own independent roots. */
  clientBoundaries?: boolean;
  /** Server-side scope of module references for this document. */
  clientBoundaryScope?: string;
  /** Internal server/client ownership plan for App Router page hydration. */
  clientPageIsland?: {
    clientLayoutPaths: string[];
    hasServerLayouts: boolean;
  };
}

export interface RenderContext {
  slug: string;
  options?: RenderOptions;
}

/** Page data for SPA client-side navigation without pre-rendered HTML. */
export interface PageDataResponse {
  slug: string;
  pagePath: string;
  pageType: "mdx" | "md" | "tsx" | "jsx" | "ts" | "js";
  layouts: Array<{ kind: "mdx" | "tsx"; path: string }>;
  providers: string[];
  frontmatter: Record<string, unknown>;
  props: Record<string, unknown>;
  params: Record<string, string | string[]>;
  layoutProps: Record<string, Record<string, unknown>>;
  buildVersion: BuildVersion;
  /** Dependency snapshot token for browser module cache identity. */
  dependencyPinningCacheKey?: string;
  appPath?: string;
  /** Project-relative path to the app-router error.tsx that wraps the page (client boundary). */
  errorPath?: string;
  /** Page and client layout modules render inside a server-owned layout island. */
  isolatedClientPage?: boolean;
  /** Server-owned layout markup requires a document navigation for this target. */
  requiresFullDocumentNavigation?: boolean;
  /** Production release id used to version fallback module URLs. */
  releaseId?: string;
  /** Production release asset URLs keyed by logical source path. */
  releaseAssetModules?: Record<string, string>;
  /** The list names only this page's own files, which load by hash everywhere. */
  listsOwnFiles?: boolean;
  /** Headings extracted from MDX for sidebar/TOC navigation */
  headings?: Array<{ id: string; text: string; level: number }>;
  /** JIT-compiled Tailwind CSS for this page (for SPA navigation in prod mode) */
  css?: string;
  /** Client action for the SPA CSS tag when no route CSS payload is sent. */
  cssAction?: "clear";
  /**
   * Error message if CSS generation failed.
   * When set, the css field will be undefined and clients should fall back
   * to inline styles or show a warning. This surfaces silent CSS failures
   * instead of serving broken pages with no indication of the problem.
   */
  cssError?: string;
  /**
   * True when page or layout data came from `getServerData`. The page-data
   * endpoint never caches such a payload and does not send this field.
   */
  serverData?: boolean;
  /**
   * True when the payload is the same whatever the query params are that the cache
   * key leaves out. Absent means that it may depend on them. Not sent to the browser.
   */
  ignoresLeftOutParams?: boolean;
  /** True when a file could not be read, so a later visit can list others. Not sent. */
  hasPartialFileList?: boolean;
}
