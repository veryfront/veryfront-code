import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type ComponentDomOptions, installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";
import { Floating } from "./floating.tsx";

const DOM_OPTIONS: ComponentDomOptions = {
  windowGlobals: ["self", "KeyboardEvent", "innerWidth", "innerHeight"],
  windowBound: ["addEventListener", "removeEventListener"],
};

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for floating surface");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface SurfaceCase {
  name: string;
  render: (surfaceId: string) => React.ReactElement;
}

const surfaceCases: SurfaceCase[] = [
  {
    name: "Select",
    render: (surfaceId) => (
      <Select defaultOpen defaultValue="one">
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent data-floating-surface={surfaceId}>
          <SelectItem value="one">One</SelectItem>
        </SelectContent>
      </Select>
    ),
  },
  {
    name: "Popover",
    render: (surfaceId) => (
      <Popover defaultOpen>
        <PopoverTrigger>Open popover</PopoverTrigger>
        <PopoverContent data-floating-surface={surfaceId}>Popover content</PopoverContent>
      </Popover>
    ),
  },
  {
    name: "DropdownMenu",
    render: (surfaceId) => (
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
        <DropdownMenuContent data-floating-surface={surfaceId}>Menu content</DropdownMenuContent>
      </DropdownMenu>
    ),
  },
];

/**
 * Wait for the Escape dismissal layer to be registered.
 *
 * `Floating` registers its dismissable layer from a passive effect, so the
 * surface is committed one tick before the document listener exists. A keydown
 * is one-shot, so an Escape dispatched in that window is dropped for good and
 * the surface never closes. Yield the macrotask React's scheduler queued at
 * commit time first.
 */
function escapeLayerRegistered(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A rect as a plain object: `DOMRect` is not a global in every runtime the suite runs on. */
function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    toJSON: () => ({}),
  };
}

describe("Floating SSR and hydration", () => {
  for (const surfaceCase of surfaceCases) {
    it(`keeps default-open ${surfaceCase.name} deterministic and portals after hydration`, async () => {
      const surfaceId = surfaceCase.name.toLowerCase();
      const tree = (
        <div data-vf-ui="" data-floating-scope="">
          {surfaceCase.render(surfaceId)}
        </div>
      );

      const serverMarkup = renderToString(tree);
      assertStringIncludes(serverMarkup, 'aria-expanded="true"');
      assertEquals(serverMarkup.includes(`data-floating-surface="${surfaceId}"`), false);

      const dom = new JSDOM(
        `<!doctype html><html><body><div id="root">${serverMarkup}</div></body></html>`,
        { pretendToBeVisual: true, url: "https://example.com/" },
      );
      const restore = installComponentDom(dom, DOM_OPTIONS);
      let root: ReturnType<typeof hydrateRoot> | undefined;

      try {
        const rootElement = document.getElementById("root");
        const scope = document.querySelector<HTMLElement>("[data-floating-scope]");
        assert(rootElement);
        assert(scope);
        const recoverableErrors: unknown[] = [];

        root = hydrateRoot(rootElement, tree, {
          onRecoverableError: (error) => recoverableErrors.push(error),
        });

        await waitFor(() =>
          document.querySelector(`[data-floating-surface="${surfaceId}"]`) !== null
        );
        const surface = document.querySelector<HTMLElement>(
          `[data-floating-surface="${surfaceId}"]`,
        );
        assert(surface);
        assert(
          surface.parentElement === scope,
          `${surfaceCase.name} should portal into the nearest UI scope`,
        );
        assertEquals(recoverableErrors, []);

        await unmountReactRoot(root);
        root = undefined;
        await waitFor(() =>
          document.querySelector(`[data-floating-surface="${surfaceId}"]`) === null
        );
      } finally {
        if (root) await unmountReactRoot(root);
        restore();
      }
    });
  }

  it("falls back to document.body when no UI scope exists", async () => {
    const tree = (
      <Popover defaultOpen>
        <PopoverTrigger>Open popover</PopoverTrigger>
        <PopoverContent data-floating-surface="body">
          Body portal content
        </PopoverContent>
      </Popover>
    );
    const serverMarkup = renderToString(tree);
    assertEquals(serverMarkup.includes('data-floating-surface="body"'), false);

    const dom = new JSDOM(
      `<!doctype html><html><body><div id="root">${serverMarkup}</div></body></html>`,
      { pretendToBeVisual: true, url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);
    let root: ReturnType<typeof hydrateRoot> | undefined;

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement);
      const recoverableErrors: unknown[] = [];

      root = hydrateRoot(rootElement, tree, {
        onRecoverableError: (error) => recoverableErrors.push(error),
      });

      await waitFor(() => document.querySelector('[data-floating-surface="body"]') !== null);
      const surface = document.querySelector<HTMLElement>(
        '[data-floating-surface="body"]',
      );
      assert(surface);
      assert(surface.parentElement === document.body);
      assertEquals(rootElement.contains(surface), false);
      assertEquals(recoverableErrors, []);
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });

  it("hydrates against the slotted trigger geometry and restores focus to its composed ref", async () => {
    const triggerRef = React.createRef<HTMLButtonElement>();
    const tree = (
      <div data-vf-ui="" data-floating-scope="">
        <Popover defaultOpen>
          <PopoverTrigger asChild>
            <button ref={triggerRef} data-hydrated-trigger="" type="button">
              Open popover
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" data-floating-surface="geometry">
            <button data-floating-focus="" type="button">Inside</button>
          </PopoverContent>
        </Popover>
      </div>
    );
    const serverMarkup = renderToString(tree);
    assertEquals(serverMarkup.includes('data-floating-surface="geometry"'), false);

    const dom = new JSDOM(
      `<!doctype html><html><body><div id="root">${serverMarkup}</div></body></html>`,
      { pretendToBeVisual: true, url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);
    let root: ReturnType<typeof hydrateRoot> | undefined;

    try {
      const rootElement = document.getElementById("root");
      const trigger = document.querySelector<HTMLButtonElement>("[data-hydrated-trigger]");
      assert(rootElement && trigger);
      const anchorRect: DOMRect = {
        bottom: 50,
        height: 30,
        left: 100,
        right: 140,
        top: 20,
        width: 40,
        x: 100,
        y: 20,
        toJSON: () => ({}),
      };
      Object.defineProperty(trigger, "getBoundingClientRect", {
        configurable: true,
        value: () => anchorRect,
      });
      const recoverableErrors: unknown[] = [];

      root = hydrateRoot(rootElement, tree, {
        onRecoverableError: (error) => recoverableErrors.push(error),
      });

      await waitFor(() => {
        const surface = document.querySelector<HTMLElement>(
          '[data-floating-surface="geometry"]',
        );
        return surface?.style.visibility === "visible";
      });
      const surface = document.querySelector<HTMLElement>(
        '[data-floating-surface="geometry"]',
      );
      const inside = document.querySelector<HTMLButtonElement>("[data-floating-focus]");
      assert(surface && inside);
      assertEquals(triggerRef.current, trigger);
      assertEquals(surface.style.left, "100px");
      assertEquals(surface.style.top, "58px");
      assertEquals(recoverableErrors, []);

      inside.focus();
      assertEquals(document.activeElement, inside);
      await escapeLayerRegistered();
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
        }),
      );
      await waitFor(() => document.querySelector('[data-floating-surface="geometry"]') === null);
      await waitFor(() => document.activeElement === trigger);
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });

  it("rebinds positioning and dismissal when an open trigger is replaced", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { pretendToBeVisual: true, url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);
    const rootElement = document.getElementById("root");
    assert(rootElement);
    const root = createRoot(rootElement);
    let replaceTrigger = (): void => {
      throw new Error("replacement callback was not installed");
    };

    function ReanchoredPopover(): React.ReactElement {
      const [replacement, setReplacement] = React.useState(false);
      replaceTrigger = () => setReplacement(true);
      const triggerRef = React.useCallback(
        (element: HTMLButtonElement | null) => {
          if (!element) return;
          const left = replacement ? 200 : 10;
          Object.defineProperty(element, "getBoundingClientRect", {
            configurable: true,
            value: () => ({
              bottom: 50,
              height: 30,
              left,
              right: left + 40,
              top: 20,
              width: 40,
              x: left,
              y: 20,
              toJSON: () => ({}),
            }),
          });
        },
        [replacement],
      );
      return (
        <div data-vf-ui="">
          <Popover defaultOpen>
            <PopoverTrigger key={replacement ? "replacement" : "initial"} ref={triggerRef}>
              {replacement ? "Replacement" : "Initial"}
            </PopoverTrigger>
            <PopoverContent align="start" data-reanchored-surface="">
              Content
            </PopoverContent>
          </Popover>
        </div>
      );
    }

    try {
      flushSync(() => root.render(<ReanchoredPopover />));
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-reanchored-surface]")?.style.left === "10px"
      );

      flushSync(replaceTrigger);
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-reanchored-surface]")?.style.left === "200px"
      );
      const replacement = [...document.querySelectorAll("button")].find((button) =>
        button.textContent === "Replacement"
      );
      assert(replacement);
      replacement.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
      // The dismissal listener is a native (non-React) handler, so its setOpen
      // lands on a scheduler task: drain it before asserting the surface stayed.
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(
        document.querySelector("[data-reanchored-surface]"),
        "mousedown on the replacement trigger does not dismiss the surface",
      );

      // Negative control: an outside pointer still dismisses, which proves the
      // listener was rebound to the new anchor rather than left dead.
      document.body.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
      await waitFor(() => document.querySelector("[data-reanchored-surface]") === null);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("uses the anchor owner document for portals and dismissal listeners", async () => {
    const globalDom = new JSDOM(
      '<!doctype html><html><body><div id="global-root"></div></body></html>',
      { pretendToBeVisual: true, url: "https://global.example/" },
    );
    const ownerDom = new JSDOM(
      '<!doctype html><html><body><div id="owner-root"></div></body></html>',
      { pretendToBeVisual: true, url: "https://owner.example/" },
    );
    const restore = installComponentDom(globalDom, DOM_OPTIONS);
    const ownerRoot = ownerDom.window.document.getElementById("owner-root");
    assert(ownerRoot);
    const root = createRoot(ownerRoot);
    const reasons: string[] = [];

    function CrossDocumentFloating(): React.ReactElement {
      const anchorRef = React.useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = React.useState(true);
      return (
        <div data-vf-ui="" data-owner-scope="">
          <button ref={anchorRef} type="button">Owner trigger</button>
          <Floating
            anchorRef={anchorRef}
            open={open}
            onDismiss={(reason) => {
              reasons.push(reason);
              setOpen(false);
            }}
            data-owner-surface=""
          >
            Owner surface
          </Floating>
        </div>
      );
    }

    try {
      flushSync(() => root.render(<CrossDocumentFloating />));
      await waitFor(() => ownerDom.window.document.querySelector("[data-owner-surface]") !== null);
      const surface = ownerDom.window.document.querySelector<HTMLElement>(
        "[data-owner-surface]",
      );
      const scope = ownerDom.window.document.querySelector<HTMLElement>(
        "[data-owner-scope]",
      );
      assert(surface && scope);
      assertEquals(surface.parentElement, scope);
      assertEquals(globalDom.window.document.querySelector("[data-owner-surface]"), null);

      await escapeLayerRegistered();
      ownerDom.window.document.dispatchEvent(
        new ownerDom.window.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
        }),
      );
      await waitFor(() => ownerDom.window.document.querySelector("[data-owner-surface]") === null);
      assertEquals(reasons, ["escape"]);
    } finally {
      await unmountReactRoot(root);
      restore();
      ownerDom.window.close();
    }
  });
});

describe("Floating placement", () => {
  async function placeSurface(
    side: "top" | "bottom",
    surfaceHeight: number,
  ): Promise<HTMLElement> {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      pretendToBeVisual: true,
      url: "https://example.com/",
    });
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 600 });
    const restore = installComponentDom(dom, DOM_OPTIONS);
    const proto = dom.window.HTMLElement.prototype;
    Object.defineProperty(proto, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-placed") ? 320 : 0;
      },
    });
    Object.defineProperty(proto, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute("data-placed")) return 0;
        const room = Number.parseFloat(this.style.getPropertyValue("--floating-available-height"));
        return Number.isFinite(room) ? Math.min(surfaceHeight, room) : surfaceHeight;
      },
    });
    const rootElement = dom.window.document.getElementById("root");
    assert(rootElement);
    const root = createRoot(rootElement);

    function Placed(): React.ReactElement {
      const anchorRef = React.useRef<HTMLButtonElement | null>(null);
      const setAnchor = React.useCallback((node: HTMLButtonElement | null) => {
        anchorRef.current = node;
        if (node) node.getBoundingClientRect = () => rect(500, 300, 40, 16);
      }, []);
      return (
        <div data-vf-ui="">
          <button ref={setAnchor} type="button">Anchor</button>
          <Floating
            anchorRef={anchorRef}
            open
            side={side}
            align="center"
            onDismiss={() => {}}
            data-placed=""
          >
            Surface
          </Floating>
        </div>
      );
    }

    try {
      flushSync(() => root.render(<Placed />));
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-placed]")?.style.visibility === "visible"
      );
      const surface = document.querySelector<HTMLElement>("[data-placed]");
      assert(surface);
      return surface.cloneNode(true) as HTMLElement;
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  }

  it("opens on the preferred side, centred on the anchor, when the surface fits there", async () => {
    const surface = await placeSurface("top", 200);
    assertEquals(surface.dataset.side, "top");
    assertEquals(surface.style.top, "92px", "300 - 8 - 200");
    assertEquals(surface.style.left, "360px", "500 + 40 / 2 - 320 / 2");
  });

  it("flips to the other side when only that side has room", async () => {
    const surface = await placeSurface("bottom", 280);
    assertEquals(surface.dataset.side, "top", "280px fits the 284px above, not the 268px below");
    assertEquals(surface.style.top, "12px", "300 - 8 - 280");
  });

  it("measures grown content without its old cap, so it moves to the side that has room", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      pretendToBeVisual: true,
      url: "https://example.com/",
    });
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 600 });
    const restore = installComponentDom(dom, DOM_OPTIONS);
    let naturalHeight = 82;
    Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute("data-grows")) return 0;
        const room = Number.parseFloat(this.style.getPropertyValue("--floating-available-height"));
        return Number.isFinite(room) ? Math.min(naturalHeight, room) : naturalHeight;
      },
    });
    const rootElement = dom.window.document.getElementById("root");
    assert(rootElement);
    const root = createRoot(rootElement);

    function Grows({ text }: { text: string }): React.ReactElement {
      const anchorRef = React.useRef<HTMLButtonElement | null>(null);
      const setAnchor = React.useCallback((node: HTMLButtonElement | null) => {
        anchorRef.current = node;
        // 100-116: 84px above, 468px below.
        if (node) node.getBoundingClientRect = () => rect(500, 100, 40, 16);
      }, []);
      return (
        <div data-vf-ui="">
          <button ref={setAnchor} type="button">Anchor</button>
          <Floating anchorRef={anchorRef} open side="top" onDismiss={() => {}} data-grows="">
            {text}
          </Floating>
        </div>
      );
    }

    try {
      flushSync(() => root.render(<Grows text="A short passage" />));
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-grows]")?.dataset.side === "top"
      );
      // Let the follow-up frame of the first placement pass, so only the change below can re-place it.
      await new Promise((resolve) => setTimeout(resolve, 100));
      // New content behind an unchanged cap: the surface keeps its size, so only the content change can re-place it.
      naturalHeight = 360;
      flushSync(() => root.render(<Grows text="A passage long enough to need the room below" />));
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-grows]")?.dataset.side === "bottom"
      );
      const surface = document.querySelector<HTMLElement>("[data-grows]");
      assert(surface);
      assertEquals(surface.style.getPropertyValue("--floating-available-height"), "468px");
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("leaves a capped surface alone while the reader scrolls inside it, so its scroll position holds", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      pretendToBeVisual: true,
      url: "https://example.com/",
    });
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 600 });
    const restore = installComponentDom(dom, DOM_OPTIONS);
    let measurements = 0;
    Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute("data-scrolls")) return 0;
        measurements += 1;
        return 360;
      },
    });
    const rootElement = dom.window.document.getElementById("root");
    assert(rootElement);
    const root = createRoot(rootElement);

    function Scrolls(): React.ReactElement {
      const anchorRef = React.useRef<HTMLButtonElement | null>(null);
      const setAnchor = React.useCallback((node: HTMLButtonElement | null) => {
        anchorRef.current = node;
        if (node) node.getBoundingClientRect = () => rect(500, 300, 40, 16);
      }, []);
      return (
        <div data-vf-ui="">
          <button ref={setAnchor} type="button">Anchor</button>
          <Floating anchorRef={anchorRef} open side="top" onDismiss={() => {}} data-scrolls="">
            <blockquote>A passage taller than the room it has</blockquote>
          </Floating>
        </div>
      );
    }

    try {
      flushSync(() => root.render(<Scrolls />));
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-scrolls]")?.style.visibility === "visible"
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const surface = document.querySelector<HTMLElement>("[data-scrolls]");
      const passage = surface?.querySelector("blockquote");
      assert(surface && passage);
      let capLifted = false;
      const removeProperty = surface.style.removeProperty.bind(surface.style);
      surface.style.removeProperty = (name: string) => {
        if (name === "--floating-available-height") capLifted = true;
        return removeProperty(name);
      };
      const before = measurements;

      passage.dispatchEvent(new dom.window.Event("scroll"));
      assertEquals(measurements, before, "a scroll inside the surface does not move its anchor");
      assertEquals(capLifted, false, "the cap stays on, so the passage keeps its scroll offset");

      dom.window.document.dispatchEvent(new dom.window.Event("scroll"));
      assert(measurements > before, "a page scroll still re-places the surface");
      assertEquals(capLifted, false, "re-placing on a page scroll keeps the cap on");
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("caps a surface that fits neither side to the roomier one, measured at its natural height", async () => {
    const surface = await placeSurface("bottom", 360);
    assertEquals(surface.dataset.side, "top", "284px above beats 268px below");
    assertEquals(surface.style.getPropertyValue("--floating-available-height"), "284px");
    assertEquals(surface.style.top, "8px", "300 - 8 - 284");
  });
});
