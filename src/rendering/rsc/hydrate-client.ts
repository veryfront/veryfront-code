import { prepareFrameworkTitlesForReact } from "#veryfront/html/client-head-manager.ts";
import { appendDependencyPinningVersion } from "#veryfront/html/hydration-script-builder/runtime/module-urls.ts";
// Experimental client-side hydrator for RSC "use client" boundaries
// Minimal: hydrate default export without props in dev

import { rscLogger } from "../client/browser-logger.ts";
import { base64urlEncode } from "#veryfront/utils/base64url.ts";
import type * as ReactTypes from "react";
import {
  appendClientModuleDependencyPins,
  appendClientModuleVersion,
  buildClientModuleUrl,
  buildRSCTransportHeaders,
  type ClientModuleStrategy,
  type ClientRuntimeHydrationData,
  getHydrationReactImportSpecifiers,
  readHydrationData,
  resolveClientModuleStrategy,
  resolveReleaseAssetModuleUrl,
} from "./client-module-strategy.ts";
import {
  CLIENT_BOUNDARY_FRAGMENT_REF,
  materializeClientBoundaryChildren,
  parseClientBoundaryChildren,
} from "./client-boundary-payload.ts";
import type { RSCNode } from "./types.ts";
import { wrapWithRouterProvider } from "./hydration-router.ts";
import {
  recoverFromDependencySnapshotConflict,
  recoverFromSnapshotBoundModuleFailure,
} from "./dependency-snapshot-recovery.ts";
export type HydrationManifest = {
  version: number;
  hash?: string;
  dependencyPinningCacheKey?: string;
  components?: Record<string, string>;
  modules: { id: string; clientRef: string; exports: string[] }[];
  graphIds?: {
    client: { id: string; path: string; rel: string }[];
    server: { id: string; path: string; rel: string }[];
  };
};

interface ClientModule {
  default?: ReactTypes.ComponentType<unknown>;
  [exportName: string]: ReactTypes.ComponentType<unknown> | unknown;
}

interface ClientModuleImportOptions {
  importModule?: (moduleUrl: string) => Promise<ClientModule>;
  recoverSnapshotFailure?: (moduleUrl: string) => Promise<boolean>;
  releaseAssetModules?: ClientRuntimeHydrationData["releaseAssetModules"];
}

interface ReactRoot {
  render(children: ReactTypes.ReactNode): void;
  unmount(): void;
}

declare global {
  interface Window {
    __VF_CLIENT_MOD_CACHE?: Map<string, ClientModule>;
    __VF_MANIFEST_HASH?: string;
    __VF_TEST_MODE__?: boolean;
    __VF_HYDRATE_CALLED?: boolean;
  }

  var __VF_CLIENT_MOD_CACHE: Map<string, ClientModule> | undefined;
  var __VF_MANIFEST_HASH: string | undefined;
  var __VF_TEST_MODE__: boolean | undefined;
  var __VF_HYDRATE_CALLED: boolean | undefined;
}

const MAX_CLIENT_MOD_CACHE_SIZE = 100;

function setClientModCache(key: string, mod: ClientModule): void {
  globalThis.__VF_CLIENT_MOD_CACHE ??= new Map();

  if (globalThis.__VF_CLIENT_MOD_CACHE.size >= MAX_CLIENT_MOD_CACHE_SIZE) {
    const oldest = globalThis.__VF_CLIENT_MOD_CACHE.keys().next().value;
    if (oldest) globalThis.__VF_CLIENT_MOD_CACHE.delete(oldest);
  }

  globalThis.__VF_CLIENT_MOD_CACHE.set(key, mod);
}

export interface ParsedClientRef {
  rel?: string;
  moduleUrl?: string;
  exportName: string;
}

export function parseClientRef(ref: string): ParsedClientRef | null {
  // Export names may include $, -, and . in addition to alphanumeric + underscore.
  // Path portion allows any characters up to the last #.
  const m = /^\/app\/(.+)#([\w$.-]+)$/.exec(ref);
  if (m) {
    return { rel: `/${m[1] || ""}`, exportName: m[2] || "default" };
  }

  const direct = /^(\/(?:_veryfront|_vf_modules)\/[^#]+)#([\w$.-]+)$/.exec(ref);
  if (direct) {
    return { moduleUrl: direct[1], exportName: direct[2] || "default" };
  }

  rscLogger.debug("hydrate: unrecognised client ref format, skipping", { ref });
  return null;
}

export function readClientBoundaryProps(el: HTMLElement): Record<string, unknown> {
  const serialized = el.dataset?.rscProps;
  if (!serialized) return {};

  try {
    const props = JSON.parse(serialized) as unknown;
    return props && typeof props === "object" && !Array.isArray(props)
      ? props as Record<string, unknown>
      : {};
  } catch (error) {
    rscLogger.debug("hydrate: invalid client boundary props, using empty props", error);
    return {};
  }
}

export function readClientBoundaryChildren(el: HTMLElement): RSCNode[] {
  return parseClientBoundaryChildren(el.dataset?.rscChildren);
}

export const base64url = base64urlEncode;

export function buildHydrationManifestUrl(
  _hydrationData: ReturnType<typeof readHydrationData>,
): string {
  return "/_veryfront/rsc/manifest";
}

export function buildHydrationManifestHeaders(
  hydrationData: ReturnType<typeof readHydrationData>,
): Record<string, string> {
  return buildRSCTransportHeaders(hydrationData);
}

async function fetchManifest(doc: Document = document): Promise<HydrationManifest | null> {
  try {
    const hydrationData = readHydrationData(doc);
    const res = await fetch(buildHydrationManifestUrl(hydrationData), {
      headers: buildHydrationManifestHeaders(hydrationData),
    });
    if (!res.ok) {
      await recoverFromDependencySnapshotConflict(res);
      return null;
    }
    return (await res.json()) as HydrationManifest;
  } catch (_) {
    /* expected: manifest fetch may fail when RSC is not configured */
    return null;
  }
}

export async function importClientModule(
  manifest: HydrationManifest,
  reference: ParsedClientRef,
  strategy: ClientModuleStrategy,
  options: ClientModuleImportOptions = {},
): Promise<ClientModule | null> {
  const moduleUrl = resolveClientBoundaryModuleUrl(
    manifest,
    reference,
    strategy,
    options.releaseAssetModules,
  );
  if (!moduleUrl) return null;
  // Legacy direct RSC URLs carry the snapshot but may omit the manifest version.
  const cacheKey = `${moduleUrl}#${manifest.hash ?? ""}`;

  try {
    const cached = globalThis.__VF_CLIENT_MOD_CACHE?.get(cacheKey);
    if (cached) return cached;
  } catch (e) {
    rscLogger.debug("hydrate: cache get failed", e);
  }

  try {
    const mod = await (options.importModule ?? ((url) => import(url) as Promise<ClientModule>))(
      moduleUrl,
    );

    try {
      setClientModCache(cacheKey, mod);
    } catch (e) {
      rscLogger.debug("hydrate: cache set failed", e);
    }

    return mod;
  } catch (e) {
    rscLogger.debug("hydrate: failed to import module", { moduleUrl, error: e });
    await (options.recoverSnapshotFailure ?? recoverFromSnapshotBoundModuleFailure)(moduleUrl);
    return null;
  }
}

export function resolveClientBoundaryModuleUrl(
  manifest: HydrationManifest,
  reference: ParsedClientRef,
  strategy: ClientModuleStrategy,
  releaseAssetModules?: ClientRuntimeHydrationData["releaseAssetModules"],
): string | null {
  if (reference.moduleUrl?.startsWith("/_vf_modules/")) {
    return resolveReleaseAssetModuleUrl(releaseAssetModules, reference.moduleUrl) ??
      appendDependencyPinningVersion(
        appendClientModuleVersion(reference.moduleUrl, manifest.hash),
        manifest,
      );
  }
  if (reference.moduleUrl) {
    return appendClientModuleDependencyPins(
      reference.moduleUrl,
      manifest.dependencyPinningCacheKey,
    );
  }
  if (!reference.rel) return null;

  const absPath = manifest.graphIds?.client.find((entry) => entry.rel === reference.rel)?.path;
  return buildClientModuleUrl({
    strategy,
    rel: reference.rel,
    absPath,
    version: manifest.hash,
    dependencyPinningCacheKey: manifest.dependencyPinningCacheKey,
    releaseAssetModules,
  });
}

export function selectTopLevelClientBoundaries(doc: Document): HTMLElement[] {
  const boundaries = Array.from(
    doc.querySelectorAll<HTMLElement>("[data-client-ref]"),
  );
  const boundarySet = new Set<HTMLElement>(boundaries);

  return boundaries.filter((boundary) => {
    let ancestor = boundary.parentElement;
    while (ancestor) {
      if (boundarySet.has(ancestor)) return false;
      ancestor = ancestor.parentElement;
    }
    return true;
  });
}

function isHydratableComponent(value: unknown): boolean {
  if (typeof value === "function") return true;
  const type = value && typeof value === "object" && (value as { $$typeof?: symbol }).$$typeof;
  return type === Symbol.for("react.memo") || type === Symbol.for("react.forward_ref") ||
    type === Symbol.for("react.lazy");
}

async function resolveBoundaryComponent(
  ref: string,
  manifest: HydrationManifest,
  clientModuleStrategy: ClientModuleStrategy,
  releaseAssetModules: ClientRuntimeHydrationData["releaseAssetModules"],
): Promise<unknown> {
  const parsed = parseClientRef(ref);
  if (!parsed) return null;
  const mod = await importClientModule(manifest, parsed, clientModuleStrategy, {
    releaseAssetModules,
  });
  if (!mod) return null;
  let component = mod[parsed.exportName];
  if (!component && !ref.startsWith("/_vf_modules/")) component = mod.default;
  return isHydratableComponent(component) ? component : null;
}

async function resolveBoundaryChild(
  componentId: string,
  manifest: HydrationManifest,
  clientModuleStrategy: ClientModuleStrategy,
  releaseAssetModules: ClientRuntimeHydrationData["releaseAssetModules"],
): Promise<unknown> {
  const moduleEntry = manifest.modules.find((entry) => entry.id === componentId);
  const componentUrl = manifest.components?.[componentId];
  const fallbackRef = componentUrl ? `${componentUrl}#default` : undefined;
  const clientRef = componentId.startsWith("/_vf_modules/")
    ? componentId
    : moduleEntry?.clientRef ?? fallbackRef;
  if (!clientRef) throw new Error(`Unknown client boundary child: ${componentId}`);

  const childReference = parseClientRef(clientRef);
  if (!childReference) throw new Error(`Invalid client boundary child: ${componentId}`);
  const childModule = await importClientModule(
    manifest,
    childReference,
    clientModuleStrategy,
    { releaseAssetModules },
  );
  const Child = childModule?.[childReference.exportName] ??
    (clientRef.startsWith("/_vf_modules/") ? undefined : childModule?.default);
  if (!isHydratableComponent(Child)) {
    throw new Error(`Unavailable client boundary child: ${componentId}`);
  }
  return Child;
}

async function hydrateBoundary(
  el: HTMLElement,
  manifest: HydrationManifest,
  hydrationData: ClientRuntimeHydrationData | null,
  doc: Document,
  React: typeof ReactTypes,
  createRoot: (element: HTMLElement) => ReactRoot,
): Promise<void> {
  const ref = el.dataset?.clientRef ?? "";
  if (!ref || el.dataset?.hydrated === "true") return;
  const clientModuleStrategy = resolveClientModuleStrategy(hydrationData);
  const releaseAssetModules = hydrationData?.releaseAssetModules;

  const Cmp = ref === CLIENT_BOUNDARY_FRAGMENT_REF
    ? React.Fragment
    : await resolveBoundaryComponent(ref, manifest, clientModuleStrategy, releaseAssetModules);
  if (!Cmp) return;

  try {
    const props = el.dataset.rscError === "true"
      ? {
        error: new Error("The server could not render this page."),
        reset: () => doc.location.reload(),
      }
      : readClientBoundaryProps(el);
    const childNodes = readClientBoundaryChildren(el);
    if (el.dataset.rscChildren && childNodes.length === 0) {
      throw new Error("Invalid client boundary children payload");
    }
    const children = await materializeClientBoundaryChildren(
      childNodes,
      {
        Fragment: React.Fragment,
        createElement(type, elementProps, ...elementChildren) {
          return React.createElement(
            type as ReactTypes.ElementType,
            elementProps,
            ...elementChildren as ReactTypes.ReactNode[],
          );
        },
      },
      (componentId) =>
        resolveBoundaryChild(componentId, manifest, clientModuleStrategy, releaseAssetModules),
    );
    const tree = await wrapWithRouterProvider(
      React.createElement(
        Cmp as ReactTypes.FC<Record<string, unknown>>,
        props,
        ...children as ReactTypes.ReactNode[],
      ),
      hydrationData,
      doc,
    );
    const serverNodes = [...el.childNodes];
    prepareFrameworkTitlesForReact(doc);
    const root: ReactRoot = createRoot(el);
    // A server-rendered component can depend on context that does not exist
    // in its independent browser root. Restore the original server HTML if
    // React's asynchronous render fails instead of leaving an empty region.
    const ErrorBoundaryBase: typeof ReactTypes.Component = React.Component;
    class BoundaryGuard
      extends ErrorBoundaryBase<{ children: ReactTypes.ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override componentDidCatch(error: unknown) {
        rscLogger.warn(`hydrate: keeping server HTML for ${ref}`, error);
        queueMicrotask(() => {
          root.unmount();
          el.replaceChildren(...serverNodes);
          delete el.dataset.hydrated;
        });
      }
      override render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    root.render(React.createElement(BoundaryGuard, null, tree));
    el.dataset.hydrated = "true";
  } catch (e) {
    rscLogger.warn("hydrate: render failed", e);
  }
}

export async function hydrateAllClientBoundaries(doc: Document = document): Promise<void> {
  const hydrationData = readHydrationData(doc);
  // Server-page markers carry direct project module references, including
  // nested components. Use the document's snapshot and release assets so
  // unrelated collisions in the legacy component manifest cannot block them.
  const manifest: HydrationManifest | null = hydrationData?.clientBoundaries
    ? {
      version: 1,
      modules: [],
      dependencyPinningCacheKey: hydrationData.dependencyPinningCacheKey,
    }
    : await fetchManifest(doc);
  if (!manifest) {
    rscLogger.debug("hydrate: no manifest");
    return;
  }

  const nodes = selectTopLevelClientBoundaries(doc);
  try {
    const lastHash = globalThis.__VF_MANIFEST_HASH;
    const needsHydrate = nodes.some((el) => el.dataset?.hydrated !== "true");
    if (!needsHydrate && lastHash && manifest.hash && lastHash === manifest.hash) return;
  } catch (e) {
    rscLogger.debug("hydrate: hmr hash read failed", e);
  }

  if (nodes.length === 0) {
    try {
      globalThis.__VF_MANIFEST_HASH = manifest.hash ?? "";
    } catch (e) {
      rscLogger.debug("hydrate: set hash failed", e);
    }
    return;
  }

  try {
    if (globalThis.__VF_TEST_MODE__) {
      globalThis.__VF_HYDRATE_CALLED = true;
      globalThis.__VF_MANIFEST_HASH = manifest.hash ?? "";
      return;
    }
  } catch (e) {
    rscLogger.debug("hydrate: test mode flags failed", e);
  }

  const reactSpecifiers = getHydrationReactImportSpecifiers(
    doc,
    hydrationData?.reactVersion,
  );
  const [{ default: React }, { createRoot }] = await Promise.all([
    import(reactSpecifiers.react),
    import(reactSpecifiers.reactDomClient),
  ]);

  for (const el of nodes) {
    await hydrateBoundary(el, manifest, hydrationData, doc, React, createRoot);
  }

  try {
    globalThis.__VF_MANIFEST_HASH = manifest.hash ?? "";
  } catch (e) {
    rscLogger.debug("hydrate: set hash failed (post)", e);
  }
}

export async function bootHydration(): Promise<void> {
  try {
    await hydrateAllClientBoundaries(document);
  } catch (e) {
    rscLogger.warn("hydrate: boot failed", e);
  }
}
