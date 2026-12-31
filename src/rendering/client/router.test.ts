import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { boot, VeryfrontRouter } from "./router.ts";
import type { RevalidateContext } from "./router.ts";
import { getNavigationStore } from "./navigation-store.ts";
import type { RouteData } from "#veryfront/routing";

const NAVIGATION_STORE_KEY = Symbol.for("veryfront.navigation.store.v1");
const DOM_GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "self",
  "history",
  "location",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
] as const;

/** Drop the cross-bundle store so each test starts with fresh subscribers. */
function resetNavigationStore(): void {
  delete (globalThis as Record<symbol, unknown>)[NAVIGATION_STORE_KEY];
}

function installDom(url: string): () => void {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  const window = dom.window;
  const previous = new Map(
    DOM_GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
  );
  const globals = {
    window,
    document: window.document,
    navigator: window.navigator,
    self: window,
    history: window.history,
    location: window.location,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    dispatchEvent: window.dispatchEvent.bind(window),
  };
  for (const key of DOM_GLOBAL_KEYS) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: previous.get(key)?.enumerable ?? true,
      value: globals[key],
      writable: true,
    });
  }
  resetNavigationStore();
  return () => {
    for (const key of DOM_GLOBAL_KEYS) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    resetNavigationStore();
    dom.window.close();
  };
}

/** Route parsing needs a DOMParser; JSDOM's globals do not install one. */
function installJSDOMParser(): () => void {
  const globalWithDOMParser = globalThis as typeof globalThis & {
    DOMParser: typeof DOMParser;
  };
  const originalDOMParser = globalWithDOMParser.DOMParser;
  const owner = new JSDOM("");
  globalWithDOMParser.DOMParser = owner.window.DOMParser as unknown as typeof DOMParser;
  return () => {
    globalWithDOMParser.DOMParser = originalDOMParser;
    owner.window.close();
  };
}

/** Replace the private page loaders with spies so we can observe refetches. */
function spyOnLoaders(router: VeryfrontRouter): string[] {
  const loads: string[] = [];
  const load = (path: string): Promise<void> => {
    loads.push(path);
    return Promise.resolve();
  };
  // deno-lint-ignore no-explicit-any
  (router as any).loadPage = load;
  // deno-lint-ignore no-explicit-any
  (router as any).loadSpaPage = load;
  return loads;
}

/** Collects the addresses that the browser is asked to load a document from. */
function watchDocumentLoads(): string[] {
  const loads: string[] = [];
  const real = globalThis.location;
  const load = (url = "reload") => loads.push(`${real.pathname}${real.search} -> ${url}`);
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new Proxy({}, {
      get: (_, key) =>
        ["assign", "replace", "reload"].includes(String(key)) ? load : Reflect.get(real, key, real),
    }),
  });
  return loads;
}

describe("rendering/client/VeryfrontRouter — soft same-route navigation", () => {
  it("restores host global descriptors without changing unrelated globals", () => {
    const previous = new Map(
      DOM_GLOBAL_KEYS.map((key) =>
        [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
      ),
    );
    const unrelatedKey = Symbol("unrelated-router-test-global");
    const unrelatedGlobal = globalThis as typeof globalThis & Record<symbol, unknown>;
    unrelatedGlobal[unrelatedKey] = "preserved";

    const restore = installDom("https://example.com/");
    try {
      assertEquals(globalThis.navigator.userAgent.length > 0, true);
    } finally {
      restore();
    }

    try {
      for (const key of DOM_GLOBAL_KEYS) {
        assertEquals(Object.getOwnPropertyDescriptor(globalThis, key), previous.get(key));
      }
      assertEquals(unrelatedGlobal[unrelatedKey], "preserved");
    } finally {
      Reflect.deleteProperty(unrelatedGlobal, unrelatedKey);
    }
  });

  it("initializes route state from the full browser URL", () => {
    const restore = installDom("https://example.com/dashboard?tab=a#top");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });

      // deno-lint-ignore no-explicit-any
      assertEquals((router as any).currentPath, "/dashboard?tab=a#top");
    } finally {
      restore();
    }
  });

  it("soft path (shouldRevalidate=false) updates the URL and notifies, no page load", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const seen: RevalidateContext[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: (context) => {
          seen.push(context);
          return false;
        },
      });
      const loads = spyOnLoaders(router);

      let notifications = 0;
      getNavigationStore().subscribe(() => notifications++);

      await router.navigate("/dashboard?tab=activity");

      assertEquals(loads, []);
      assertEquals(notifications, 1);
      assertEquals(globalThis.location.search, "?tab=activity");
      assertEquals(getNavigationStore().getHref(), "/dashboard?tab=activity");
      assertEquals(
        seen,
        [{ currentHref: "/dashboard", nextHref: "/dashboard?tab=activity", sameRoute: true }],
        "shouldRevalidate must receive the current href, the next href, and the same-route flag",
      );
    } finally {
      restore();
    }
  });

  it("by default a same-route query change revalidates (refetches)", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      const loads = spyOnLoaders(router);

      // No `shouldRevalidate` configured — the default refetches so server data
      // keyed on the query is never shown stale.
      await router.navigate("/dashboard?tab=activity");

      assertEquals(loads, ["/dashboard?tab=activity"]);
      assertEquals(globalThis.location.search, "?tab=activity");
    } finally {
      restore();
    }
  });

  it("a route change runs a full page load (and notifies once)", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      const loads = spyOnLoaders(router);

      let notifications = 0;
      getNavigationStore().subscribe(() => notifications++);

      await router.navigate("/settings");

      assertEquals(loads, ["/settings"]);
      assertEquals(notifications, 1);
    } finally {
      restore();
    }
  });

  it("a route change refetches even when shouldRevalidate returns false", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const seen: RevalidateContext[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: (context) => {
          seen.push(context);
          return false;
        },
      });
      const loads = spyOnLoaders(router);

      await router.navigate("/settings");

      assertEquals(
        loads,
        ["/settings"],
        "a route change must refetch regardless of shouldRevalidate",
      );
      assertEquals(
        globalThis.location.pathname,
        "/settings",
        "the route change still updates the URL",
      );
      assertEquals(seen, [], "a route change never consults the revalidation policy");
    } finally {
      restore();
    }
  });

  it("hands scripted cached routes to the document loader without soft completion", async () => {
    const restore = installDom("https://example.com/current");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const navigated: string[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onNavigate: (url) => navigated.push(url),
      });
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.setCache("/scripted", {
        html: "<main>Scripted</main>",
        requiresFullDocumentNavigation: true,
      });
      const assigned: string[] = [];
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          origin: "https://example.com",
          pathname: "/current",
          search: "",
          hash: "",
          assign: (url: string) => assigned.push(url),
        },
      });

      await router.navigate("/scripted");

      assertEquals(assigned, ["/scripted"]);
      assertEquals(navigated, []);
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      else delete (globalThis as Record<string, unknown>).location;
      restore();
    }
  });

  it("opens a page with a hash once when the server sends only pages, and stays for a hash of the same page", async () => {
    const restore = installDom("https://example.com/current?a=1");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const completed: string[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onComplete: (url) => completed.push(url),
      });
      for (const path of ["/scripted#part", "/current?a=1#part", "/current?a=2#part", "#part"]) {
        // deno-lint-ignore no-explicit-any
        (router as any).pageLoader.setCache(path, { requiresFullDocumentNavigation: true });
      }
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.opensDocuments = true;
      const opened = watchDocumentLoads();
      const target = document.createElement("p");
      target.id = "part";
      let scrolls = 0;
      target.scrollIntoView = () => scrolls++;
      document.body.append(target);

      await router.navigate("/current?a=1#part");
      await router.navigate("#part");
      assertEquals([opened, completed, scrolls], [[], ["/current?a=1#part", "#part"], 2]);

      await router.navigate("/scripted#part");
      // The browser loads a document only if the address differs in more than the hash.
      assertEquals(opened, [
        "/current?a=1 -> https://example.com/scripted#part",
      ]);
      await router.navigate("/current?a=2#part");
      assertEquals(opened.slice(1), [
        "/current?a=1 -> https://example.com/current?a=2#part",
      ]);
      assertEquals([completed.length, scrolls], [2, 2]);
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      restore();
    }
  });

  it("opens a page with a hash that needs its own document", async () => {
    const restore = installDom("https://example.com/current?a=1");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      for (const path of ["/scripted#part", "/scripted", "/scripted?b=2#part"]) {
        // deno-lint-ignore no-explicit-any
        (router as any).pageLoader.setCache(path, { requiresFullDocumentNavigation: true });
      }
      const opened = watchDocumentLoads();
      await router.navigate("/scripted#part");
      // From the same address the browser would only look for the hash.
      assertEquals(opened, ["/current?a=1 -> https://example.com/scripted#part"]);
      assertEquals(history.length, 2);
      await router.navigate("/scripted");
      assertEquals(opened.slice(1), ["/scripted -> /scripted"]);
      // The caller left the address to the router.
      await router.navigate("/scripted?b=2#part", { history: "none" });
      assertEquals(opened.slice(2), ["/scripted -> /scripted?b=2#part"]);
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      restore();
    }
  });

  it("opens a relative address once, and stays when only the hash changes on the way back", async () => {
    const restore = installDom("https://example.com/docs/start");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      // deno-lint-ignore no-explicit-any
      const internals = router as any;
      internals.pageLoader.opensDocuments = true;
      for (const path of ["guide/x", "#", "/docs/start", "/slow#part", "/other"]) {
        internals.pageLoader.setCache(path, { requiresFullDocumentNavigation: true });
      }
      const opened = watchDocumentLoads();
      globalThis.scrollTo = () => {};
      const goBack = async (path: string) => {
        history.replaceState({}, "", path);
        internals.navigationHandlers.isPopStateNav = true;
        await router.navigate(path, { history: "none" });
      };

      await router.navigate("#");
      await goBack("/docs/start");
      assertEquals(opened, []);

      // A link to the shown page itself loads it, and so does going back from an error.
      await router.navigate("/docs/start");
      internals.showsError = true;
      await goBack("/docs/start");
      const reload = "/docs/start -> https://example.com/docs/start";
      assertEquals(opened.splice(0), [reload, reload]);

      const click = new Event("click");
      Object.defineProperty(globalThis, "event", { value: click, configurable: true });
      await router.navigate("guide/x");
      Reflect.deleteProperty(globalThis, "event");
      const sequence = router.navigationSequence;
      const isOpening = (url: string, event: unknown, since = sequence) =>
        router.isOpening(url, { event, sequence: since });
      assertEquals(isOpening("/docs/guide/x#part", click, sequence - 1), true);
      assertEquals(isOpening("/docs/start", click), false);
      // Another click, or a call of the page, may ask for the same address again.
      assertEquals(isOpening("/docs/guide/x", new Event("click")), false);
      assertEquals(isOpening("/docs/guide/x", undefined), false);
      // An earlier click has nothing to open any more.
      assertEquals(isOpening("/docs/start", new Event("click"), sequence - 1), true);
      assertEquals(opened.splice(0), ["/docs/guide/x -> https://example.com/docs/guide/x"]);

      // The page of the first click never came. Its entry has its address again.
      history.replaceState({}, "", "/docs/start");
      await router.navigate("/slow#part");
      assertEquals(globalThis.location.pathname, "/docs/start");
      const { replaceState } = history;
      const replaced: unknown[] = [];
      history.replaceState = (data, unused, url) => {
        replaced.push(url);
        replaceState.call(history, data, unused, url);
      };
      await router.navigate("/other");
      await router.navigate("/other");
      assertEquals(replaced, ["https://example.com/slow#part"]);

      // A link within the shown page leaves the entry of that page alone.
      history.replaceState({}, "", "/docs/start");
      await router.navigate("/slow#part");
      replaced.length = 0;
      await router.navigate("#");
      await router.navigate("/other");
      assertEquals(replaced, []);
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      restore();
    }
  });

  it("asks the server again for the shown page when it sends only pages", async () => {
    const restore = installDom("https://example.com/start");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      // deno-lint-ignore no-explicit-any
      const internals = router as any;
      internals.pageLoader.setCache("/start", { html: "<main>Start</main>" });
      const opened = watchDocumentLoads();
      const click = new Event("click");
      Object.defineProperty(globalThis, "event", { value: click, configurable: true });
      const isOpening = () => router.isOpening("/start", { event: click, sequence: 0 });

      // Not known yet: the stored page is shown, and the other router asks.
      await router.navigate("/start");
      assertEquals([opened.length, isOpening()], [0, false]);

      internals.pageLoader.opensDocuments = true;
      await router.navigate("/start");
      assertEquals(opened, ["/start -> https://example.com/start"]);
      assertEquals(isOpening(), true);
    } finally {
      Reflect.deleteProperty(globalThis, "event");
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      restore();
    }
  });

  it("asks again after a page that the visitor went forward to never opened", async () => {
    const restore = installDom("https://example.com/start");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      // deno-lint-ignore no-explicit-any
      const internals = router as any;
      internals.pageLoader.opensDocuments = true;
      internals.pageLoader.setCache("/start", { html: "<main>Start</main>" });
      internals.pageLoader.setCache("/empty", { html: "<main>Empty</main>" });
      const opened = watchDocumentLoads();

      globalThis.history.replaceState({}, "", "/empty");
      internals.navigationHandlers.isPopStateNav = true;
      await router.navigate("/empty", { history: "none" });
      globalThis.history.replaceState({}, "", "/start");
      await router.navigate("/start");
      assertEquals(opened, [
        "/empty -> https://example.com/empty",
        "/start -> https://example.com/start",
      ]);
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      restore();
    }
  });

  it("leaves a merged layout document through the document loader", async () => {
    const restore = installDom("https://example.com/current");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      const data = document.createElement("script");
      data.id = "veryfront-hydration-data";
      data.type = "application/json";
      data.textContent = JSON.stringify({ requiresFullDocumentNavigation: true });
      document.body.prepend(data);
      const navigated: string[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onNavigate: (url) => navigated.push(url),
      });
      router.init();
      // The destination itself is an ordinary page that a soft transition could render.
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.setCache("/plain", { html: "<main>Plain</main>" });
      const assigned: string[] = [];
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          origin: "https://example.com",
          pathname: "/current",
          search: "",
          hash: "",
          assign: (url: string) => assigned.push(url),
        },
      });

      await router.navigate("/plain");

      assertEquals(
        assigned,
        ["/plain"],
        "a soft transition would keep the layout's document state",
      );
      assertEquals(navigated, []);
      router.destroy();
    } finally {
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      else delete (globalThis as Record<string, unknown>).location;
      restore();
    }
  });

  it("hands scripted JSON routes to the document loader instead of the error page", async () => {
    const restore = installDom("https://example.com/current");
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    const originalFetch = globalThis.fetch;
    try {
      const errors: Error[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onError: (error) => errors.push(error),
      });
      // The test observes the navigation decision without mounting a React root.
      // deno-lint-ignore no-explicit-any
      (router as any).root = {};
      // A route-data payload whose fragment carries structured data — no server
      // layouts, so nothing upstream flags it as a document navigation.
      globalThis.fetch = ((input: URL | RequestInfo) =>
        Promise.resolve(
          String(input).startsWith("/_veryfront/data")
            ? Response.json({
              html:
                '<main>Post</main><script type="application/ld+json">{"@type":"Article"}</script>',
              frontmatter: {},
            })
            : new Response("Not Found", { status: 404 }),
        )) as typeof fetch;
      const assigned: string[] = [];
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          origin: "https://example.com",
          pathname: "/current",
          search: "",
          hash: "",
          assign: (url: string) => assigned.push(url),
        },
      });

      await router.navigate("/blog/post");

      assertEquals(assigned, ["/blog/post"]);
      assertEquals(errors, []);
      assertEquals(
        document.getElementById("root")?.innerHTML,
        "",
        "A scripted destination must not replace the route with an error page",
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      else delete (globalThis as Record<string, unknown>).location;
      restore();
    }
  });

  it("hands a response without an app root to the document loader", async () => {
    const restore = installDom("https://example.com/current");
    const restoreDOMParser = installJSDOMParser();
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    const originalFetch = globalThis.fetch;
    try {
      const errors: Error[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onError: (error) => errors.push(error),
      });
      // deno-lint-ignore no-explicit-any
      (router as any).root = {};
      document.getElementById("root")!.innerHTML = "Live app";
      // A proxy interstitial: a 200 that is a complete document but never
      // mounts the app, so it has no route content the router can commit.
      const interstitial = `<!doctype html><html><head><title>Just a moment</title></head><body>
          <div class="interstitial"><h1>Checking your browser</h1></div>
        </body></html>`;
      globalThis.fetch = ((input: URL | RequestInfo) =>
        Promise.resolve(
          String(input).startsWith("/_veryfront/data")
            ? new Response("Not Found", { status: 404 })
            : new Response(interstitial, { headers: { "content-type": "text/html" } }),
        )) as typeof fetch;
      const assigned: string[] = [];
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          origin: "https://example.com",
          pathname: "/current",
          search: "",
          hash: "",
          assign: (url: string) => assigned.push(url),
        },
      });

      await router.navigate("/gated");

      // Without the handoff the router completes the navigation: the URL
      // advances to /gated while the previous page stays mounted, and the
      // interstitial's own scripts never run.
      assertEquals(assigned, ["/gated"]);
      assertEquals(errors, []);
      assertEquals(document.getElementById("root")?.innerHTML, "Live app");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
      else delete (globalThis as Record<string, unknown>).location;
      restoreDOMParser();
      restore();
    }
  });

  it("a popstate (history: none) soft query change updates without a load", async () => {
    const restore = installDom("https://example.com/dashboard?tab=a");
    try {
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: () => false,
      });
      const loads = spyOnLoaders(router);

      let notifications = 0;
      getNavigationStore().subscribe(() => notifications++);

      // Mirrors how the popstate handler calls navigate: history left untouched.
      await router.navigate("/dashboard?tab=b", { history: "none" });

      assertEquals(loads, []);
      assertEquals(notifications, 1);
      // `history: "none"` must not push a new entry — the URL was set by the back/forward.
      assertEquals(globalThis.location.search, "?tab=a");
    } finally {
      restore();
    }
  });

  it("replace mode swaps the current history entry", async () => {
    const restore = installDom("https://example.com/dashboard?tab=a");
    try {
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: () => false,
      });
      spyOnLoaders(router);

      const before = globalThis.history.length;

      await router.navigate("/dashboard?tab=b", { history: "replace" });

      assertEquals(globalThis.location.search, "?tab=b", "replace updates the URL");
      assertEquals(globalThis.history.length, before, "replace must not add a history entry");

      await router.navigate("/dashboard?tab=c");

      assertEquals(globalThis.location.search, "?tab=c", "the default push updates the URL");
      assertEquals(
        globalThis.history.length,
        before + 1,
        "the default push adds a history entry",
      );
    } finally {
      restore();
    }
  });

  it("accepts the deprecated boolean history arg (false = no history change)", async () => {
    const restore = installDom("https://example.com/dashboard?tab=a");
    try {
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: () => false,
      });
      spyOnLoaders(router);

      const before = globalThis.history.length;

      // Legacy call shape `navigate(url, false)` maps to `{ history: "none" }`.
      await router.navigate("/dashboard?tab=b", false);

      assertEquals(globalThis.location.search, "?tab=a");
      assertEquals(globalThis.history.length, before, "legacy `false` records no history entry");

      // Legacy call shape `navigate(url, true)` maps to `{ history: "push" }`.
      await router.navigate("/dashboard?tab=c", true);

      assertEquals(globalThis.location.search, "?tab=c", "legacy `true` pushes the new URL");
      assertEquals(
        globalThis.history.length,
        before + 1,
        "legacy `true` records a history entry",
      );
    } finally {
      restore();
    }
  });

  it("getHref includes the hash and keeps it out of the query", async () => {
    const restore = installDom("https://example.com/docs");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      spyOnLoaders(router);

      await router.navigate("/docs?tab=api#install");

      // The snapshot is the full location — pathname + search + hash — so a
      // hash-only change is observable rather than silently swallowed.
      assertEquals(getNavigationStore().getHref(), "/docs?tab=api#install");
      assertEquals(globalThis.location.hash, "#install");
    } finally {
      restore();
    }
  });

  it("unsubscribe stops further notifications", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      spyOnLoaders(router);

      let notifications = 0;
      const unsubscribe = getNavigationStore().subscribe(() => notifications++);
      await router.navigate("/dashboard?a=1");
      unsubscribe();
      await router.navigate("/dashboard?a=2");

      assertEquals(notifications, 1);
    } finally {
      restore();
    }
  });

  it("ignores a stale navigation that resolves after a newer one", async () => {
    const restore = installDom("https://example.com/");
    try {
      const completed: string[] = [];
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        onComplete: (url) => completed.push(url),
      });
      const first = Promise.withResolvers<RouteData>();
      const second = Promise.withResolvers<RouteData>();
      // deno-lint-ignore no-explicit-any
      const pageLoader = (router as any).pageLoader;
      pageLoader.loadPage = (path: string) => path === "/first" ? first.promise : second.promise;

      const firstNavigation = router.navigate("/first");
      const secondNavigation = router.navigate("/second");

      second.resolve({ html: "second" });
      await secondNavigation;
      first.resolve({ html: "first" });
      await firstNavigation;

      // deno-lint-ignore no-explicit-any
      assertEquals((router as any).currentPath, "/second");
      assertEquals(globalThis.location.pathname, "/second");
      assertEquals(completed, ["/second"]);
    } finally {
      restore();
    }
  });

  it("clears a stale loading state when the newer navigation is cached", async () => {
    const restore = installDom("https://example.com/");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      const first = Promise.withResolvers<RouteData>();
      const loadingStates: boolean[] = [];
      // deno-lint-ignore no-explicit-any
      const pageLoader = (router as any).pageLoader;
      pageLoader.loadPage = () => first.promise;
      pageLoader.setCache("/cached", { html: "cached" });
      // deno-lint-ignore no-explicit-any
      (router as any).pageTransition.setLoadingState = (loading: boolean) => {
        loadingStates.push(loading);
      };

      const staleNavigation = router.navigate("/slow");
      await router.navigate("/cached");

      assertEquals(loadingStates.at(-1), false);

      first.resolve({ html: "slow" });
      await staleNavigation;
    } finally {
      restore();
    }
  });

  it("clears a stale loading state when the newer navigation is soft", async () => {
    const restore = installDom("https://example.com/dashboard");
    try {
      const router = new VeryfrontRouter({
        baseUrl: "https://example.com",
        shouldRevalidate: () => false,
      });
      const first = Promise.withResolvers<RouteData>();
      const loadingStates: boolean[] = [];
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.loadPage = () => first.promise;
      // deno-lint-ignore no-explicit-any
      (router as any).pageTransition.setLoadingState = (loading: boolean) => {
        loadingStates.push(loading);
      };

      const staleNavigation = router.navigate("/slow");
      await router.navigate("/dashboard?tab=activity");

      assertEquals(loadingStates.at(-1), false);

      first.resolve({ html: "slow" });
      await staleNavigation;
    } finally {
      restore();
    }
  });

  it("clears an in-flight loading state when destroyed", async () => {
    const restore = installDom("https://example.com/");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      const first = Promise.withResolvers<RouteData>();
      const loadingStates: boolean[] = [];
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.loadPage = () => first.promise;
      // deno-lint-ignore no-explicit-any
      (router as any).pageTransition.setLoadingState = (loading: boolean) => {
        loadingStates.push(loading);
      };

      const staleNavigation = router.navigate("/slow");
      router.destroy();

      assertEquals(loadingStates.at(-1), false);

      first.resolve({ html: "slow" });
      await staleNavigation;
    } finally {
      restore();
    }
  });

  it("restores popstate scroll for the target route", async () => {
    const restore = installDom("https://example.com/from");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      let restoredScrollY: number | undefined;
      // The test observes the transition call without mounting a real React root.
      // deno-lint-ignore no-explicit-any
      (router as any).root = {};
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.loadPage = () => Promise.resolve({ html: "target" });
      // deno-lint-ignore no-explicit-any
      (router as any).navigationHandlers.isPopStateNav = true;
      // deno-lint-ignore no-explicit-any
      (router as any).navigationHandlers.scrollPositions.set("/target", 321);
      let receivedIsPopState: boolean | undefined;
      // deno-lint-ignore no-explicit-any
      (router as any).pageTransition.updatePage = (
        _data: RouteData,
        isPopState: boolean,
        scrollY: number,
      ) => {
        receivedIsPopState = isPopState;
        restoredScrollY = scrollY;
      };

      await router.navigate("/target", { history: "none" });

      assertEquals(restoredScrollY, 321, "the stored offset for /target is passed through");
      assertEquals(
        receivedIsPopState,
        true,
        "popstate navigations restore the saved scroll offset",
      );
    } finally {
      restore();
    }
  });

  it("scrolls a forward navigation to the top instead of a saved offset", async () => {
    const restore = installDom("https://example.com/from");
    try {
      const router = new VeryfrontRouter({ baseUrl: "https://example.com" });
      let receivedIsPopState: boolean | undefined;
      let receivedScrollY: number | undefined;
      // The test observes the transition call without mounting a real React root.
      // deno-lint-ignore no-explicit-any
      (router as any).root = {};
      // deno-lint-ignore no-explicit-any
      (router as any).pageLoader.loadPage = () => Promise.resolve({ html: "target" });
      // deno-lint-ignore no-explicit-any
      (router as any).pageTransition.updatePage = (
        _data: RouteData,
        isPopState: boolean,
        scrollY: number,
      ) => {
        receivedIsPopState = isPopState;
        receivedScrollY = scrollY;
      };

      await router.navigate("/unvisited");

      assertEquals(receivedIsPopState, false, "forward navigations scroll to top");
      assertEquals(receivedScrollY, 0, "an unvisited path has no stored scroll offset");
    } finally {
      restore();
    }
  });
});

describe("built router ownership", () => {
  it("leaves boot and the navigator to the active hydration router", async () => {
    const restore = installDom("https://example.com/");
    const globals = globalThis as unknown as {
      __veryfrontRouter?: unknown;
      veryFrontRouter?: unknown;
    };
    try {
      globals.__veryfrontRouter = {};
      const calls: string[] = [];
      getNavigationStore().setNavigator(async (href) => {
        calls.push(href);
      });
      assertEquals(boot(), null);
      const router = new VeryfrontRouter();
      await getNavigationStore().navigate("/about");
      assertEquals(calls, ["/about"]);
      router.destroy();
    } finally {
      delete globals.__veryfrontRouter;
      delete globals.veryFrontRouter;
      restore();
    }
  });

  it("does not attach a deferred built router after hydration takes ownership", () => {
    const restore = installDom("https://example.com/");
    const globals = globalThis as unknown as { __veryfrontRouter?: unknown };
    const router = new VeryfrontRouter();
    try {
      globals.__veryfrontRouter = {};
      router.init();
      // deno-lint-ignore no-explicit-any
      assertEquals((router as any).root, null);
    } finally {
      router.destroy();
      delete globals.__veryfrontRouter;
      restore();
    }
  });

  it("caches initial rendered HTML for a return through history", async () => {
    const restore = installDom("https://example.com/");
    const router = new VeryfrontRouter();
    try {
      document.getElementById("root")!.innerHTML = "<h1>Home</h1>";
      const data = document.createElement("script");
      data.setAttribute("data-veryfront-page", "");
      data.textContent = "{}";
      document.body.append(data);
      router.init();
      const rendered: unknown[] = [];
      // deno-lint-ignore no-explicit-any
      const internal = router as any;
      internal.pageTransition.updatePage = (data: RouteData) => rendered.push(data.html);
      internal.pageLoader.setCache("/about", { html: "<h1>About</h1>" });
      await router.navigate("/about");
      await router.navigate("/", { history: "none" });
      assertEquals(rendered, ["<h1>About</h1>", "<h1>Home</h1>"]);
    } finally {
      router.destroy();
      restore();
    }
  });
});
