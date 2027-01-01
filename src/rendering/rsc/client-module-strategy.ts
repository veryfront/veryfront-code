import { parseModuleAddress } from "#veryfront/modules/loader-shared/exact-source.ts";
import {
  getReactCDNUrl,
  getReactDOMClientCDNUrl,
  REACT_DEFAULT_VERSION,
} from "#veryfront/utils/constants/cdn.ts";
import { base64urlEncode } from "#veryfront/utils/base64url.ts";
import {
  getDocumentImportMapImports,
  importMapOwnsSpecifier,
} from "#veryfront/utils/import-map.ts";
import { FS_PATH_PREFIX, RSC_DEPENDENCY_PINNING_HEADER, RSC_PATH_PREFIX } from "./constants.ts";
import { rscLogger } from "../client/browser-logger.ts";
import { findServerHydrationDataElement } from "#veryfront/html/hydration-data-element.ts";

export type ClientModuleStrategy = "fs" | "rsc-module";

export interface ClientModuleStrategyOptions {
  isLocalProject?: boolean;
  environment?: "preview" | "production";
}

export interface ClientRuntimeHydrationData {
  pagePath?: string;
  clientModuleStrategy?: ClientModuleStrategy;
  /** Production release asset URLs keyed by source module path. */
  releaseAssetModules?: Record<string, string>;
  isolatedClientPage?: boolean;
  clientBoundaries?: boolean;
  headings?: Array<{ id: string; text: string; level: number }>;
  dev?: boolean;
  /** React version used for both server rendering and browser hydration. */
  reactVersion?: string;
  /** Route slug for the current page (from the route match). */
  slug?: string;
  /** Route params from the initial match — used to seed the reactive router. */
  params?: Record<string, string | string[]>;
  /** Page frontmatter — exposed reactively via `usePageContext()`. */
  frontmatter?: Record<string, unknown>;
  /**
   * Props returned by the page's `getServerData` — exposed reactively via
   * `usePageContext().data` so a hydrated client tree under an App/RSC page
   * reseeds with the same server data the server render used.
   */
  props?: Record<string, unknown>;
  /** Request-scoped dependency snapshot used to version browser module URLs. */
  dependencyPinningCacheKey?: string;
}

export interface ClientModuleUrlOptions {
  strategy: ClientModuleStrategy;
  rel: string;
  absPath?: string;
  version?: string;
  dependencyPinningCacheKey?: string;
  releaseAssetModules?: Record<string, string> | null;
}

export function determineClientModuleStrategy(
  options: ClientModuleStrategyOptions,
): ClientModuleStrategy {
  // Only emit the `fs` strategy when the server is backed by a real on-disk
  // project (server-trusted `isLocalProject` signal). The `/_veryfront/fs/`
  // handler that serves those modules was narrowed to local projects only
  // under VULN-SRV-1/2: honoring a client-reachable `environment === "preview"`
  // here would advertise a dev-only endpoint that returns 404 in preview pods
  // and — more importantly — mixes the preview-mode signal (environment) with
  // the local-filesystem signal (isLocalProject). Preview pods serve the same
  // compiled client modules as production, via the RSC module endpoint.
  return options.isLocalProject ? "fs" : "rsc-module";
}

export function readHydrationData(
  doc: Document = document,
): ClientRuntimeHydrationData | null {
  try {
    const el = findServerHydrationDataElement(doc);
    if (!el) return null;
    return JSON.parse(el.textContent || "{}") as ClientRuntimeHydrationData;
  } catch (e) {
    rscLogger.debug("hydration data parse failed", e);
    return null;
  }
}

/**
 * Update the page-owned hydration state with the dependency snapshot returned
 * by an RSC transport. The token is server-issued and deliberately restricted
 * to enabled snapshot keys before it is persisted in the DOM.
 */
export function seedHydrationDependencyPins(
  doc: Document,
  dependencyPinningCacheKey: string | null | undefined,
): boolean {
  if (!dependencyPinningCacheKey?.startsWith("on:")) return false;

  try {
    const el = findServerHydrationDataElement(doc);
    if (!el) return false;
    const hydrationData = JSON.parse(el.textContent || "{}") as ClientRuntimeHydrationData;
    hydrationData.dependencyPinningCacheKey = dependencyPinningCacheKey;
    el.textContent = JSON.stringify(hydrationData);
    return true;
  } catch (e) {
    rscLogger.debug("hydration dependency snapshot seed failed", e);
    return false;
  }
}

export function resolveClientModuleStrategy(
  hydrationData: ClientRuntimeHydrationData | null,
): ClientModuleStrategy {
  if (hydrationData?.clientModuleStrategy) {
    return hydrationData.clientModuleStrategy;
  }

  return hydrationData?.dev ? "fs" : "rsc-module";
}

export function appendClientModuleVersion(url: string, version?: string): string {
  if (!version) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${encodeURIComponent(version)}`;
}

export function appendClientModuleDependencyPins(
  url: string,
  dependencyPinningCacheKey?: string,
): string {
  if (!dependencyPinningCacheKey?.startsWith("on:")) return url;

  const hashIndex = url.indexOf("#");
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex);
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const path = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const params = new URLSearchParams(
    queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1),
  );

  params.set("pins", dependencyPinningCacheKey);
  const query = params.toString();
  return `${path}${query ? `?${query}` : ""}${hash}`;
}

export function buildFsClientModuleUrl(path: string, version?: string): string {
  return appendClientModuleVersion(
    `${FS_PATH_PREFIX}${base64urlEncode(path)}.js`,
    version,
  );
}

export function buildRSCModuleUrl(
  rel: string,
  version?: string,
  dependencyPinningCacheKey?: string,
): string {
  const v = version ? `&v=${encodeURIComponent(version)}` : "";
  return appendClientModuleDependencyPins(
    `${RSC_PATH_PREFIX}module?rel=${encodeURIComponent(rel)}${v}`,
    dependencyPinningCacheKey,
  );
}

/**
 * Build headers for fetch-capable RSC transports. Application query parameters
 * remain application-owned; only dynamic import URLs carry snapshots in their
 * query string because import() cannot attach request headers.
 */
export function buildRSCTransportHeaders(
  hydrationData: ClientRuntimeHydrationData | null,
): Record<string, string> {
  const dependencyPinningCacheKey = hydrationData?.dependencyPinningCacheKey;
  return dependencyPinningCacheKey?.startsWith("on:")
    ? { [RSC_DEPENDENCY_PINNING_HEADER]: dependencyPinningCacheKey }
    : {};
}

export function buildRSCActionUrl(
  _hydrationData: ClientRuntimeHydrationData | null,
): string {
  return `${RSC_PATH_PREFIX}action`;
}

function normalizeReleaseAssetModulePath(path: string): string {
  // Only module endpoint URLs add a transport suffix. In a logical
  // reference such as /Counter.js, .js belongs to the source filename.
  const key = path.replace(/^\/+/, "");
  return key.startsWith("_vf_modules/")
    ? key.slice("_vf_modules/".length).replace(/\.js$/, "")
    : key;
}

const RELEASE_ASSET_SOURCE_EXTENSION = /\.(tsx|ts|jsx|mdx|js|mjs)$/;

function releaseAssetModuleCandidates(path: string): string[] {
  const address = parseModuleAddress(path);
  const normalized = normalizeReleaseAssetModulePath(address.path);
  if (address.exact) return RELEASE_ASSET_SOURCE_EXTENSION.test(normalized) ? [normalized] : [];
  const candidates = [path, normalized];
  if (!RELEASE_ASSET_SOURCE_EXTENSION.test(normalized)) {
    candidates.push(
      `${normalized}.tsx`,
      `${normalized}.ts`,
      `${normalized}.jsx`,
      `${normalized}.mdx`,
      `${normalized}.js`,
      `${normalized}.mjs`,
    );
  }
  return Array.from(new Set(candidates));
}

export function resolveReleaseAssetModuleUrl(
  releaseAssetModules: Record<string, string> | null | undefined,
  path: string,
): string | null {
  if (!releaseAssetModules) return null;

  const exact = releaseAssetModules[path];
  if (exact) return exact;
  const matches = releaseAssetModuleCandidates(path)
    .map((candidate) => releaseAssetModules[candidate])
    .filter((url): url is string => typeof url === "string" && url.length > 0);
  // Older references omit the source ending. Leave ambiguous addresses to
  // the module endpoint, which reports that no unique source can answer them.
  return matches.length === 1 ? matches[0]! : null;
}

export function buildClientModuleUrl(options: ClientModuleUrlOptions): string | null {
  if (options.strategy === "fs") {
    const fsPath = options.absPath ?? options.rel;
    return fsPath
      ? appendClientModuleDependencyPins(
        buildFsClientModuleUrl(fsPath, options.version),
        options.dependencyPinningCacheKey,
      )
      : null;
  }

  const releaseAssetUrl = resolveReleaseAssetModuleUrl(
    options.releaseAssetModules,
    options.rel,
  );
  if (releaseAssetUrl) return releaseAssetUrl;

  return buildRSCModuleUrl(
    options.rel,
    options.version,
    options.dependencyPinningCacheKey,
  );
}

export function getHydrationReactImportSpecifiers(
  doc: Document = document,
  version: string = REACT_DEFAULT_VERSION,
): { react: string; reactDomClient: string } {
  const imports = getDocumentImportMapImports(doc);

  return {
    react: importMapOwnsSpecifier("react", imports) ? "react" : getReactCDNUrl(version),
    reactDomClient: importMapOwnsSpecifier("react-dom/client", imports)
      ? "react-dom/client"
      : getReactDOMClientCDNUrl(version),
  };
}

/**
 * The import specifier for the framework router module, or `null` if the page's
 * import map does not own it. Returned as a value (not a literal) so callers can
 * `import(specifier)` and have the bundler leave it as a runtime import — the
 * module resolves to the app's React instance, which is required for the
 * provider's hooks to run under the same React as the hydrated component.
 */
export function getHydrationRouterImportSpecifier(doc: Document = document): string | null {
  const imports = getDocumentImportMapImports(doc);
  return importMapOwnsSpecifier("veryfront/router", imports) ? "veryfront/router" : null;
}
