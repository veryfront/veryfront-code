import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type {
  ClientRouter,
  HydrationRuntimeEnv,
  ModuleNamespace,
  PageDataPayload,
  ReactLike,
  RuntimeDocument,
  RuntimeElement,
  RuntimeEvent,
  RuntimeFetchInit,
  RuntimeResponse,
  RuntimeWindow,
} from "./env.ts";
import type { ComponentLoader } from "./component-loader.ts";
import type { NavigationStore } from "./navigation-store.ts";
import { createLogging } from "./shared.ts";
import { createRouteTimingRecorder } from "./route-timing.ts";
import { createSnapshotModuleImporter } from "./snapshot-modules.ts";
import {
  readDocumentDependencyPinningCacheKey,
  readInitialHydrationData,
} from "./hydration-data.ts";
import { createRouterRuntime, type RouterRuntime } from "./router.ts";

// Inject browser and provider stubs into the same router module the client loads.

interface FetchCall {
  url: string;
  options: RuntimeFetchInit;
}

interface HistoryCall {
  method: "push" | "replace";
  href: string;
}

interface FakeNavigationStore extends NavigationStore {
  navigator: ((href: string, options?: { history?: string }) => Promise<void> | void) | null;
  assignFallbackCount: number;
}

interface RouterHarness {
  runtime: RouterRuntime;
  router: ClientRouter;
  window: RuntimeWindow;
  listeners: Record<string, Array<(event: RuntimeEvent) => Promise<void> | void>>;
  fetchCalls: FetchCall[];
  historyCalls: HistoryCall[];
  store: FakeNavigationStore;
  document: RuntimeDocument;
  headElements: RuntimeElement[];
  setNextPageData(data: PageDataPayload): void;
  /** URLs handed to location.replace (replacing document navigations). */
  replacedHrefs(): string[];
  /** router.params at the moment RouterProvider was built — what the new page renders with. */
  renderedRouterParams(): Record<string, string> | null;
  /** The `params` prop handed to the page component; must be normalized. */
  renderedPageParams(): Record<string, string> | null;
  reloads(): number;
}

interface HarnessOptions {
  beforeRouter?: (window: RuntimeWindow) => void;
  pathname?: string;
  search?: string;
  hydrationData?: PageDataPayload;
  hydrationParams?: Record<string, string | string[]>;
  hydrationDependencyPinningCacheKey?: string;
  fetchImpl?: (url: string, options: RuntimeFetchInit) => Promise<RuntimeResponse>;
  importModuleImpl?: (moduleUrl: string) => Promise<ModuleNamespace>;
  loadComponent?: (path: string) => Promise<unknown>;
  debug?: boolean;
  /**
   * The project has root middleware, and a prefetch has already shown that. Page addresses
   * then appear in `fetchCalls` and `fetchImpl` as the address of their data.
   */
  hasMiddleware?: boolean;
  /** Runs the pause before a request is repeated, which the harness leaves out otherwise. */
  repeatsRequests?: boolean;
  /** Collects what the router leaves for "right after this" instead of running it. */
  laterTasks?: Array<() => void>;
  /** Collects the time limits of requests, which never pass otherwise. */
  timeouts?: Array<{ delay: number; stop: () => void }>;
  routerRuntimeExportsNavigationStore?: boolean;
}

type TestRuntimeElement = RuntimeElement & {
  readonly tagName: string;
  readonly attributes: Array<{ name: string; value: string }>;
  parentElement: TestRuntimeElement | null;
  children: TestRuntimeElement[];
  querySelector(selector: string): TestRuntimeElement | null;
  querySelectorAll(selector: string): TestRuntimeElement[];
  setRemoveHandler(handler: () => void): void;
};

function matchesSelector(element: TestRuntimeElement, selector: string): boolean {
  return selector.split(",").some((rawPart) => {
    const part = rawPart.trim();
    const tag = part.match(/^[a-z]+/i)?.[0]?.toUpperCase();
    if (tag && element.tagName !== tag) return false;
    const id = part.match(/#([A-Za-z0-9_-]+)/)?.[1];
    if (id && element.id !== id) return false;
    for (const match of part.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)) {
      const name = match[1] ?? "";
      const expected = match[2];
      if (expected === undefined) {
        if (!element.hasAttribute(name)) return false;
      } else if (element.getAttribute(name) !== expected) {
        return false;
      }
    }
    return Boolean(tag || id || part.includes("["));
  });
}

function makeElement(tagName = "div"): TestRuntimeElement {
  const attributes = new Map<string, string>();
  let removeHandler = () => {};
  const element: TestRuntimeElement = {
    style: {},
    id: "",
    textContent: "",
    innerHTML: "",
    target: "",
    tagName: tagName.toUpperCase(),
    parentElement: null,
    children: [] as TestRuntimeElement[],
    get attributes() {
      return [...attributes].map(([name, value]) => ({ name, value }));
    },
    setAttribute(name: string, value: string) {
      attributes.set(name.toLowerCase(), value);
      if (name.toLowerCase() === "id") element.id = value;
    },
    getAttribute(name: string) {
      if (name.toLowerCase() === "id" && element.id) return element.id;
      return attributes.get(name.toLowerCase()) ?? null;
    },
    hasAttribute(name: string) {
      return attributes.has(name.toLowerCase());
    },
    removeAttribute(name: string) {
      attributes.delete(name.toLowerCase());
    },
    prepend() {},
    remove() {
      removeHandler();
    },
    appendChild(node: unknown) {
      if (!(node && typeof node === "object" && "tagName" in node)) return;
      element.children.push(node as TestRuntimeElement);
    },
    contains: () => false,
    closest: () => null,
    scrollIntoView() {},
    querySelector(selector: string) {
      return element.children.find((child) => matchesSelector(child, selector)) ?? null;
    },
    querySelectorAll(selector: string) {
      return element.children.filter((child) => matchesSelector(child, selector));
    },
    setRemoveHandler(handler: () => void) {
      removeHandler = handler;
    },
  };
  return element;
}

function createRouterHarness(options: HarnessOptions = {}): RouterHarness {
  const hydrationJson = JSON.stringify({
    ...options.hydrationData,
    params: options.hydrationParams ?? {},
    ...(options.hydrationDependencyPinningCacheKey
      ? { dependencyPinningCacheKey: options.hydrationDependencyPinningCacheKey }
      : {}),
  });

  const listeners: RouterHarness["listeners"] = {};
  const addEventListener = (
    type: string,
    listener: (event: RuntimeEvent) => Promise<void> | void,
  ) => {
    (listeners[type] ??= []).push(listener);
  };

  const rootElement = { __reactRoot: { render() {} } } as unknown as RuntimeElement;
  const hydrationElement = makeElement("script");
  hydrationElement.id = "veryfront-hydration-data";
  hydrationElement.textContent = hydrationJson;
  hydrationElement.setAttribute("type", "application/json");
  const bodyElement = makeElement("body");
  bodyElement.firstElementChild = hydrationElement;
  const headElement = makeElement("head");
  const headElements = headElement.children;
  headElement.appendChild = (node: unknown) => {
    const child = node as TestRuntimeElement;
    child.parentElement = headElement;
    child.setRemoveHandler(() => {
      const index = headElements.indexOf(child);
      if (index !== -1) headElements.splice(index, 1);
      child.parentElement = null;
    });
    headElements.push(child);
  };
  let fallbackTitle = "";
  const document = {
    readyState: "complete",
    get title() {
      return headElement.querySelector("title")?.textContent ?? fallbackTitle;
    },
    set title(value: string) {
      fallbackTitle = value;
    },
    body: bodyElement,
    head: headElement,
    createElement: (tagName: string) => makeElement(tagName),
    querySelector: (selector: string) => headElement.querySelector(selector),
    querySelectorAll: (selector: string) =>
      selector === '[id="veryfront-hydration-data"]'
        ? [hydrationElement]
        : headElement.querySelectorAll(selector),
    getElementById: (id: string) => {
      if (id === "veryfront-hydration-data") {
        return hydrationElement;
      }
      if (id === "root") return rootElement;
      return headElements.find((element) => element.id === id) ?? null;
    },
    addEventListener,
  } as unknown as RuntimeDocument;

  let assignedHref: string | undefined;
  let reloadCount = 0;
  const replacedHrefs: string[] = [];
  const historyCalls: HistoryCall[] = [];

  const window = {
    location: {
      origin: "https://veryfront.test",
      pathname: options.pathname ?? "/",
      search: options.search ?? "",
      get href(): string {
        return assignedHref ?? "https://veryfront.test" + this.pathname + this.search;
      },
      set href(value: string) {
        assignedHref = value;
      },
      reload() {
        reloadCount++;
      },
      replace(url: string) {
        replacedHrefs.push(url);
      },
    },
    history: {
      state: null as unknown,
      pushState(state: unknown, _unused: string, href: string) {
        this.state = state;
        historyCalls.push({ method: "push", href });
      },
      replaceState(_state: unknown, _unused: string, href: string) {
        historyCalls.push({ method: "replace", href });
      },
      back() {},
      forward() {},
    },
    addEventListener,
    dispatchEvent: () => true,
    scrollTo() {},
    scrollY: 0,
    __VERYFRONT_DEBUG__: options.debug,
  } as unknown as RuntimeWindow;

  let nextPageData: PageDataPayload = {
    pagePath: "page",
    params: {},
    ...(options.hydrationDependencyPinningCacheKey
      ? { dependencyPinningCacheKey: options.hydrationDependencyPinningCacheKey }
      : {}),
  };

  const fetchCalls: FetchCall[] = [];
  const fetchStub = (address: string, options_?: RuntimeFetchInit): Promise<RuntimeResponse> => {
    const init = options_ ?? {};
    let url = address;
    if (options.hasMiddleware) {
      if (address.startsWith("/_veryfront/page-data/")) {
        return Promise.resolve({
          ok: false,
          status: 403,
          headers: { get: () => "page-address" },
          json: () => Promise.resolve({}),
        });
      }
      const { origin, pathname, search } = new URL(address, "https://veryfront.test");
      if (origin === "https://veryfront.test" && search.endsWith("__vf_page_data=1")) {
        const query = search.replace(/[?&]__vf_page_data=1$/, "");
        url = `/_veryfront/page-data${pathname}.json${query}`;
      }
    }
    fetchCalls.push({ url, options: init });
    if (options.fetchImpl) return options.fetchImpl(url, init);

    return Promise.resolve({
      ok: true,
      status: 200,
      url: "/_veryfront/page-data/page.json",
      headers: { get: () => null },
      json: () => Promise.resolve(nextPageData),
    } as RuntimeResponse);
  };

  const RouterProvider = () => ({});
  const PageContextProvider = () => ({});

  let renderedRouterParams: Record<string, string> | null = null;
  let renderedPageParams: Record<string, string> | null = null;
  const React = {
    createElement: (type: unknown, props?: Record<string, unknown> | null) => {
      if (type === RouterProvider && props?.router) {
        renderedRouterParams = { ...(props.router as ClientRouter).params };
      } else if (props && "params" in props && renderedPageParams === null) {
        renderedPageParams = { ...(props.params as Record<string, string>) };
      }
      return {};
    },
    isValidElement: () => false,
    Children: { toArray: () => [] },
    Component: class {} as unknown as ReactLike["Component"],
  } as unknown as ReactLike;

  const store: FakeNavigationStore = {
    navigator: null,
    assignFallbackCount: 0,
    subscribe: () => () => {},
    getHref: () => "/",
    notify: () => {},
    navigate(href, navigateOptions) {
      if (store.navigator) return store.navigator(href, navigateOptions);
      store.assignFallbackCount++;
      return Promise.resolve();
    },
    setNavigator(next) {
      store.navigator = next;
    },
  };

  const env: HydrationRuntimeEnv = {
    window,
    document,
    fetch: fetchStub,
    React,
    RouterProvider,
    PageContextProvider,
    createRoot: () => ({ render() {} }),
    importModule: options.importModuleImpl ?? (() => Promise.resolve({} as ModuleNamespace)),
    useRouterFromModule: () => ({}),
    // Run only immediate callbacks so navigation leaves no live timers.
    setTimeout: (callback: () => void, delay?: number) => {
      const isPause = options.repeatsRequests === true &&
        (delay === 500 || delay === 1000);
      if ((delay === 10_000 || delay === 60_000) && options.timeouts) {
        return options.timeouts.push({ delay, stop: callback });
      }
      if (delay === 0 && options.laterTasks) return options.laterTasks.push(callback);
      if (delay === 0 || isPause) queueMicrotask(callback);
      return 0;
    },
    clearTimeout: () => {},
  };

  const logging = createLogging(window);
  const initialHydrationData = readInitialHydrationData(document);

  const componentLoader = {
    loadComponent: options.loadComponent ?? (() => Promise.resolve(() => null)),
    pathToModuleUrl: (path: string) => "/_vf_modules/" + path,
    isListed: (path: string, data?: { releaseAssetModules?: Record<string, string> }) =>
      path in (data?.releaseAssetModules ?? {}),
    clearComponentCache: () => {},
    setStudioEmbed: () => {},
    setReleaseId: () => {},
    setReleaseAssetModules: () => {},
    setHMRRefreshTimestamp: () => {},
  } as unknown as ComponentLoader;

  options.beforeRouter?.(window);
  const runtime = createRouterRuntime({
    env,
    logging,
    routeTiming: createRouteTimingRecorder(window, logging),
    componentLoader,
    snapshotModules: createSnapshotModuleImporter({
      importModule: env.importModule,
      fetchModule: env.fetch,
      reloadDocument: () => {
        reloadCount++;
      },
      recoveryState: {},
    }),
    initialHydrationData,
    documentDependencyPinningCacheKey: readDocumentDependencyPinningCacheKey(initialHydrationData),
    getNavigationStore: () => store,
    navigationStoreUsesRegistryFallback: options.routerRuntimeExportsNavigationStore === false,
  });

  return {
    runtime,
    router: runtime.router,
    window,
    listeners,
    fetchCalls,
    historyCalls,
    store,
    document,
    headElements,
    setNextPageData: (data) => {
      nextPageData = data;
    },
    replacedHrefs: () => [...replacedHrefs],
    renderedRouterParams: () => renderedRouterParams,
    renderedPageParams: () => renderedPageParams,
    reloads: () => reloadCount,
  };
}

function pageDataResponse(path = "page"): RuntimeResponse {
  return {
    ok: true,
    status: 200,
    url: "/_veryfront/page-data/" + path + ".json",
    headers: { get: () => null },
    json: () => Promise.resolve({ pagePath: path, params: {} }),
  } as RuntimeResponse;
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => {});
}

async function flushUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 10; i++) {
    if (check()) return;
    await flushMicrotasks();
  }
}

/** A prefetch that the server refuses, because the project has root middleware. */
async function learnAboutMiddleware(harness: RouterHarness): Promise<void> {
  harness.router.prefetch("/any");
  for (let step = 0; step < 40; step++) await Promise.resolve();
}

describe("hydration-script-builder/runtime/router", () => {
  it("seeds router params from hydration data, joining catch-all segments", () => {
    const { router } = createRouterHarness({
      pathname: "/docs/guides/intro",
      hydrationParams: { slug: ["guides", "intro"], lang: "en" },
    });

    assertEquals(router.params, { slug: "guides/intro", lang: "en" });
  });

  it("publishes the router and the hydration signals on window", () => {
    const harness = createRouterHarness();

    assertEquals(harness.window.__veryfrontRouter, harness.router);
    assertEquals(typeof harness.window.__veryfrontHydrationComplete, "function");
    assertEquals(typeof harness.window.__veryfrontHydrationFailed, "function");
    assertEquals(typeof harness.window.useRouter, "function");
  });

  it("preserves route queries and binds page-data requests to the document snapshot", async () => {
    const harness = createRouterHarness({
      hydrationDependencyPinningCacheKey: "on:snapshot-a",
    });
    harness.window.__veryfrontHydrationComplete?.();

    await harness.runtime.navigateSPA("/search?pins=customer-value&q=one");

    assertEquals(
      harness.fetchCalls[0]?.url,
      "/_veryfront/page-data/search.json?pins=customer-value&q=one",
    );
    assertEquals(harness.fetchCalls[0]?.options.headers, {
      "X-Veryfront-Navigation": "spa",
      "X-Veryfront-Dependency-Pins": "on:snapshot-a",
    });
  });

  it("falls back to a document navigation when page data returns another snapshot", async () => {
    const harness = createRouterHarness({
      hydrationDependencyPinningCacheKey: "on:snapshot-a",
    });
    harness.window.__veryfrontHydrationComplete?.();
    harness.setNextPageData({
      pagePath: "page",
      params: {},
      dependencyPinningCacheKey: "on:snapshot-b",
    });

    await harness.runtime.navigateSPA("/target");

    assertEquals(harness.window.location.href, "https://veryfront.test/target");
    assertEquals(harness.renderedRouterParams(), null);
  });

  it("falls back to a document navigation when the pinned snapshot is unavailable", async () => {
    const harness = createRouterHarness({
      hydrationDependencyPinningCacheKey: "on:snapshot-a",
      fetchImpl: () =>
        Promise.resolve({
          ok: false,
          status: 409,
          url: "/_veryfront/page-data/target.json?pins=on%3Asnapshot-a",
          headers: { get: () => null },
          json: () => Promise.resolve({}),
        } as RuntimeResponse),
    });
    harness.window.__veryfrontHydrationComplete?.();

    await harness.runtime.navigateSPA("/target");

    assertEquals(harness.window.location.href, "https://veryfront.test/target");
    assertEquals(harness.renderedRouterParams(), null);
  });

  it("replaces stale params with new page data on SPA navigation", async () => {
    const harness = createRouterHarness({
      pathname: "/posts/42",
      hydrationParams: { id: "42" },
    });
    harness.window.__veryfrontHydrationComplete?.();

    harness.setNextPageData({ pagePath: "page", params: { id: "99" } });
    harness.window.location.pathname = "/posts/99";
    await harness.runtime.navigateSPA("/posts/99");

    assertEquals(harness.router.params, { id: "99" });
    assertEquals(harness.router.pathname, "/posts/99");
    // The new page must render with the fresh params — not the previous
    // route's — which only holds if params are updated before render.
    assertEquals(harness.renderedRouterParams(), { id: "99" });
  });

  it("normalizes catch-all params for both router and page props on SPA nav", async () => {
    const harness = createRouterHarness({ pathname: "/", hydrationParams: {} });
    harness.window.__veryfrontHydrationComplete?.();

    // Page data carries a raw catch-all array, as route matching produces it.
    harness.setNextPageData({ pagePath: "page", params: { slug: ["guides", "intro"] } });
    await harness.runtime.navigateSPA("/docs/guides/intro");

    // Both the router snapshot and the page component's `params` prop must be
    // joined strings so client and server render identically (#2742).
    assertEquals(harness.router.params, { slug: "guides/intro" });
    assertEquals(harness.renderedRouterParams(), { slug: "guides/intro" });
    assertEquals(harness.renderedPageParams(), { slug: "guides/intro" });
  });

  it("clears params when navigating to a static route", async () => {
    const harness = createRouterHarness({
      pathname: "/posts/42",
      hydrationParams: { id: "42" },
    });
    harness.window.__veryfrontHydrationComplete?.();

    harness.setNextPageData({ pagePath: "page", params: {} });
    await harness.runtime.navigateSPA("/about");

    assertEquals(harness.router.params, {});
    assertEquals(harness.renderedRouterParams(), {});
  });

  it("hands app-router metadata through route ownership across navigations", async () => {
    const harness = createRouterHarness();
    const shellTitle = harness.document.createElement("title");
    shellTitle.textContent = "Page A";
    shellTitle.setAttribute("data-vf-shell-head", "true");
    const shellDescription = harness.document.createElement("meta");
    shellDescription.setAttribute("name", "description");
    shellDescription.setAttribute("content", "Page A description");
    shellDescription.setAttribute("data-vf-shell-head", "true");
    const thirdParty = harness.document.createElement("meta");
    thirdParty.id = "third-party-description";
    thirdParty.setAttribute("name", "description");
    thirdParty.setAttribute("content", "Third party");
    harness.document.head.appendChild(shellTitle);
    harness.document.head.appendChild(shellDescription);
    harness.document.head.appendChild(thirdParty);
    harness.window.__veryfrontHydrationComplete?.();

    await harness.runtime.renderPageFromData({
      pagePath: "page-b",
      params: {},
      frontmatter: {
        title: "Page B",
        description: "Page B description",
      },
    }, "/page-b");

    assertEquals(shellTitle.getAttribute("data-vf-shell-head"), "true");
    assertEquals(harness.headElements.includes(shellTitle), false);
    assertEquals(harness.headElements.includes(shellDescription), false);
    assertEquals(
      harness.document.querySelector('title[data-vf-route-head="true"]')?.textContent,
      "Page B",
    );
    assertEquals(
      harness.document.querySelector(
        'meta[data-vf-route-head="true"][name="description"]',
      )?.getAttribute("content"),
      "Page B description",
    );
    assertStrictEquals(harness.document.getElementById("third-party-description"), thirdParty);
    assertEquals(thirdParty.getAttribute("content"), "Third party");

    await harness.runtime.renderPageFromData({
      pagePath: "page-c",
      params: {},
      frontmatter: {},
    }, "/page-c");

    assertEquals(
      harness.document.querySelector('title[data-vf-route-head="true"]')?.textContent,
      "Page B",
    );
    assertEquals(
      [...harness.document.querySelectorAll('meta[data-vf-route-head="true"]')].length,
      0,
    );
    assertStrictEquals(harness.document.getElementById("third-party-description"), thirdParty);
    assertEquals(thirdParty.getAttribute("content"), "Third party");
  });

  it("owns the SPA stylesheet lifecycle across navigations", async () => {
    const harness = createRouterHarness();
    // getDocumentNonce reads the nonce off whatever the shell already emitted.
    const shellScript = harness.document.createElement("script");
    shellScript.setAttribute("nonce", "n-1");
    harness.document.head.appendChild(shellScript);
    harness.window.__veryfrontHydrationComplete?.();

    await harness.runtime.renderPageFromData(
      { pagePath: "page-a", params: {}, css: ".a{}" },
      "/page-a",
    );

    const styleEl = harness.document.getElementById("veryfront-spa-css");
    if (!styleEl) throw new Error("the SPA stylesheet was never injected");
    assertEquals(
      styleEl.getAttribute("nonce"),
      "n-1",
      "the SPA stylesheet must carry the document nonce or CSP blocks it",
    );
    assertEquals(styleEl.textContent, ".a{}", "the injected stylesheet must carry the route CSS");

    await harness.runtime.renderPageFromData(
      { pagePath: "page-b", params: {}, css: ".b{}" },
      "/page-b",
    );

    assertEquals(
      harness.headElements.filter((element) => element.id === "veryfront-spa-css").length,
      1,
      "the SPA stylesheet must be updated in place, not duplicated",
    );
    assertEquals(
      harness.document.getElementById("veryfront-spa-css")?.textContent,
      ".b{}",
      "the next route's CSS must replace the previous route's CSS",
    );

    await harness.runtime.renderPageFromData(
      { pagePath: "page-c", params: {}, cssAction: "clear" },
      "/page-c",
    );

    assertEquals(
      harness.document.getElementById("veryfront-spa-css"),
      null,
      "a release-stylesheet route must drop the previous route's inline CSS",
    );
  });

  it("refreshes params from history state on popstate navigation", async () => {
    const harness = createRouterHarness({
      pathname: "/posts/42",
      hydrationParams: { id: "42" },
    });
    harness.window.__veryfrontHydrationComplete?.();

    harness.window.location.pathname = "/posts/7";
    const popstate = harness.listeners.popstate?.[0];
    if (!popstate) throw new Error("popstate handler was not registered");
    await popstate(
      { state: { pageData: { pagePath: "page", params: { id: "7" } } } } as unknown as RuntimeEvent,
    );

    assertEquals(harness.router.params, { id: "7" });
    assertEquals(harness.renderedRouterParams(), { id: "7" });
  });

  for (const hasMiddleware of [true, false]) {
    it(`opens the page of the last click while another one is on its way, middleware: ${hasMiddleware}`, async () => {
      const answer = (json: () => Promise<unknown>) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json,
      });
      const never = new Promise<never>(() => {});
      // The first page stops before its answer, within it, or fails to load its code.
      for (const kind of ["no answer", "endless answer", "failed code", "endless code"]) {
        const urls: string[] = [];
        let failImport = () => {};
        const harness = createRouterHarness({
          hasMiddleware,
          fetchImpl: (url) => {
            urls.push(url);
            if (!url.includes("/one")) {
              return Promise.resolve(
                answer(() => Promise.resolve({ pagePath: "page", params: {} })),
              );
            }
            if (kind === "no answer") return never;
            return Promise.resolve(
              answer(() =>
                kind === "endless answer"
                  ? never
                  : Promise.resolve({ pagePath: "broken", params: {}, isolatedClientPage: true })
              ),
            );
          },
          importModuleImpl: () =>
            new Promise((_, reject) => {
              failImport = () => reject(new Error("broken"));
            }),
        });
        harness.window.__veryfrontHydrationComplete?.();
        if (hasMiddleware) await learnAboutMiddleware(harness);
        void harness.runtime.navigateSPA("/one");
        for (let step = 0; step < 60; step++) await Promise.resolve();
        void harness.runtime.navigateSPA("/one");
        void harness.runtime.navigateSPA("/two");
        void harness.runtime.navigateSPA("/three");
        if (kind === "failed code") failImport();
        for (let step = 0; step < 60; step++) await Promise.resolve();

        const pages = ["/_veryfront/page-data/one.json", "/_veryfront/page-data/three.json"];
        assertEquals(urls, pages, kind);
        assertEquals(harness.historyCalls.at(-1), { method: "push", href: "/three" }, kind);
        assertEquals(harness.window.location.href, "https://veryfront.test/", kind);
      }
    });
  }

  for (const hasMiddleware of [true, false]) {
    it(`goes back while a click on the same page is on its way, middleware: ${hasMiddleware}`, async () => {
      let count = 0;
      const harness = createRouterHarness({
        hasMiddleware,
        pathname: "/guide",
        search: "?a=1",
        fetchImpl: () =>
          ++count === 1 ? new Promise(() => {}) : Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: () => Promise.resolve({ pagePath: "page", params: {} }),
          }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      void harness.runtime.navigateSPA("/guide?a=1");
      await harness.listeners.popstate?.[0]?.({ state: null } as unknown as RuntimeEvent);
      for (let step = 0; step < 60; step++) await Promise.resolve();
      assertEquals(count, 2);
      assertEquals(harness.historyCalls, []);
    });
  }

  for (
    const { hasMiddleware, tries } of [
      { hasMiddleware: false, tries: 3 },
      { hasMiddleware: true, tries: 1 },
    ]
  ) {
    it(`sends ${tries} requests for data that fails, middleware: ${hasMiddleware}`, async () => {
      const harness = createRouterHarness({
        hasMiddleware,
        repeatsRequests: true,
        fetchImpl: () =>
          Promise.resolve({
            ok: false,
            status: 500,
            headers: { get: () => null },
            json: () => Promise.resolve({}),
          }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      void harness.runtime.navigateSPA("/guide");
      for (let step = 0; step < 120; step++) await Promise.resolve();
      const requests = Array(tries).fill("/_veryfront/page-data/guide.json");
      assertEquals(harness.fetchCalls.map((call) => call.url), requests);
      const { href } = harness.window.location;
      assertEquals(new URL(href, "https://veryfront.test").pathname, "/guide");
    });
  }

  for (const hasMiddleware of [true, false]) {
    it(`names a page without its query when going back, middleware: ${hasMiddleware}`, async () => {
      const harness = createRouterHarness({ hasMiddleware, pathname: "/list", search: "?q=1" });
      harness.window.__veryfrontHydrationComplete?.();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      await harness.runtime.navigateSPA("/item");
      await harness.listeners.popstate?.[0]?.({ state: null } as unknown as RuntimeEvent);
      assertEquals(harness.fetchCalls.at(-1)?.url, "/_veryfront/page-data/list.json?q=1");
      assertEquals(harness.router.pathname, "/list");
    });
  }

  for (const hasMiddleware of [false, true]) {
    it(`keeps the document across replicas with middleware=${hasMiddleware}`, async () => {
      const harness = createRouterHarness({ hasMiddleware });
      harness.runtime.signalHydrationComplete();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      for (const path of ["/one", "/two"]) {
        harness.setNextPageData({
          pagePath: "page",
          params: {},
          buildVersion: {
            framework: "1",
            serverStart: 0,
            projectRevision: "release-a",
            projectUpdated: path === "/one" ? "older" : "newer",
          },
        });
        await harness.runtime.navigateSPA(path);
        assertEquals(harness.historyCalls.at(-1)?.href, path);
        assertEquals(harness.window.location.href, "https://veryfront.test/");
      }
    });
  }

  it("loads a document for a framework change, project change or local restart", async () => {
    const hosted = { framework: "1", serverStart: 0, projectRevision: "release-a" };
    const local = { framework: "1", serverStart: 1 };
    for (
      const [first, second] of [
        [hosted, { ...hosted, framework: "2" }],
        [hosted, { ...hosted, projectRevision: "release-b" }],
        [local, { ...local, serverStart: 2 }],
      ] as const
    ) {
      const harness = createRouterHarness();
      harness.runtime.signalHydrationComplete();
      harness.setNextPageData({ pagePath: "one", params: {}, buildVersion: first });
      await harness.runtime.navigateSPA("/one");
      harness.setNextPageData({ pagePath: "two", params: {}, buildVersion: second });
      void harness.runtime.navigateSPA("/two");
      await flushUntil(() => harness.window.location.href.endsWith("/two"));
      assertEquals(harness.window.location.href, "https://veryfront.test/two");
      assertEquals(harness.historyCalls.map((call) => call.href), ["/one"]);
    }
  });

  for (const hasMiddleware of [true, false]) {
    it(`ignores a newer build in the answer of a stopped navigation, middleware: ${hasMiddleware}`, async () => {
      const answers: Array<() => void> = [];
      const harness = createRouterHarness({
        hasMiddleware,
        fetchImpl: (url) => {
          const isFirst = url.includes("/one");
          const data = {
            pagePath: "page",
            params: {},
            buildVersion: { framework: "1", serverStart: isFirst ? 2 : 1 },
          };
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: () =>
              isFirst
                ? new Promise((resolve) => answers.push(() => resolve(data)))
                : Promise.resolve(data),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      await harness.runtime.navigateSPA("/start");
      void harness.runtime.navigateSPA("/one");
      for (let step = 0; step < 30; step++) await Promise.resolve();
      void harness.runtime.navigateSPA("/two");
      for (let step = 0; step < 60; step++) await Promise.resolve();
      assertEquals(answers.length, 1);
      for (const answer of answers) answer();
      for (let step = 0; step < 30; step++) await Promise.resolve();

      assertEquals(harness.historyCalls.at(-1), { method: "push", href: "/two" });
      assertEquals(harness.window.location.href, "https://veryfront.test/");
      void harness.runtime.navigateSPA("/one");
      for (let step = 0; step < 60; step++) await Promise.resolve();
      assertEquals(harness.historyCalls.at(-1)?.href, "/two", "the stopped answer is not stored");
    });
  }

  for (const hasMiddleware of [true, false]) {
    it(`shows only the newest page when the code of an earlier one arrives late, middleware: ${hasMiddleware}`, async () => {
      for (const first of ["click", "back"]) {
        const loads: Array<() => void> = [];
        const harness = createRouterHarness({
          hasMiddleware,
          importModuleImpl: () =>
            new Promise((resolve) => loads.push(() => resolve({ default: () => null }))),
        });
        let renders = 0;
        const root = { __reactRoot: { render: () => renders++ } } as unknown as RuntimeElement;
        Object.assign(harness.document, { getElementById: () => root });
        harness.window.__veryfrontHydrationComplete?.();
        if (hasMiddleware) await learnAboutMiddleware(harness);
        const settle = async () => {
          for (let step = 0; step < 60; step++) await Promise.resolve();
        };
        const goTo = harness.listeners.popstate?.[0];
        if (!goTo) throw new Error("popstate handler was not registered");
        const page = (id: string) => ({ pagePath: id, params: { id }, isolatedClientPage: true });
        const click = async (id: string) => {
          harness.setNextPageData(page(id));
          void harness.runtime.navigateSPA("/" + id);
          await settle();
        };
        const goBack = async (id: string) => {
          harness.window.location.pathname = "/" + id;
          void goTo({ state: { pageData: page(id) } } as unknown as RuntimeEvent);
          await settle();
        };
        if (first === "click") {
          await click("early");
          await goBack("newest");
        } else {
          await goBack("early");
          await click("newest");
        }
        assertEquals(loads.length, 2, first);
        loads[1]?.();
        await settle();
        assertEquals(harness.renderedPageParams(), { id: "newest" }, first);
        assertEquals(renders, 1, first);
        loads[0]?.();
        await settle();
        assertEquals(renders, 1, first);
        assertEquals(harness.reloads(), 0, first);
        const address = first === "click" ? "/newest" : "/early";
        assertEquals(harness.window.location.href, "https://veryfront.test" + address, first);
      }
    });
  }

  for (const hasMiddleware of [true, false]) {
    it(`reloads for unknown dependency versions only while the page is the newest, middleware: ${hasMiddleware}`, async () => {
      for (const isStopped of [false, true]) {
        const failures: Array<() => void> = [];
        const harness: RouterHarness = createRouterHarness({
          hasMiddleware,
          hydrationDependencyPinningCacheKey: "on:snapshot-a",
          importModuleImpl: () =>
            new Promise((_resolve, reject) => failures.push(() => reject(new Error("no module")))),
          fetchImpl: (url) =>
            Promise.resolve(
              url.includes("page-data")
                ? {
                  ...pageDataResponse("early"),
                  json: () =>
                    Promise.resolve({
                      pagePath: "pages/early.tsx",
                      params: {},
                      isolatedClientPage: true,
                      dependencyPinningCacheKey: "on:snapshot-a",
                    }),
                } as RuntimeResponse
                : new Response("Unknown dependency snapshot", {
                  status: 409,
                }) as unknown as RuntimeResponse,
            ),
        });
        if (hasMiddleware) await learnAboutMiddleware(harness);
        void harness.runtime.navigateSPA("/early");
        await flushUntil(() => failures.length === 1);
        assertEquals(failures.length, 1, `stopped ${isStopped}`);
        if (isStopped) void harness.runtime.navigateSPA("/newest");
        failures[0]?.();
        await flushUntil(() => harness.fetchCalls.length > 2);
        for (let step = 0; step < 60; step++) await Promise.resolve();
        assertEquals(harness.reloads(), isStopped ? 0 : 1, `stopped ${isStopped}`);
      }
    });
  }

  for (const hasMiddleware of [true, false]) {
    it(`keeps a stored page when an earlier navigation is still running, middleware: ${hasMiddleware}`, async () => {
      let answer = () => {};
      const harness = createRouterHarness({
        hasMiddleware,
        fetchImpl: () =>
          new Promise((resolve) => {
            answer = () =>
              resolve({
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: () => Promise.resolve({ pagePath: "page", params: { id: "late" } }),
              });
          }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      if (hasMiddleware) await learnAboutMiddleware(harness);
      const goTo = harness.listeners.popstate?.[0];
      if (!goTo) throw new Error("popstate handler was not registered");
      void harness.runtime.navigateSPA("/one");
      void goTo({ state: null } as unknown as RuntimeEvent);
      await goTo(
        {
          state: { pageData: { pagePath: "page", params: { id: "stored" } } },
        } as unknown as RuntimeEvent,
      );
      answer();
      for (let step = 0; step < 60; step++) await Promise.resolve();

      assertEquals(harness.fetchCalls.length, 1);
      assertEquals(harness.router.params, { id: "stored" });
      assertEquals(harness.historyCalls, []);
    });
  }

  it("limits page-data prefetches to two active requests", async () => {
    const pendingResolvers: Array<(value: RuntimeResponse) => void> = [];
    const harness = createRouterHarness({
      fetchImpl: () =>
        new Promise<RuntimeResponse>((resolve) => {
          pendingResolvers.push(resolve);
        }),
    });

    harness.router.prefetch("/a");
    harness.router.prefetch("/b");
    harness.router.prefetch("/c");
    harness.router.prefetch("/d");

    assertEquals(harness.fetchCalls.map((call) => call.url), [
      "/_veryfront/page-data/a.json",
      "/_veryfront/page-data/b.json",
    ]);

    const resolveFirst = pendingResolvers[0];
    if (!resolveFirst) throw new Error("first prefetch did not start");
    resolveFirst(pageDataResponse("a"));
    await flushUntil(() => harness.fetchCalls.length === 3);

    assertEquals(harness.fetchCalls.map((call) => call.url), [
      "/_veryfront/page-data/a.json",
      "/_veryfront/page-data/b.json",
      "/_veryfront/page-data/c.json",
    ]);
  });

  it("marks speculative page-data prefetches and does not retry them", async () => {
    const harness = createRouterHarness({
      fetchImpl: () =>
        Promise.resolve({
          ok: false,
          status: 500,
          url: "/_veryfront/page-data/fail.json",
          headers: { get: () => null },
          json: () => Promise.resolve({}),
        } as RuntimeResponse),
    });

    harness.router.prefetch("/fail");
    await flushMicrotasks();
    await flushMicrotasks();

    assertEquals(harness.fetchCalls.length, 1);
    const call = harness.fetchCalls[0];
    if (!call) throw new Error("prefetch fetch did not start");
    assertEquals(call.options.headers, { "X-Veryfront-Prefetch": "1" });
  });

  it("sets the release of a prefetched page before its module list, also when it has none", async () => {
    for (const releaseId of ["two", undefined]) {
      const harness = createRouterHarness();
      const calls: unknown[] = [];
      harness.window.__veryfrontSetReleaseId = (value) => calls.push(value);
      harness.window.__veryfrontSetReleaseAssetModules = (value) => calls.push(value);
      const releaseAssetModules = { "pages/b.tsx": "/assets/b.js" };
      harness.setNextPageData({ pagePath: "pages/b.tsx", releaseId, releaseAssetModules });
      harness.router.prefetch("/b");
      await flushUntil(() => calls.length >= 2);
      assertEquals(calls, [releaseId ?? null, releaseAssetModules]);
    }
  });

  it("does not reload the active document for a speculative module snapshot conflict", async () => {
    const harness = createRouterHarness({
      hydrationDependencyPinningCacheKey: "on:snapshot-a",
      importModuleImpl: () => Promise.reject(new Error("module import failed")),
      fetchImpl: (url) => {
        if (url.startsWith("/_veryfront/page-data/")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            url,
            headers: { get: () => null },
            json: () =>
              Promise.resolve({
                pagePath: "app/page.tsx",
                params: {},
                isolatedClientPage: true,
                dependencyPinningCacheKey: "on:snapshot-a",
              }),
          } as RuntimeResponse);
        }

        return Promise.resolve(
          new Response("Unknown dependency snapshot", {
            status: 409,
          }) as unknown as RuntimeResponse,
        );
      },
    });

    harness.router.prefetch("/target");
    await flushUntil(() => harness.fetchCalls.length >= 2);

    assertEquals(harness.fetchCalls.map((call) => call.url), [
      "/_veryfront/page-data/target.json",
      "/_veryfront/rsc/module?rel=app%2Fpage.tsx&pins=on%3Asnapshot-a",
    ]);
    assertEquals(harness.reloads(), 0);
  });

  it("opens the document when a listed layout does not load", async () => {
    const harness = createRouterHarness({
      loadComponent: (path) => Promise.resolve(path === "app/layout.tsx" ? null : () => null),
    });
    harness.window.__veryfrontHydrationComplete?.();
    harness.setNextPageData({
      pagePath: "app/page.tsx",
      params: {},
      isolatedClientPage: true,
      layouts: [{ path: "app/layout.tsx", kind: "tsx" }],
      releaseAssetModules: { "app/page.tsx": "/assets/a.js", "app/layout.tsx": "/assets/b.js" },
      listsOwnFiles: true,
    });
    await harness.runtime.navigateSPA("/target");
    assertEquals(harness.window.location.href, "https://veryfront.test/target");
    assertEquals(harness.renderedRouterParams(), null);
  });

  it("loads a page in a server layout by hash only when pages list their own files", async () => {
    const list = { "app/page.tsx": "/assets/a.js" };
    for (
      const [releaseAssetModules, listsOwnFiles] of [[list, true], [list, undefined], [
        {},
        true,
      ]] as const
    ) {
      const loaded: string[] = [];
      const harness = createRouterHarness({
        importModuleImpl: (url) => {
          loaded.push(url);
          return Promise.resolve({ default: () => null });
        },
        loadComponent: (path) => {
          loaded.push(path);
          return Promise.resolve(() => null);
        },
      });
      harness.setNextPageData({
        pagePath: "app/page.tsx",
        params: {},
        isolatedClientPage: true,
        releaseAssetModules,
        listsOwnFiles,
      });
      harness.router.prefetch("/target");
      await flushUntil(() => loaded.length >= 1);
      assertEquals(loaded, [
        releaseAssetModules === list && listsOwnFiles
          ? "app/page.tsx"
          : "/_veryfront/rsc/module?rel=app%2Fpage.tsx",
      ]);
    }
  });

  it("allows a failed speculative prefetch to be requested again later", async () => {
    const harness: RouterHarness = createRouterHarness({
      fetchImpl: () => {
        if (harness.fetchCalls.length === 1) {
          return Promise.resolve({
            ok: false,
            status: 500,
            url: "/_veryfront/page-data/retry.json",
            headers: { get: () => null },
            json: () => Promise.resolve({}),
          } as RuntimeResponse);
        }

        return Promise.resolve(pageDataResponse("retry"));
      },
    });

    harness.router.prefetch("/retry");

    for (let i = 0; i < 10 && harness.fetchCalls.length < 2; i++) {
      await flushMicrotasks();
      harness.router.prefetch("/retry");
    }

    assertEquals(harness.fetchCalls.map((call) => call.url), [
      "/_veryfront/page-data/retry.json",
      "/_veryfront/page-data/retry.json",
    ]);
  });

  it("aborts active speculative prefetches and starts foreground navigation independently", async () => {
    const abortedPrefetches: string[] = [];
    const debugLogs: unknown[][] = [];
    const errorLogs: unknown[][] = [];
    const originalConsoleLog = console.log;
    const originalConsoleError = console.error;
    console.log = (...args: unknown[]) => {
      debugLogs.push(args);
    };
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    const harness = createRouterHarness({
      debug: true,
      fetchImpl: (url, options) => {
        if (options.headers?.["X-Veryfront-Prefetch"] === "1") {
          return new Promise<RuntimeResponse>((_, reject) => {
            options.signal?.addEventListener("abort", () => {
              abortedPrefetches.push(url);
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }

        return Promise.resolve(pageDataResponse("target"));
      },
    });

    try {
      harness.window.__veryfrontHydrationComplete?.();

      harness.router.prefetch("/target");
      harness.router.prefetch("/other");
      harness.router.prefetch("/queued");
      assertEquals(harness.fetchCalls.length, 2);

      await harness.runtime.navigateSPA("/target");

      assertEquals(abortedPrefetches.sort(), [
        "/_veryfront/page-data/other.json",
        "/_veryfront/page-data/target.json",
      ]);
      assertEquals(
        debugLogs.some((args) => String(args.join(" ")).includes("Page data prefetch failed")),
        false,
      );
      assertEquals(errorLogs, []);
      const navigationCall = harness.fetchCalls[2];
      if (!navigationCall) throw new Error("foreground navigation fetch did not start");
      assertEquals(navigationCall.url, "/_veryfront/page-data/target.json");
      assertEquals(navigationCall.options.headers, { "X-Veryfront-Navigation": "spa" });
      assertEquals(harness.router.pathname, "/target");
    } finally {
      console.log = originalConsoleLog;
      console.error = originalConsoleError;
    }
  });

  // Finding #7: useRouter().push()/replace() must perform SPA navigation, not a
  // full document reload. `useRouter()` routes push/replace/navigate through the
  // shared navigation store's `navigate`, which delegates to whatever navigator
  // has been registered via `setNavigator` — or falls back to `location.assign`
  // (a full reload) when none is. This runtime owns the real SPA navigator, so
  // it must register it against the shared store.
  describe("push SPA navigator (finding #7)", () => {
    it("registers the SPA navigator against the shared navigation store", () => {
      const harness = createRouterHarness();
      assertEquals(typeof harness.store.navigator, "function");
    });

    it("routes store.navigate({history:'push'}) through SPA navigation, not a full reload", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", params: {} });
      harness.window.location.pathname = "/next";

      // This is exactly what useRouter().push('/next') does in the react runtime.
      await harness.store.navigate("/next", { history: "push" });

      assertEquals(harness.store.assignFallbackCount, 0);
      assertEquals(harness.router.pathname, "/next");
      assertEquals(harness.historyCalls, [{ method: "push", href: "/next" }]);
    });

    it("routes store.navigate({history:'replace'}) through SPA navigation, not a full reload", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", params: {} });
      harness.window.location.pathname = "/replaced";

      await harness.store.navigate("/replaced", { history: "replace" });

      assertEquals(harness.store.assignFallbackCount, 0);
      assertEquals(harness.router.pathname, "/replaced");
      assertEquals(harness.historyCalls, [{ method: "replace", href: "/replaced" }]);
    });

    it("logs the registry fallback when the router asset predates getNavigationStore", () => {
      const logs: unknown[][] = [];
      const originalConsoleLog = console.log;
      console.log = (...args: unknown[]) => {
        logs.push(args);
      };
      try {
        createRouterHarness({ debug: true, routerRuntimeExportsNavigationStore: false });
        assertEquals(
          logs.some((args) =>
            String(args.join(" ")).includes("Router runtime does not export getNavigationStore")
          ),
          true,
        );
      } finally {
        console.log = originalConsoleLog;
      }
    });
  });

  describe("navigation redirects", () => {
    it("follows an http(s) redirect destination with a document navigation", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ redirect: { destination: "/moved" } });

      await harness.runtime.navigateSPA("/from");

      assertEquals(harness.window.location.href, "https://veryfront.test/moved");
    });

    it("asks at the page's own address when the server says so", async () => {
      const calls: [string, unknown, unknown][] = [];
      const harness = createRouterHarness({
        fetchImpl: (url, { headers = {} }) => {
          calls.push([url, headers["X-VF-Page-Data"], headers["X-Veryfront-Prefetch"]]);
          const isAtPage = url.includes("__vf_page_data=1");
          return Promise.resolve({
            ok: isAtPage,
            status: isAtPage ? 200 : 403,
            headers: { get: () => isAtPage ? null : "page-address" },
            json: () => Promise.resolve({ redirect: { destination: "/login" } }),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/members/a?tab=a%20b+c#x");
      assertEquals(harness.window.location.href, "https://veryfront.test/login");
      await harness.runtime.navigateSPA("/");
      assertEquals(calls, [
        ["/_veryfront/page-data/members/a.json?tab=a%20b+c", undefined, undefined],
        [
          "https://veryfront.test/members/a?tab=a%20b+c&__vf_page_data=1",
          "page-address",
          undefined,
        ],
        ["https://veryfront.test/?__vf_page_data=1", "page-address", undefined],
      ]);
    });

    it("follows a redirect that only adds a slash without loading the page", async () => {
      const targets: Record<string, string> = {
        "/guide?a=1": "/guide/?a=1",
        "/other": "/other/?b=1",
        "/last": "/last/",
        "/last/": "/last",
      };
      const calls: string[] = [];
      const harness = createRouterHarness({
        fetchImpl: (url) => {
          const isOld = url.startsWith("/_veryfront/");
          const page = url.replace("https://veryfront.test", "").replace(
            /[?&]__vf_page_data=1$/,
            "",
          );
          if (!isOld) calls.push(page);
          const destination = targets[page];
          return Promise.resolve({
            ok: !isOld,
            status: isOld ? 403 : 200,
            headers: { get: () => isOld ? "page-address" : null },
            json: () =>
              Promise.resolve(
                destination ? { redirect: { destination } } : { pagePath: "page", params: {} },
              ),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/guide?a=1#part");
      assertEquals(harness.historyCalls, [{ method: "push", href: "/guide/?a=1#part" }]);
      await harness.runtime.navigateSPA("/other");
      assertEquals(harness.window.location.href, "https://veryfront.test/other/?b=1");
      await harness.runtime.navigateSPA("/last");
      assertEquals(harness.window.location.href, "https://veryfront.test/last");
      assertEquals(calls, ["/guide?a=1", "/guide/?a=1", "/other", "/last", "/last/"]);
    });

    it("reloads the address when going back leads to a redirect or a refusal", async () => {
      for (const status of [200, 403]) {
        const urls: string[] = [];
        const harness = createRouterHarness({
          pathname: "/guide",
          search: "?a=1",
          fetchImpl: (url) => {
            const isOld = url.startsWith("/_veryfront/");
            if (!isOld) urls.push(url);
            return Promise.resolve({
              ok: !isOld && status === 200,
              status: isOld ? 403 : status,
              headers: { get: () => isOld ? "page-address" : null },
              json: () => Promise.resolve({ redirect: { destination: "/guide/?a=1" } }),
            });
          },
        });
        harness.window.__veryfrontHydrationComplete?.();
        const goBack = harness.listeners.popstate?.[0];
        if (!goBack) throw new Error("popstate handler was not registered");
        await goBack({ state: null } as unknown as RuntimeEvent);
        assertEquals(harness.reloads(), 1);
        await goBack({ state: null } as unknown as RuntimeEvent);
        assertEquals(harness.reloads(), 2);
        const address = "https://veryfront.test/guide?a=1&__vf_page_data=1";
        assertEquals([...new Set(urls)], [address]);
        assertEquals(harness.window.location.href, "https://veryfront.test/guide?a=1");
      }
    });

    for (const [stalled, limit, requestCount] of [["response", 10_000, 3], ["body", 60_000, 1]]) {
      it(`loads the page when the ${stalled} of its data never ends`, async () => {
        for (const isGoingBack of [false, true]) {
          const timeouts: Array<{ delay: number; stop: () => void }> = [];
          let requests = 0;
          const harness = createRouterHarness({
            pathname: "/slow",
            timeouts,
            repeatsRequests: true,
            fetchImpl: (_url, init) => {
              requests++;
              const signal = init?.signal as AbortSignal;
              const untilStopped = () =>
                new Promise<never>((_resolve, reject) => {
                  signal.addEventListener("abort", () => reject(signal.reason as Error));
                });
              return stalled === "response"
                ? untilStopped()
                : Promise.resolve({ ok: true, status: 200, json: untilStopped });
            },
          });
          harness.window.__veryfrontHydrationComplete?.();
          const settle = async () => {
            for (let step = 0; step < 40; step++) await Promise.resolve();
          };
          const navigation = isGoingBack
            ? harness.runtime.navigateSPA("/slow", "none", true)
            : harness.runtime.navigateSPA("/next");
          await settle();
          for (const { delay, stop } of timeouts) {
            if (delay === limit) stop();
            await settle();
          }
          await navigation;
          assertEquals(
            [requests, harness.reloads(), harness.window.location.href],
            isGoingBack
              ? [requestCount, 1, "https://veryfront.test/slow"]
              : [requestCount, 0, "https://veryfront.test/next"],
          );
        }
      });
    }

    it("stays where it is when the browser stops the request", async () => {
      const stopped = new DOMException("stopped", "AbortError");
      const harness = createRouterHarness({
        pathname: "/home",
        fetchImpl: () =>
          Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(stopped) }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/next");
      assertEquals(
        [harness.reloads(), harness.window.location.href],
        [0, "https://veryfront.test/home"],
      );
    });

    it("stops reading the data of a page the visitor has left", async () => {
      const signals: AbortSignal[] = [];
      const harness = createRouterHarness({
        fetchImpl: (url, init) => {
          if (init?.signal) signals.push(init.signal as AbortSignal);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              url.includes("slow")
                ? new Promise(() => {})
                : Promise.resolve({ pagePath: "page", params: {} }),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      void harness.runtime.navigateSPA("/slow");
      for (let step = 0; step < 40; step++) await Promise.resolve();
      void harness.runtime.navigateSPA("/next");
      assertEquals(signals[0]?.aborted, true);
    });

    it("adds no second history entry for a quick click that another router also handles", async () => {
      const harness = createRouterHarness({});
      harness.window.__veryfrontHydrationComplete?.();
      harness.window.veryFrontRouter = { navigationSequence: 1, isOpening: () => false };
      harness.window.location.href = "https://veryfront.test/next";
      const first = harness.runtime.navigateSPA("/first");
      await harness.runtime.navigateSPA("/next");
      await first;
      for (let step = 0; step < 40; step++) await Promise.resolve();
      await harness.runtime.navigateSPA("/other");
      harness.window.location.href = "https://veryfront.test/twice";
      const twice = harness.runtime.navigateSPA("/twice");
      await harness.runtime.navigateSPA("/twice");
      await twice;
      assertEquals(harness.historyCalls, [
        { method: "replace", href: "/next" },
        { method: "push", href: "/other" },
        { method: "replace", href: "/twice" },
      ]);
    });

    it("lets another router take a quick click first and opens only the newest page", async () => {
      const laterTasks: Array<() => void> = [];
      const harness = createRouterHarness({
        laterTasks,
        fetchImpl: (url) =>
          url.includes("slow") ? new Promise(() => {}) : Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ pagePath: "page", params: {} }),
          }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      harness.window.veryFrontRouter = { navigationSequence: 1, isOpening: () => false };
      const settle = async () => {
        for (let step = 0; step < 40; step++) await Promise.resolve();
      };
      const runLaterTasks = async () => {
        for (const task of laterTasks.splice(0)) task();
        await settle();
      };
      await harness.runtime.navigateSPA("/kept");
      harness.historyCalls.length = 0;

      void harness.runtime.navigateSPA("/slow");
      void harness.runtime.navigateSPA("/kept");
      await settle();
      assertEquals(harness.historyCalls, []);
      harness.window.location.href = "https://veryfront.test/kept";
      await runLaterTasks();
      assertEquals(harness.historyCalls, [{ method: "replace", href: "/kept" }]);

      void harness.runtime.navigateSPA("/slow");
      void harness.runtime.navigateSPA("/kept");
      await settle();
      await harness.runtime.navigateSPA("/other");
      await runLaterTasks();
      assertEquals(harness.historyCalls.slice(1), [{ method: "push", href: "/other" }]);
    });

    it("keeps the hash of an entry when both routers leave going back to the browser", async () => {
      const harness = createRouterHarness({ hasMiddleware: true, pathname: "/guide" });
      harness.window.veryFrontRouter = { navigationSequence: 1, isOpening: () => false };
      harness.window.__veryfrontHydrationComplete?.();
      await learnAboutMiddleware(harness);
      harness.window.location.href = "https://veryfront.test/guide#part";
      await harness.listeners.popstate?.[0]?.({ state: null } as unknown as RuntimeEvent);
      assertEquals(harness.reloads(), 1);
      assertEquals(harness.window.location.href, "https://veryfront.test/guide#part");
    });

    it("never asks another site for page data", async () => {
      const urls: string[] = [];
      const harness = createRouterHarness({
        fetchImpl: (url) => {
          urls.push(url);
          return Promise.resolve({
            ok: false,
            status: 403,
            headers: { get: () => "page-address" },
            json: () => Promise.resolve({}),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/.//other.example/x");
      assertEquals(urls, [
        "/_veryfront/page-data//other.example/x.json",
        "https://veryfront.test//other.example/x?__vf_page_data=1",
      ]);
    });

    it("loads the page when its data is refused", async () => {
      let calls = 0;
      const harness = createRouterHarness({
        fetchImpl: () => {
          calls++;
          return Promise.resolve({
            ok: false,
            status: 403,
            headers: { get: () => calls === 1 ? "page-address" : null },
            json: () => Promise.resolve({}),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/closed");
      assertEquals([calls, harness.window.location.href], [2, "https://veryfront.test/closed"]);
    });

    it("leaves the page to the router of a built project, so that one document loads", async () => {
      for (const isOpening of [true, false]) {
        const urls: string[] = [];
        const harness = createRouterHarness({
          fetchImpl: (url) => {
            urls.push(url);
            return Promise.resolve({
              ok: false,
              status: 403,
              headers: { get: () => "page-address" },
              json: () => Promise.resolve({}),
            });
          },
        });
        const events: unknown[] = [];
        harness.window.veryFrontRouter = {
          navigationSequence: 7,
          isOpening: (_href, { event }) => {
            events.push(event);
            return isOpening;
          },
        };
        harness.window.__veryfrontHydrationComplete?.();
        const opened: string[] = [];
        for (const page of ["/link?token=1", "/next"]) {
          harness.window.event = page;
          const navigation = harness.runtime.navigateSPA(page);
          harness.window.event = undefined;
          await navigation;
          opened.push(harness.window.location.href);
        }
        assertEquals(events, ["/link?token=1", "/next"]);
        assertEquals(urls, ["/_veryfront/page-data/link.json?token=1"]);
        const site = "https://veryfront.test";
        assertEquals(
          opened,
          isOpening ? [`${site}/`, `${site}/`] : [`${site}/link?token=1`, `${site}/next`],
        );
      }
    });

    it("tells what the document can show, or loads the page without asking", async () => {
      for (const containers of [["root"], ["veryfront-page-island"], []]) {
        const states: unknown[] = [];
        const harness = createRouterHarness({
          fetchImpl: (url, { headers = {} }) => {
            const isAtPage = url.includes("__vf_page_data=1");
            if (isAtPage) states.push(JSON.parse(headers["X-VF-Document-State"] ?? "null"));
            return Promise.resolve({
              ok: isAtPage,
              status: isAtPage ? 200 : 403,
              headers: { get: () => isAtPage ? null : "page-address" },
              json: () =>
                Promise.resolve({
                  redirect: { destination: "/login" },
                  buildVersion: { framework: "1", serverStart: 2 },
                }),
            });
          },
        });
        const root = { __reactRoot: { render() {} } } as unknown as RuntimeElement;
        Object.assign(harness.document, {
          getElementById: (id: string) => containers.includes(id) ? root : null,
        });
        harness.window.__veryfrontHydrationComplete?.();
        await harness.runtime.navigateSPA("/link?token=1");
        const isAsked = containers.length > 0;
        assertEquals(states, isAsked ? [{ containers, build: null }] : []);
        assertEquals(
          harness.window.location.href,
          `https://veryfront.test/${isAsked ? "login" : "link?token=1"}`,
        );
      }
    });

    it("opens the newest page when the first answer names the page's address", async () => {
      const urls: string[] = [];
      let refuse = () => {};
      const harness = createRouterHarness({
        fetchImpl: (url) => {
          urls.push(url);
          const isOld = url.startsWith("/_veryfront/");
          const answer = {
            ok: !isOld,
            status: isOld ? 403 : 200,
            headers: { get: () => isOld ? "page-address" : null },
            json: () => Promise.resolve({ pagePath: "page", params: {} }),
          };
          return urls.length === 1
            ? new Promise((resolve) => refuse = () => resolve(answer))
            : Promise.resolve(answer);
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      void harness.runtime.navigateSPA("/first");
      void harness.runtime.navigateSPA("/newest");
      refuse();
      for (let step = 0; step < 60; step++) await Promise.resolve();
      assertEquals(urls, [
        "/_veryfront/page-data/first.json",
        "/_veryfront/page-data/newest.json",
        "https://veryfront.test/newest?__vf_page_data=1",
      ]);
      assertEquals(harness.historyCalls.at(-1), { method: "push", href: "/newest" });
    });

    it("keeps a page that was gone back to before the first answer", async () => {
      let refuse = () => {};
      const harness = createRouterHarness({
        fetchImpl: () =>
          new Promise((resolve) => {
            refuse = () =>
              resolve({
                ok: false,
                status: 403,
                headers: { get: () => "page-address" },
                json: () => Promise.resolve({}),
              });
          }),
      });
      harness.window.__veryfrontHydrationComplete?.();
      const click = harness.runtime.navigateSPA("/first");
      const pageData = { pagePath: "page", params: { id: "kept" } };
      await harness.listeners.popstate?.[0]?.({ state: { pageData } } as unknown as RuntimeEvent);
      refuse();
      await click;
      assertEquals([harness.fetchCalls.length, harness.router.params.id], [1, "kept"]);
      assertEquals(harness.window.location.href, "https://veryfront.test/");
    });

    it("leaves an earlier click when the other router has taken a later one", async () => {
      let refuse = () => {};
      const harness = createRouterHarness({
        fetchImpl: () =>
          new Promise((resolve) => {
            refuse = () =>
              resolve({
                ok: false,
                status: 403,
                headers: { get: () => "page-address" },
                json: () => Promise.resolve({}),
              });
          }),
      });
      const other = {
        navigationSequence: 1,
        isOpening: (_href: string, { sequence }: { sequence: number }) =>
          sequence !== other.navigationSequence,
      };
      harness.window.veryFrontRouter = other;
      harness.window.__veryfrontHydrationComplete?.();
      const older = harness.runtime.navigateSPA("/older");
      other.navigationSequence++;
      refuse();
      await older;
      assertEquals(harness.window.location.href, "https://veryfront.test/");
      await harness.runtime.navigateSPA("/again");
      assertEquals(harness.window.location.href, "https://veryfront.test/again");
    });

    it("asks again when the address behind a slash redirect was refused", async () => {
      let isOpen = true;
      const pages: string[] = [];
      const harness = createRouterHarness({
        fetchImpl: (url) => {
          const isOld = url.startsWith("/_veryfront/");
          const page = url.replace("https://veryfront.test", "").replace("?__vf_page_data=1", "");
          if (!isOld) pages.push(page);
          const isRefused = isOld || (page === "/members/" && !isOpen);
          return Promise.resolve({
            ok: !isRefused,
            status: isRefused ? 403 : 200,
            headers: { get: () => isOld ? "page-address" : null },
            json: () =>
              Promise.resolve(
                page === "/members"
                  ? { redirect: { destination: "/members/" } }
                  : { pagePath: "page", params: {} },
              ),
          });
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      await harness.runtime.navigateSPA("/members");
      isOpen = false;
      await harness.runtime.navigateSPA("/members");
      for (let step = 0; step < 40; step++) await Promise.resolve();
      await harness.runtime.navigateSPA("/members");
      assertEquals(pages.length, 6);
      assertEquals(harness.window.location.href, "https://veryfront.test/members/");
    });

    for (const hasMiddleware of [true, false]) {
      it(`asks again before it shows a page that was refused meanwhile, middleware: ${hasMiddleware}`, async () => {
        let isOpen = true;
        const urls: string[] = [];
        const harness = createRouterHarness({
          hasMiddleware,
          fetchImpl: (url) => {
            urls.push(url);
            return Promise.resolve({
              ok: isOpen,
              status: isOpen ? 200 : 403,
              json: () => Promise.resolve({ pagePath: "page", params: {} }),
            });
          },
        });
        harness.window.__veryfrontHydrationComplete?.();
        if (hasMiddleware) await learnAboutMiddleware(harness);
        await harness.runtime.navigateSPA("/members");
        isOpen = false;
        // The stored page is shown once more while the server is asked.
        await harness.runtime.navigateSPA("/members");
        for (let step = 0; step < 20; step++) await Promise.resolve();
        await harness.runtime.navigateSPA("/members");
        assertEquals([urls.length, harness.window.location.href], [
          3,
          "https://veryfront.test/members",
        ]);
      });
    }

    for (const hasMiddleware of [true, false]) {
      it(`asks the server again on the next click, middleware: ${hasMiddleware}`, async () => {
        const harness = createRouterHarness({ hasMiddleware });
        harness.window.__veryfrontHydrationComplete?.();
        if (hasMiddleware) await learnAboutMiddleware(harness);
        harness.setNextPageData({ redirect: { destination: "/first" } });
        await harness.runtime.navigateSPA("/from");
        harness.setNextPageData({ redirect: { destination: "/second" } });
        await harness.runtime.navigateSPA("/from");

        assertEquals(harness.window.location.href, "https://veryfront.test/second");
      });
    }

    it("resolves relative redirects against the route being navigated to", async () => {
      const cases = [
        ["login", "https://veryfront.test/users/login"],
        ["?next=1", "https://veryfront.test/users/account?next=1"],
        ["#details", "https://veryfront.test/users/account#details"],
      ] as const;

      for (const [destination, expected] of cases) {
        const harness = createRouterHarness({ pathname: "/settings" });
        harness.window.__veryfrontHydrationComplete?.();
        harness.setNextPageData({ redirect: { destination } });

        await harness.runtime.navigateSPA("/users/account");

        assertEquals(harness.window.location.href, expected);
      }
    });

    it("refuses to follow a javascript: redirect destination", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({
        redirect: { destination: "javascript:alert(1)" },
        pagePath: "page",
        params: {},
      });

      await harness.runtime.navigateSPA("/from");

      assertEquals(harness.window.location.href.includes("javascript:"), false);
    });
  });

  // Every path that leaves the SPA resolves and scheme-checks its target first.
  // Assigning a javascript: URL to location.href would execute it.
  describe("unsafe document navigation", () => {
    it("reloads instead of following an unsafe target when navigation fails", async () => {
      const harness = createRouterHarness({
        // 404 rather than a rejection: a rejection retries through sleep(),
        // and the harness stubs setTimeout so the retry would never resolve.
        fetchImpl: (url) =>
          Promise.resolve({
            ok: false,
            status: 404,
            url,
            headers: { get: () => null },
            json: () => Promise.resolve({}),
          } as RuntimeResponse),
      });
      harness.window.__veryfrontHydrationComplete?.();

      await harness.runtime.navigateSPA("javascript:alert(1)");

      assertEquals(harness.reloads(), 1);
      assertEquals(harness.window.location.href.includes("javascript:"), false);
    });

    // The build-version-mismatch path (handlePageDataVersionMismatch) routes
    // through the same navigateDocument helper, but it deliberately returns a
    // never-resolving promise so the SPA stalls while the document navigates
    // away. Any test that reaches it leaves a pending promise, so that branch
    // is covered by resolveDocumentNavigationUrl's own tests plus the shared
    // call site rather than by an integration test that fights the sanitizer.

    it("still follows a safe target on the same failure path", async () => {
      const harness = createRouterHarness({
        // 404 rather than a rejection: a rejection retries through sleep(),
        // and the harness stubs setTimeout so the retry would never resolve.
        fetchImpl: (url) =>
          Promise.resolve({
            ok: false,
            status: 404,
            url,
            headers: { get: () => null },
            json: () => Promise.resolve({}),
          } as RuntimeResponse),
      });
      harness.window.__veryfrontHydrationComplete?.();

      await harness.runtime.navigateSPA("/still-safe");

      assertEquals(harness.window.location.href, "https://veryfront.test/still-safe");
      assertEquals(harness.reloads(), 0);
    });
  });

  it("keeps document navigation for local islands without a framework shell", async () => {
    const harness = createRouterHarness({
      hydrationData: { clientModuleStrategy: "fs", isolatedClientPage: true },
    });
    harness.window.__veryfrontHydrationComplete?.();
    harness.router.prefetch("/next");
    await harness.runtime.navigateSPA("/next", "replace");
    assertEquals(harness.fetchCalls, []);
    assertEquals(harness.replacedHrefs(), ["https://veryfront.test/next"]);
  });

  it("leaves a merged layout document through a document navigation", async () => {
    const harness = createRouterHarness({
      hydrationData: { requiresFullDocumentNavigation: true },
    });
    harness.window.__veryfrontHydrationComplete?.();
    harness.router.prefetch("/next");
    await harness.runtime.navigateSPA("/next");
    assertEquals(harness.fetchCalls, [], "the soft path would keep the layout's document state");
    assertEquals(harness.window.location.href, "https://veryfront.test/next");
  });

  for (const clientModuleStrategy of ["fs", "rsc-module"] as const) {
    it(`leaves a server-rendered App Router page through the browser (${clientModuleStrategy})`, async () => {
      const harness = createRouterHarness({
        hydrationData: {
          clientModuleStrategy,
          ...(clientModuleStrategy === "fs" ? { clientBoundaries: true } : {}),
          appRouterRoot: "app",
          pagePath: "app/page.tsx",
        },
      });
      harness.window.__veryfrontHydrationComplete?.();
      harness.router.prefetch("/next");
      await harness.runtime.navigateSPA("/next");
      assertEquals(harness.fetchCalls, [], "the page has no React root to render page data into");
      assertEquals(harness.window.location.href, "https://veryfront.test/next");
    });
  }

  it("uses the current document URL for relative local island navigation", async () => {
    const harness = createRouterHarness({
      pathname: "/docs/item",
      search: "?page=1",
      hydrationData: { clientModuleStrategy: "fs", isolatedClientPage: true },
    });
    await harness.runtime.navigateSPA("?page=2", "replace");
    await harness.runtime.navigateSPA("next", "replace");
    await harness.runtime.navigateSPA("#details");
    assertEquals(harness.replacedHrefs(), [
      "https://veryfront.test/docs/item?page=2",
      "https://veryfront.test/docs/next",
    ]);
    assertEquals(harness.window.location.href, "https://veryfront.test/docs/item?page=1#details");
    assertEquals(harness.fetchCalls, []);
  });

  describe("server-layout routes", () => {
    it("falls back to a document navigation when the route needs the server layout", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      await harness.runtime.navigateSPA("/server-only");

      assertEquals(harness.window.location.href, "https://veryfront.test/server-only");
    });

    it("treats the fallback as designed behaviour, not a console error", async () => {
      const errorLogs: unknown[][] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args);
      };

      try {
        const harness = createRouterHarness();
        harness.window.__veryfrontHydrationComplete?.();
        harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

        await harness.runtime.navigateSPA("/server-only");

        assertEquals(
          harness.window.location.href,
          "https://veryfront.test/server-only",
          "fallback must still hand the route to the document loader",
        );
        assertEquals(errorLogs, [], "the designed fallback must not log a console error");
      } finally {
        console.error = originalConsoleError;
      }
    });

    it("leaves the history entry to the document loader instead of pushing one first", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      await harness.runtime.navigateSPA("/server-only");

      assertEquals(
        harness.historyCalls,
        [],
        "pushState before a document navigation duplicates the history entry",
      );
    });

    it("honours replace semantics when the fallback leaves the document", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      await harness.runtime.navigateSPA("/server-only", "replace");

      assertEquals(
        harness.replacedHrefs(),
        ["https://veryfront.test/server-only"],
        "replace-mode navigation must replace the current history entry",
      );
      assertEquals(
        harness.window.location.href,
        "https://veryfront.test/",
        "an href assignment would add a Back-reachable entry for the replaced page",
      );
    });

    it("replaces the document when a no-state popstate lands on a server-layout route", async () => {
      const harness = createRouterHarness({ pathname: "/server-only", search: "?tab=x" });
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      const popstate = harness.listeners.popstate?.[0];
      if (!popstate) throw new Error("popstate handler was not registered");
      await popstate({ state: null } as unknown as RuntimeEvent);

      assertEquals(
        harness.replacedHrefs(),
        ["https://veryfront.test/server-only?tab=x"],
        "history traversal is already on the target entry; the fallback must replace it",
      );
      assertEquals(
        harness.window.location.href,
        "https://veryfront.test/server-only?tab=x",
        "an href assignment during popstate would push an extra history entry",
      );
    });

    it("clears the navigation progress state before handing over to the document loader", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      await harness.runtime.navigateSPA("/server-only");

      assertEquals(
        harness.document.body.getAttribute("aria-busy"),
        null,
        "a cancelled unload (beforeunload) must not leave the page stuck aria-busy",
      );
    });

    it("does not refetch a cached server-layout route while leaving the document", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", requiresFullDocumentNavigation: true });

      harness.router.prefetch("/server-only");
      await flushUntil(() => harness.fetchCalls.length === 1);
      // The fetch is recorded synchronously, but the cache is only populated
      // once the stubbed response resolves — drain the microtask queue so the
      // navigation below really starts from a cached payload.
      for (let i = 0; i < 20; i++) await flushMicrotasks();

      await harness.runtime.navigateSPA("/server-only");

      assertEquals(
        harness.window.location.href,
        "https://veryfront.test/server-only",
        "cached flag must still hand the route to the document loader",
      );
      assertEquals(
        harness.fetchCalls.length,
        1,
        "a background refresh of a route we are leaving the document for is wasted work",
      );
    });
  });

  // The document click interceptor decides which clicks the SPA owns. Every
  // bail-out below must reach the browser untouched, or the link stops
  // behaving like a link.
  describe("link interception", () => {
    function makeLink(href: string): TestRuntimeElement {
      const link = makeElement("a");
      link.setAttribute("href", href);
      return link;
    }

    function clickLink(
      harness: RouterHarness,
      link: TestRuntimeElement,
      modifiers: Partial<RuntimeEvent> = {},
    ): { prevented: number } {
      const handler = harness.listeners.click?.[0];
      if (!handler) throw new Error("click handler was not registered");
      const state = { prevented: 0 };
      handler({
        ...modifiers,
        target: { closest: () => link } as unknown as RuntimeElement,
        preventDefault: () => {
          state.prevented++;
        },
      } as RuntimeEvent);
      return state;
    }

    const bailOuts: Array<{
      name: string;
      reason: string;
      link: () => TestRuntimeElement;
      modifiers?: Partial<RuntimeEvent>;
    }> = [
      {
        name: "a meta-clicked internal link",
        reason: "a meta-click must reach the browser so the link opens in a new tab",
        link: () => makeLink("/about"),
        modifiers: { metaKey: true },
      },
      {
        name: "a ctrl-clicked internal link",
        reason: "a ctrl-click must reach the browser so the link opens in a new tab",
        link: () => makeLink("/about"),
        modifiers: { ctrlKey: true },
      },
      {
        name: "a shift-clicked internal link",
        reason: "a shift-click must reach the browser so the link opens in a new window",
        link: () => makeLink("/about"),
        modifiers: { shiftKey: true },
      },
      {
        name: "an alt-clicked internal link",
        reason: "an alt-click must reach the browser so the link is downloaded",
        link: () => makeLink("/about"),
        modifiers: { altKey: true },
      },
      {
        name: "a link targeting a new tab",
        reason: 'a target="_blank" link must reach the browser',
        link: () => {
          const link = makeLink("/about");
          link.target = "_blank";
          return link;
        },
      },
      {
        name: "a download link",
        reason: "a download link must reach the browser",
        link: () => {
          const link = makeLink("/report.pdf");
          link.setAttribute("download", "");
          return link;
        },
      },
      {
        name: "a protocol-relative link",
        reason: "a protocol-relative link leaves the origin and must reach the browser",
        link: () => makeLink("//other.example/x"),
      },
      {
        name: "an absolute external link",
        reason: "an external link must reach the browser",
        link: () => makeLink("https://other.example/x"),
      },
    ];

    for (const bailOut of bailOuts) {
      it("leaves " + bailOut.name + " to the browser", async () => {
        const harness = createRouterHarness();
        harness.window.__veryfrontHydrationComplete?.();

        const state = clickLink(harness, bailOut.link(), bailOut.modifiers);
        for (let i = 0; i < 5; i++) await flushMicrotasks();

        assertEquals(state.prevented, 0, bailOut.reason);
        assertEquals(
          harness.fetchCalls.length,
          0,
          bailOut.reason + ", so it must not trigger a page-data fetch",
        );
        assertEquals(
          harness.historyCalls,
          [],
          bailOut.reason + ", so it must not mutate history",
        );
      });
    }

    it("soft navigates a plain internal link", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", params: {} });

      const state = clickLink(harness, makeLink("/about"));
      await flushUntil(() => harness.router.pathname === "/about");

      assertEquals(state.prevented, 1, "a plain internal link must be soft navigated");
      assertEquals(
        harness.fetchCalls.length,
        1,
        "a soft navigated link must fetch the target route's page data",
      );
      assertEquals(
        harness.fetchCalls[0]?.url.includes("about"),
        true,
        "the page-data request must target the clicked route",
      );
      assertEquals(harness.router.pathname, "/about", "the SPA router must own the clicked route");
    });

    it("scrolls to the fragment target instead of navigating for a hash link", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      const section = makeElement("section");
      section.id = "details";
      let scrolled = 0;
      section.scrollIntoView = () => {
        scrolled++;
      };
      harness.document.head.appendChild(section);
      const state = clickLink(harness, makeLink("#details"));
      for (let i = 0; i < 5; i++) await flushMicrotasks();

      assertEquals(state.prevented, 1, "an in-page hash link must be handled by the router");
      assertEquals(scrolled, 1, "an in-page hash link must scroll its target into view");
      assertEquals(
        harness.fetchCalls.length,
        0,
        "an in-page hash link must not fetch page data",
      );
      assertEquals(
        harness.historyCalls,
        [{ method: "push", href: "#details" }],
        "an in-page hash link must record exactly one history entry",
      );
      assertEquals(harness.window.history.state, null);
    });

    it("keeps the page's data for a hash link when middleware would be asked again", async () => {
      const pageData = { pagePath: "page", params: { id: "kept" } };
      for (const isKnown of [true, false]) {
        const harness = createRouterHarness({ hasMiddleware: true });
        harness.window.__veryfrontHydrationComplete?.();
        const section = makeElement("section");
        section.id = "details";
        harness.document.head.appendChild(section);
        harness.window.history.state = { pageData };
        if (isKnown) await learnAboutMiddleware(harness);
        clickLink(harness, makeLink("#details"));
        const { state } = harness.window.history;
        assertEquals(state, isKnown ? { pageData } : null);
        await learnAboutMiddleware(harness);
        await harness.listeners.popstate?.[0]?.({ state } as unknown as RuntimeEvent);
        assertEquals([harness.fetchCalls.length, harness.router.params.id], [0, "kept"]);
      }
    });

    it("asks for the page when going back to one of many hash links without middleware", async () => {
      for (const search of ["?n=0", "?n=59"]) {
        const harness = createRouterHarness({ pathname: "/guide" });
        harness.window.__veryfrontHydrationComplete?.();
        const section = makeElement("section");
        section.id = "details";
        harness.document.head.appendChild(section);
        for (let count = 0; count < 60; count++) {
          Object.assign(harness.window.location, { search: `?n=${count}` });
          harness.window.history.state = { pageData: { pagePath: "page", params: { id: "old" } } };
          clickLink(harness, makeLink("#details"));
          assertEquals(harness.window.history.state, null);
        }
        Object.assign(harness.window.location, { search: search });
        await harness.listeners.popstate?.[0]?.({ state: null } as unknown as RuntimeEvent);
        const requests = harness.fetchCalls.map((call) => call.url);
        assertEquals([requests, harness.router.params], [[
          `/_veryfront/page-data/guide.json${search}`,
        ], {}]);
      }
    });

    it("leaves a hash link with no matching target to the browser", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();

      const state = clickLink(harness, makeLink("#missing"));
      for (let i = 0; i < 5; i++) await flushMicrotasks();

      assertEquals(
        state.prevented,
        0,
        "a hash link with no target in the document must reach the browser",
      );
      assertEquals(harness.historyCalls, [], "an unhandled hash link must not mutate history");
    });
  });

  // Cross-cutting invariants of the navigation lifecycle: soft navigations stay
  // inside the document and history mutates exactly once per navigation, while
  // every path that leaves the SPA (redirects, server layouts) hands the
  // history entry to the browser's document loader untouched.
  describe("navigation contract", () => {
    it("completes a soft navigation inside the current document without console errors", async () => {
      const errorLogs: unknown[][] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args);
      };

      try {
        const harness = createRouterHarness();
        harness.window.__veryfrontHydrationComplete?.();
        harness.setNextPageData({ pagePath: "page", params: {} });

        await harness.runtime.navigateSPA("/next");

        assertEquals(harness.router.pathname, "/next", "the SPA router must own the route");
        assertEquals(
          harness.historyCalls,
          [{ method: "push", href: "/next" }],
          "one soft navigation must mutate history exactly once",
        );
        assertEquals(harness.reloads(), 0, "a soft navigation must not reload the document");
        assertEquals(
          harness.window.location.href,
          "https://veryfront.test/",
          "a soft navigation must not tear down the document",
        );
        assertEquals(errorLogs, [], "a successful navigation must stay silent on console.error");
      } finally {
        console.error = originalConsoleError;
      }
    });

    it("records a replace instead of a push when requested", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ pagePath: "page", params: {} });

      await harness.runtime.navigateSPA("/swapped", "replace");

      assertEquals(
        harness.historyCalls,
        [{ method: "replace", href: "/swapped" }],
        "replace-style navigation must not grow the history stack",
      );
    });

    it("renders from prefetched page data even when the network refresh hangs", async () => {
      const harness = createRouterHarness({
        fetchImpl: (_url, options) => {
          if (options.headers?.["X-Veryfront-Prefetch"] === "1") {
            return Promise.resolve(pageDataResponse("prefetched"));
          }
          // The stale-while-revalidate refresh never answers; navigation must
          // not depend on it.
          return new Promise<RuntimeResponse>(() => {});
        },
      });
      harness.window.__veryfrontHydrationComplete?.();

      harness.router.prefetch("/prefetched");
      await flushUntil(() => harness.fetchCalls.length === 1);
      for (let i = 0; i < 20; i++) await flushMicrotasks();

      await harness.runtime.navigateSPA("/prefetched");

      assertEquals(
        harness.router.pathname,
        "/prefetched",
        "the cached payload alone must complete the navigation",
      );
      assertEquals(harness.reloads(), 0, "a cache-served navigation must not reload");
    });

    it("leaves history untouched when a redirect hands over to the document loader", async () => {
      const harness = createRouterHarness();
      harness.window.__veryfrontHydrationComplete?.();
      harness.setNextPageData({ redirect: { destination: "/moved" } });

      await harness.runtime.navigateSPA("/from");

      assertEquals(harness.window.location.href, "https://veryfront.test/moved");
      assertEquals(
        harness.historyCalls,
        [],
        "the document loader owns the history entry for a redirect",
      );
      assertEquals(
        harness.fetchCalls.length,
        1,
        "a redirect must resolve from a single page-data request",
      );
    });

    it("restores a page from history state on popstate without a network request", async () => {
      const harness = createRouterHarness({
        pathname: "/posts/42",
        hydrationParams: { id: "42" },
      });
      harness.window.__veryfrontHydrationComplete?.();

      harness.window.location.pathname = "/posts/7";
      const popstate = harness.listeners.popstate?.[0];
      if (!popstate) throw new Error("popstate handler was not registered");
      await popstate(
        {
          state: { pageData: { pagePath: "page", params: { id: "7" } } },
        } as unknown as RuntimeEvent,
      );

      assertEquals(harness.router.params, { id: "7" });
      assertEquals(
        harness.fetchCalls,
        [],
        "history state already carries the page data; popstate must not refetch",
      );
    });
  });
});

describe("built router handoff", () => {
  it("retires an earlier built router before claiming navigation", () => {
    let destroyed = 0;
    const harness = createRouterHarness({
      beforeRouter(window) {
        window.veryFrontRouter = {
          navigationSequence: 0,
          isOpening: () => false,
          destroy() {
            destroyed++;
          },
        };
      },
    });
    assertEquals(destroyed, 1);
    assertEquals(harness.window.veryFrontRouter, undefined);
    assertStrictEquals(harness.window.__veryfrontRouter, harness.router);
  });
  it("reloads the current entry after the built router started navigating", () => {
    let destroyed = 0;
    const harness = createRouterHarness({
      pathname: "/about",
      beforeRouter(window) {
        window.veryFrontRouter = {
          navigationSequence: 1,
          isOpening: () => false,
          destroy() {
            destroyed++;
          },
        };
      },
    });
    assertEquals(destroyed, 1);
    assertEquals(harness.reloads(), 1);
    assertEquals(harness.window.location.pathname, "/about");
    assertEquals(harness.historyCalls.length, 0);
  });
});
