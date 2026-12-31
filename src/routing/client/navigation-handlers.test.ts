import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { delay, waitFor } from "#veryfront/testing/deno-compat.ts";
import { scaleMs } from "#veryfront/testing/timing.ts";
import { NavigationHandlers } from "./navigation-handlers.ts";
import type { NavigationCallbacks } from "./navigation-handlers.ts";
import {
  createMockAnchor,
  createMockElement,
  setupNavigationHandlerMocks,
} from "./navigation-handlers.test-helpers.ts";

describe("NavigationHandlers", () => {
  describe("Constructor", () => {
    it("should create NavigationHandlers with default prefetch delay", () => {
      const handlers = new NavigationHandlers();
      assertExists(handlers, "NavigationHandlers instance should be created");
    });

    it("should create NavigationHandlers with custom prefetch delay", () => {
      const handlers = new NavigationHandlers(scaleMs(500));
      assertExists(handlers, "NavigationHandlers with custom delay should be created");
    });

    it("should create NavigationHandlers with prefetch options", () => {
      const handlers = new NavigationHandlers(scaleMs(100), { hover: true, viewport: true });
      assertExists(handlers, "NavigationHandlers with prefetch options should be created");
    });
  });

  describe("createClickHandler", () => {
    it("should handle click on internal link", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigatedUrl = "";
        const callbacks: NavigationCallbacks = {
          onNavigate(url: string) {
            navigatedUrl = url;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const anchor = createMockAnchor("/about");
        const event = {
          target: anchor,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigatedUrl, "/about", "Should navigate to internal link URL");
      } finally {
        mocks.cleanup();
      }
    });

    it("should prevent default behavior on internal link click", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        const callbacks: NavigationCallbacks = {
          onNavigate: () => Promise.resolve(),
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        let preventDefaultCalled = false;
        const anchor = createMockAnchor("/about");
        const event = {
          target: anchor,
          preventDefault() {
            preventDefaultCalled = true;
          },
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(preventDefaultCalled, true, "Should prevent default link behavior");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore click on external link", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const anchor = createMockAnchor("https://external.com/page");
        const event = {
          target: anchor,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigationCalled, false, "Should not navigate for external links");
      } finally {
        mocks.cleanup();
      }
    });

    it("leaves a click with a modifier key to the browser", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
          let isPrevented = false;
          clickHandler({
            target: createMockAnchor("/page"),
            preventDefault() {
              isPrevented = true;
            },
            [key]: true,
          } as unknown as MouseEvent);
          assertEquals([navigationCalled, isPrevented], [false, false], key);
        }
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore click on link with target=_blank", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const anchor = createMockAnchor("/page", { target: "_blank" });
        const event = {
          target: anchor,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigationCalled, false, "Should not navigate for links with target=_blank");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore click on download link", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const anchor = createMockAnchor("/file.pdf", { download: "file.pdf" });
        const event = {
          target: anchor,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigationCalled, false, "Should not navigate for download links");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore click on hash link", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const anchor = createMockAnchor("#section");
        const event = {
          target: anchor,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigationCalled, false, "Should not navigate for hash links");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore click on non-anchor element", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        let navigationCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate() {
            navigationCalled = true;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const clickHandler = handlers.createClickHandler(callbacks);

        const div = createMockElement("div");
        const event = {
          target: div,
          preventDefault() {},
        } as unknown as MouseEvent;

        clickHandler(event);

        assertEquals(navigationCalled, false, "Should not navigate for non-anchor elements");
      } finally {
        mocks.cleanup();
      }
    });
  });

  describe("createPopStateHandler", () => {
    it("should handle browser back/forward navigation", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        mocks.mockLocation.pathname = "/new-page";

        const handlers = new NavigationHandlers();

        let navigatedUrl = "";
        const callbacks: NavigationCallbacks = {
          onNavigate(url: string) {
            navigatedUrl = url;
            return Promise.resolve();
          },
          onPrefetch() {},
        };

        const popStateHandler = handlers.createPopStateHandler(callbacks);

        popStateHandler({} as PopStateEvent);

        assertEquals(navigatedUrl, "/new-page", "Should navigate to current pathname");
      } finally {
        mocks.cleanup();
      }
    });

    it("preserves the query and hash selected by browser history", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        mocks.mockLocation.pathname = "/results";
        mocks.mockLocation.search = "?page=2";
        mocks.mockLocation.hash = "#details";
        const handlers = new NavigationHandlers();
        let navigatedUrl = "";
        const popStateHandler = handlers.createPopStateHandler({
          onNavigate(url: string) {
            navigatedUrl = url;
            return Promise.resolve();
          },
          onPrefetch() {},
        });

        popStateHandler({} as PopStateEvent);

        assertEquals(navigatedUrl, "/results?page=2#details");
      } finally {
        mocks.cleanup();
      }
    });

    it("should set popstate navigation flag", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        const callbacks: NavigationCallbacks = {
          onNavigate: () => Promise.resolve(),
          onPrefetch() {},
        };

        const popStateHandler = handlers.createPopStateHandler(callbacks);

        assertEquals(handlers.isPopState(), false, "PopState flag should be false initially");

        popStateHandler({} as PopStateEvent);

        assertEquals(
          handlers.isPopState(),
          true,
          "PopState flag should be true after popstate event",
        );
      } finally {
        mocks.cleanup();
      }
    });
  });

  describe("createMouseOverHandler", () => {
    it("should prefetch link on mouseover when hover is enabled", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchedUrl = "";
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch(url: string) {
            prefetchedUrl = url;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page");
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await waitFor(() => prefetchedUrl === "/page", {
          message: "Should prefetch link after delay",
        });

        assertEquals(prefetchedUrl, "/page", "Should prefetch link after delay");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore mouseover on non-anchor element", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCalled = true;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const div = createMockElement("div");
        const event = { target: div } as unknown as MouseEvent;

        mouseOverHandler(event);

        await delay(100);

        assertEquals(prefetchCalled, false, "Should not prefetch for non-anchor elements");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore mouseover on external link", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCalled = true;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        for (const href of ["https://external.com/page", "tel:+123", "mailto:a@example.com"]) {
          mouseOverHandler({ target: createMockAnchor(href) } as unknown as MouseEvent);
        }

        await delay(100);

        assertEquals(prefetchCalled, false, "Should not prefetch external links");
      } finally {
        mocks.cleanup();
      }
    });

    it("should ignore mouseover on hash link", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCalled = true;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("#section");
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await delay(100);

        assertEquals(prefetchCalled, false, "Should not prefetch hash links");
      } finally {
        mocks.cleanup();
      }
    });

    it("should respect data-prefetch=false attribute", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchCalled = false;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCalled = true;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page", { "data-prefetch": "false" });
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await delay(100);

        assertEquals(prefetchCalled, false, "Should not prefetch when data-prefetch=false");
      } finally {
        mocks.cleanup();
      }
    });

    it("should prefetch when data-prefetch=true even if hover is disabled", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: false });

        let prefetchedUrl = "";
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch(url: string) {
            prefetchedUrl = url;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page", { "data-prefetch": "true" });
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await delay(100);

        assertEquals(prefetchedUrl, "/page", "Should prefetch when data-prefetch=true");
      } finally {
        mocks.cleanup();
      }
    });

    it("should not prefetch same URL multiple times concurrently", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(100), { hover: true });

        let prefetchCount = 0;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCount++;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page");
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);
        mouseOverHandler(event);
        mouseOverHandler(event);

        await waitFor(() => prefetchCount === 1, {
          message: "concurrent hovers on one href prefetch exactly once",
        });

        await delay(100);

        assertEquals(prefetchCount, 1, "no second prefetch fires after the queued one settles");
      } finally {
        mocks.cleanup();
      }
    });

    it("should remove URL from queue after prefetch", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        let prefetchCount = 0;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCount++;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page");
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await waitFor(() => prefetchCount === 1, {
          message: "the first hover prefetches once",
        });

        mouseOverHandler(event);

        await waitFor(() => prefetchCount === 2, {
          message: "Should allow prefetch again after removal from queue",
        });

        assertEquals(prefetchCount, 2, "Should allow prefetch again after removal from queue");
      } finally {
        mocks.cleanup();
      }
    });
  });

  describe("Scroll Position Management", () => {
    it("should save scroll position for a path", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        mocks.setScrollY(300);

        const handlers = new NavigationHandlers();

        handlers.saveScrollPosition("/page1");

        assertEquals(handlers.getScrollPosition("/page1"), 300, "Should save scroll position");
      } finally {
        mocks.cleanup();
      }
    });

    it("should retrieve saved scroll position", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        mocks.setScrollY(500);

        const handlers = new NavigationHandlers();

        handlers.saveScrollPosition("/page2");
        mocks.setScrollY(0);

        const savedPosition = handlers.getScrollPosition("/page2");

        assertEquals(savedPosition, 500, "Should retrieve previously saved scroll position");
      } finally {
        mocks.cleanup();
      }
    });

    it("should return 0 for unknown path", () => {
      const handlers = new NavigationHandlers();
      assertEquals(
        handlers.getScrollPosition("/unknown-page"),
        0,
        "Should return 0 for paths without saved position",
      );
    });

    it("should save multiple scroll positions", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        mocks.setScrollY(100);
        handlers.saveScrollPosition("/page1");

        mocks.setScrollY(200);
        handlers.saveScrollPosition("/page2");

        mocks.setScrollY(300);
        handlers.saveScrollPosition("/page3");

        assertEquals(handlers.getScrollPosition("/page1"), 100, "first path keeps its position");
        assertEquals(handlers.getScrollPosition("/page2"), 200, "second path keeps its position");
        assertEquals(handlers.getScrollPosition("/page3"), 300, "third path keeps its position");
      } finally {
        mocks.cleanup();
      }
    });

    it("should handle scroll save errors gracefully", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        mocks.setScrollY(250);
        handlers.saveScrollPosition("/page");
        assertEquals(
          handlers.getScrollPosition("/page"),
          250,
          "baseline scroll position is recorded",
        );

        delete (globalThis as any).scrollY;
        handlers.saveScrollPosition("/page");
        assertEquals(
          handlers.getScrollPosition("/page"),
          0,
          "a missing scrollY must overwrite the stored position with 0",
        );
      } finally {
        mocks.cleanup();
      }
    });

    it("should keep recording scroll positions after a throwing scrollY", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        Object.defineProperty(globalThis, "scrollY", {
          get() {
            throw new Error("scrollY unavailable");
          },
          configurable: true,
        });

        handlers.saveScrollPosition("/page1");
        assertEquals(
          handlers.getScrollPosition("/page1"),
          0,
          "a throwing scrollY must not escape saveScrollPosition",
        );

        Object.defineProperty(globalThis, "scrollY", {
          value: 120,
          writable: true,
          configurable: true,
        });
        handlers.saveScrollPosition("/page2");
        assertEquals(
          handlers.getScrollPosition("/page2"),
          120,
          "a later valid scrollY is still recorded",
        );
      } finally {
        mocks.cleanup();
      }
    });

    it("should evict the oldest scroll position once the cap is reached", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        for (let i = 0; i <= 100; i++) {
          mocks.setScrollY(1000 + i);
          handlers.saveScrollPosition(`/p${i}`);
        }

        assertEquals(
          handlers.getScrollPosition("/p0"),
          0,
          "the oldest path is evicted once the cap is reached",
        );
        assertEquals(
          handlers.getScrollPosition("/p1"),
          1001,
          "entries within the cap are retained",
        );
        assertEquals(
          handlers.getScrollPosition("/p100"),
          1100,
          "the newest path is stored",
        );
      } finally {
        mocks.cleanup();
      }
    });

    it("should update scroll position when saving same path again", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        mocks.setScrollY(100);
        handlers.saveScrollPosition("/page");

        mocks.setScrollY(500);
        handlers.saveScrollPosition("/page");

        assertEquals(
          handlers.getScrollPosition("/page"),
          500,
          "Should update scroll position for same path",
        );
      } finally {
        mocks.cleanup();
      }
    });
  });

  describe("PopState Flag Management", () => {
    it("should return false initially", () => {
      const handlers = new NavigationHandlers();
      assertEquals(handlers.isPopState(), false, "PopState flag should be false initially");
    });

    it("should clear popstate flag", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers();

        const callbacks: NavigationCallbacks = {
          onNavigate: () => Promise.resolve(),
          onPrefetch() {},
        };

        const popStateHandler = handlers.createPopStateHandler(callbacks);

        popStateHandler({} as PopStateEvent);
        assertEquals(handlers.isPopState(), true);

        handlers.clearPopStateFlag();
        assertEquals(handlers.isPopState(), false, "Should clear popstate flag");
      } finally {
        mocks.cleanup();
      }
    });
  });

  describe("Clear", () => {
    it("should clear all state", () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(50), { hover: true });

        const callbacks: NavigationCallbacks = {
          onNavigate: () => Promise.resolve(),
          onPrefetch() {},
        };

        mocks.setScrollY(300);
        handlers.saveScrollPosition("/page1");

        const popStateHandler = handlers.createPopStateHandler(callbacks);
        popStateHandler({} as PopStateEvent);

        handlers.clear();

        assertEquals(handlers.isPopState(), false, "PopState flag should be cleared");
        assertEquals(handlers.getScrollPosition("/page1"), 0, "Scroll positions should be cleared");
      } finally {
        mocks.cleanup();
      }
    });

    it("should clear prefetch queue", async () => {
      const mocks = setupNavigationHandlerMocks();
      try {
        const handlers = new NavigationHandlers(scaleMs(100), { hover: true });

        let prefetchCount = 0;
        const callbacks: NavigationCallbacks = {
          onNavigate: async () => {},
          onPrefetch() {
            prefetchCount++;
          },
        };

        const mouseOverHandler = handlers.createMouseOverHandler(callbacks);

        const anchor = createMockAnchor("/page");
        const event = { target: anchor } as unknown as MouseEvent;

        mouseOverHandler(event);

        await delay(50);
        handlers.clear();

        await delay(150);

        assertEquals(prefetchCount, 0, "clear() must cancel pending prefetch timers");
        assertEquals(handlers.isPopState(), false, "Should reset state after clear");

        mouseOverHandler(event);

        await waitFor(() => prefetchCount === 1, {
          message:
            "clear() must also empty the prefetch queue so the same href can be prefetched again",
        });
      } finally {
        mocks.cleanup();
      }
    });
  });
});
