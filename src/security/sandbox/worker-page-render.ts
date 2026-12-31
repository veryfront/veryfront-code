/**
 * Compose a page rendered from host-prepared modules inside its project worker.
 *
 * Runs in the worker realm only. The page and its layouts were built on the
 * host with React linked to the renderer's own instance (published here under
 * `WORKER_RENDER_REACT_KEY`) and the framework's React runtime bundled in.
 * That runtime keys its router, page and server-render contexts by
 * `Symbol.for`, so the providers below and every bundled consumer share one
 * context identity. The providers render no markup; their values are the ones
 * the host's providers would compute during SSR, so hydration sees the same
 * tree.
 *
 * @module security/sandbox/worker-page-render
 */

import type { IsolatedHeadRegistration, IsolatedPageRenderContext } from "./worker-types.ts";
import {
  MAX_ISOLATED_HEAD_PAYLOAD_CHARS,
  MAX_ISOLATED_HEAD_REGISTRATIONS,
} from "./worker-types.ts";

/** Must equal `WORKER_RENDER_REACT_KEY` in `worker-render-plugin.ts`. */
export const WORKER_RENDER_REACT_KEY = "veryfront.isolated-ssr.react.v1";
const ROUTER_CONTEXT_KEY = "veryfront.react.router-context";
const PAGE_CONTEXT_KEY = "veryfront.react.page-context";
const SERVER_RENDER_CONTEXT_REGISTRY_KEY = "veryfront.react.server-render-context-registry.v2";

/** Must equal the key in `react/runtime/core.ts`, whose own reads of the query are not noted. */
const WATCHED_QUERY_KEY = "veryfront.router.watchedQuery";

const CONTEXT_KEYS = [ROUTER_CONTEXT_KEY, PAGE_CONTEXT_KEY, SERVER_RENDER_CONTEXT_REGISTRY_KEY];

/** How often a page is rendered again for contexts that loaded while it rendered. */
export const MAX_CONTEXT_REPEATS = CONTEXT_KEYS.length;

const symbolFor = Symbol.for;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const freeze = Object.freeze;
const getRandomValues = crypto.getRandomValues.bind(crypto);
const NativeError = Error;
const NativeMap = Map;
const NativeUint8Array = Uint8Array;

interface ReactLike {
  createElement(
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown;
}

/**
 * Publish the renderer's React for prepared modules, once per worker. A
 * different value already published means the realm was tampered with, and
 * linking a module to it would split React; refuse instead.
 */
export function publishWorkerRenderReact(react: unknown): void {
  const key = symbolFor(WORKER_RENDER_REACT_KEY);
  const existing = getOwnPropertyDescriptor(globalThis, key);
  if (existing) {
    if (existing.value !== react || existing.writable || existing.configurable) {
      throw new NativeError("Isolated page rendering found a foreign React in the worker");
    }
    return;
  }
  defineProperty(globalThis, key, {
    value: react,
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

function sharedContext(key: string): { Provider?: unknown } | undefined {
  return (globalThis as Record<symbol, unknown>)[symbolFor(key)] as
    | { Provider?: unknown }
    | undefined;
}

function hasContext(key: string): boolean {
  return sharedContext(key) !== undefined;
}

function contextProvider(key: string): unknown {
  return sharedContext(key)?.Provider;
}

function createCommitToken(taken: Map<string, string>): string {
  for (let attempt = 0; attempt < 4; attempt++) {
    const bytes = getRandomValues(new NativeUint8Array(24));
    let token = "";
    for (let index = 0; index < bytes.length; index++) {
      token += bytes[index]!.toString(16).padStart(2, "0");
    }
    let used = false;
    for (const existing of taken.values()) {
      if (existing === token) used = true;
    }
    if (!used) return token;
  }
  throw new NativeError("Unable to allocate a unique head commit token");
}

/** Call `onTaken` when a component takes `query` from the context value, as the host's providers do. */
function watchQuery<T extends { query?: unknown }>(value: T, onTaken: () => void): T {
  const { query } = value;
  const watched = { query, onTaken };
  defineProperty(value, "query", {
    get: () => {
      onTaken();
      return watched.query;
    },
    set: (next: unknown) => {
      // The router is frozen, so this throws there and its query stays.
      defineProperty(value, "query", {
        value: next,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      watched.query = next;
    },
    enumerable: true,
    configurable: true,
  });
  defineProperty(value, symbolFor(WATCHED_QUERY_KEY), { value: watched });
  // An inspected value prints the query, not the accessor.
  defineProperty(value, symbolFor("nodejs.util.inspect.custom"), { value: () => ({ ...value }) });
  return value;
}

export interface ComposedIsolatedPage {
  readonly element: unknown;
  /** Whether a component took the query from a framework context so far. */
  readonly tookQuery: () => boolean;
  /**
   * Whether a framework context was created after the element was composed, by a
   * module that loaded while it rendered. Its consumers got no value, so the
   * page has to be composed and rendered again.
   */
  readonly missesContext: () => boolean;
  /** The `<Head>` payloads registered while the element rendered. */
  readonly headRegistrations: () => IsolatedHeadRegistration[];
}

/**
 * Wrap the page in its layouts (innermost first) and the framework providers.
 */
export function composeIsolatedPage(
  react: ReactLike,
  page: unknown,
  pageProps: Record<string, unknown>,
  layouts: readonly unknown[],
  layoutProps: readonly Record<string, unknown>[],
  render: IsolatedPageRenderContext,
): ComposedIsolatedPage {
  const missing = CONTEXT_KEYS.filter((key) => !hasContext(key));
  let element = react.createElement(page, pageProps);
  for (let index = 0; index < layouts.length; index++) {
    element = react.createElement(layouts[index], layoutProps[index] ?? {}, element);
  }

  let queryTaken = false;
  const onQueryTaken = () => {
    queryTaken = true;
  };
  const pageContextProvider = contextProvider(PAGE_CONTEXT_KEY);
  if (pageContextProvider) {
    const pageContext = watchQuery({ ...render.pageContext }, onQueryTaken);
    element = react.createElement(pageContextProvider, { value: pageContext }, element);
  }
  const routerProvider = contextProvider(ROUTER_CONTEXT_KEY);
  if (routerProvider) {
    const inert = async () => {};
    const router = freeze(watchQuery({
      ...render.router,
      isMounted: false,
      navigate: inert,
      push: inert,
      replace: inert,
      reload: inert,
    }, onQueryTaken));
    element = react.createElement(routerProvider, { value: router }, element);
  }

  const registrations = new NativeMap<string, string>();
  let payloadChars = 0;
  const registry = (globalThis as Record<symbol, unknown>)[
    symbolFor(SERVER_RENDER_CONTEXT_REGISTRY_KEY)
  ] as { get(react: unknown): { Provider?: unknown } } | undefined;
  if (registry) {
    const serverRenderContext = freeze({
      ...(render.nonce ? { nonce: render.nonce } : {}),
      clientBoundaryScope: render.clientBoundaries ? "worker" : undefined,
      registerHeadPayload(payload: string): string {
        if (typeof payload !== "string") throw new TypeError("Head payload must be a string");
        const existing = registrations.get(payload);
        if (existing) return existing;
        if (
          registrations.size >= MAX_ISOLATED_HEAD_REGISTRATIONS ||
          payload.length > MAX_ISOLATED_HEAD_PAYLOAD_CHARS - payloadChars
        ) {
          throw new TypeError("Page head exceeds the isolated rendering limit");
        }
        const token = createCommitToken(registrations);
        registrations.set(payload, token);
        payloadChars += payload.length;
        return token;
      },
    });
    const provider = registry.get(react).Provider;
    if (!provider) throw new NativeError("Server render context is missing its Provider");
    element = react.createElement(provider, { value: serverRenderContext }, element);
  }

  return {
    element,
    tookQuery: () => queryTaken,
    missesContext: () => missing.some(hasContext),
    headRegistrations: () => {
      const entries: IsolatedHeadRegistration[] = [];
      for (const [payload, token] of registrations) entries.push({ token, payload });
      return entries;
    },
  };
}
