import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { type ComponentDomOptions, installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { registerDismissableLayer } from "../../../ui/dismissable-layer.ts";
import { InlineCitation } from "./inline-citation.tsx";

const DOM_OPTIONS: ComponentDomOptions = {
  windowGlobals: ["self", "innerWidth", "innerHeight"],
};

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

describe("InlineCitation", () => {
  it("exposes the trigger and hover card as compound parts", async () => {
    assert(typeof InlineCitation.Trigger === "function");
    assert(typeof InlineCitation.Card === "function");

    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            source={{ title: "Veryfront runs", url: "/runs" }}
          >
            <InlineCitation.Trigger className="vf-citation-trigger" />
            <InlineCitation.Card className="vf-citation-card">
              Custom citation card
            </InlineCitation.Card>
          </InlineCitation>,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      assert(trigger.className.includes("vf-citation-trigger"));

      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await waitFor(
        () => document.querySelector(".vf-citation-card") !== null,
        { interval: 10, message: "Citation card did not render after hover" },
      );

      const card = document.querySelector(".vf-citation-card");
      assert(card, "Expected citation card to render after hover");
      assertEquals(card.textContent, "Custom citation card");

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("reports the citation index on click unless the trigger prevented it", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      const received: number[] = [];

      flushSync(() => {
        root.render(
          <InlineCitation
            index={2}
            source={{ title: "Veryfront runs", url: "/runs" }}
            onClick={(i) => received.push(i)}
          >
            <InlineCitation.Trigger />
            <InlineCitation.Card>x</InlineCitation.Card>
          </InlineCitation>,
        );
      });

      let trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      flushSync(() => trigger!.click());
      assertEquals(
        received,
        [2],
        "clicking the trigger reports the citation index to the root onClick",
      );

      flushSync(() => {
        root.render(
          <InlineCitation
            index={2}
            source={{ title: "Veryfront runs", url: "/runs" }}
            onClick={(i) => received.push(i)}
          >
            <InlineCitation.Trigger onClick={(e) => e.preventDefault()} />
            <InlineCitation.Card>x</InlineCitation.Card>
          </InlineCitation>,
        );
      });

      trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to re-render");
      flushSync(() => trigger!.click());
      assertEquals(received, [2], "a defaultPrevented trigger click suppresses onCitationClick");

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("hides the card again when the pointer leaves the trigger", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation index={0} source={{ title: "Veryfront runs", url: "/runs" }}>
            <InlineCitation.Trigger />
            <InlineCitation.Card className="vf-citation-card">card</InlineCitation.Card>
          </InlineCitation>,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await waitFor(
        () => document.querySelector(".vf-citation-card") !== null,
        { interval: 10, message: "Citation card did not render after hover" },
      );

      trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      await waitFor(
        () => document.querySelector(".vf-citation-card") === null,
        { interval: 10, message: "Citation card did not hide after the pointer left" },
      );

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("labels the chip with the page, opens on click with the book and page above the passage, and closes on a second click or Escape", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      const passage =
        "finished the pulpit without a stairs, substituting a perpendicular side ladder";

      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            source={{ title: "Moby-Dick", page: 52, snippet: passage }}
          />,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      assertEquals(trigger.getAttribute("aria-expanded"), "false");
      assertEquals(trigger.textContent, "p. 52");

      flushSync(() => trigger.click());
      const card = document.querySelector("blockquote")?.closest("div[style]");
      assert(card, "Expected the citation card to open on click, without a hover");
      assertStringIncludes(card.textContent ?? "", "Moby-Dick · Page 52");
      assertEquals(document.querySelector("blockquote")?.textContent, passage);
      assertEquals(trigger.getAttribute("aria-expanded"), "true");

      // The pointer leaving does not close a card opened by click.
      trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert(document.querySelector("blockquote"), "A clicked card stays open after mouseleave");

      flushSync(() => trigger.click());
      assertEquals(document.querySelector("blockquote"), null, "A second click closes the card");

      flushSync(() => trigger.click());
      assert(document.querySelector("blockquote"), "The card reopens on click");
      flushSync(() => {
        document.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      assertEquals(document.querySelector("blockquote"), null, "Escape closes the card");

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("shows the passage as plain text, without the markdown it was stored in", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            source={{
              title: "House Sitter Guide",
              page: 3,
              snippet: "## Wind Safety Tip – Avoid having the **front door** open",
            }}
          />,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      flushSync(() => trigger.click());
      assertEquals(
        document.querySelector("blockquote")?.textContent,
        "Wind Safety Tip – Avoid having the front door open",
      );

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("still highlights a quote written with the same markdown as the passage", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            source={{
              title: "House Sitter Guide",
              page: 3,
              snippet: "Avoid having the **front door** open",
            }}
            quotes={["the **front door**"]}
          />,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation trigger to render");
      flushSync(() => trigger.click());
      assertEquals(document.querySelector("blockquote mark")?.textContent, "the front door");

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("highlights the quoted words in the passage and pages through every passage the chip cites", () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            sources={[
              {
                title: "Moby-Dick",
                page: 52,
                snippet: "… substituting a perpendicular side ladder, like those used at sea. …",
              },
              {
                title: "Moby-Dick",
                page: 52,
                snippet: "… mounted the steps as if ascending the main-top of his vessel. …",
              },
            ]}
            quotes={["a perpendicular side ladder,", "the main-top of his vessel."]}
          />,
        );
      });

      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      assertEquals(trigger.textContent, "p. 52", "two passages on one page share one chip label");

      flushSync(() => trigger.click());
      const marks = () => [...document.querySelectorAll("mark")].map((m) => m.textContent);
      assertEquals(marks(), ["a perpendicular side ladder,"]);
      assertStringIncludes(document.body.textContent ?? "", "1 of 2");

      const next = document.querySelector<HTMLButtonElement>('button[aria-label="Next passage"]');
      assert(next, "Expected a pager on a chip that cites two passages");
      flushSync(() => next.click());
      assertStringIncludes(document.body.textContent ?? "", "2 of 2");
      // The quote's closing period is matched even though the passage ends the sentence.
      assertEquals(marks(), ["the main-top of his vessel."]);
      assertEquals(next.disabled, true, "the last passage has no next page");

      flushSync(() => trigger.click());
      flushSync(() => trigger.click());
      assertStringIncludes(
        document.body.textContent ?? "",
        "1 of 2",
        "reopening starts at the first passage again",
      );

      root.unmount();
    } finally {
      restore();
    }
  });

  it("measures the card before it picks a side, so a card near the top of the screen opens below, uncapped", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    // 1024x600: the chip sits at 100-116. A 360px card has 84px above it and 468px below.
    // The viewport and the element stubs live on this test's own JSDOM window, so
    // closing it discards them.
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 600 });
    const restore = installComponentDom(dom, DOM_OPTIONS);
    const htmlProto = dom.window.HTMLElement.prototype;
    const rectOf = htmlProto.getBoundingClientRect;

    try {
      htmlProto.getBoundingClientRect = function (this: HTMLElement) {
        if (this.tagName === "BUTTON") return rect(500, 100, 40, 16);
        return rectOf.call(this);
      };
      Object.defineProperty(htmlProto, "offsetHeight", {
        configurable: true,
        get(this: HTMLElement) {
          if (!this.hasAttribute("data-citation-card")) return 0;
          const room = Number.parseFloat(
            this.style.getPropertyValue("--floating-available-height"),
          );
          return Number.isFinite(room) ? Math.min(360, room) : 360;
        },
      });
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation index={0} source={{ title: "Moby-Dick", page: 52, snippet: "…" }} />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());
      await waitFor(() =>
        document.querySelector<HTMLElement>("[data-citation-card]")?.style.visibility === "visible"
      );

      const card = document.querySelector<HTMLElement>("[data-citation-card]");
      assert(card, "Expected the card to open");
      assertEquals(card.dataset.side, "bottom", "the 84px above the chip cannot hold the card");
      assertEquals(card.style.getPropertyValue("--floating-available-height"), "468px");

      root.unmount();
    } finally {
      restore();
    }
  });

  it("opens the card inside the dialog that holds the citation, so its buttons stay reachable", () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div data-vf-ui=""><div data-vf-modal-content=""><div id="root"></div></div></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      flushSync(() => {
        root.render(
          <InlineCitation index={0} source={{ title: "Moby-Dick", page: 52, snippet: "…" }} />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());

      const card = document.querySelector<HTMLElement>("[data-citation-card]");
      assert(card, "Expected the card to open");
      assertEquals(card.parentElement, document.querySelector("[data-vf-modal-content]"));

      root.unmount();
    } finally {
      restore();
    }
  });

  it("returns focus to the chip when Escape closes the card", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            sources={[
              { title: "Moby-Dick", page: 86, snippet: "Bildad's passage." },
              { title: "Moby-Dick", page: 87, snippet: "Peleg's passage." },
            ]}
          />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());
      const next = document.querySelector<HTMLButtonElement>('button[aria-label="Next passage"]');
      assert(next, "Expected the pager to render");
      next.focus();

      flushSync(() => {
        document.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      await waitFor(() => document.activeElement === trigger);
      assertEquals(document.querySelector("blockquote"), null, "Escape closes the card");
      assertEquals(document.activeElement, trigger, "focus goes back to the chip");

      root.unmount();
    } finally {
      restore();
    }
  });

  it("keeps the passage on its first quote when the card's height settles after it opens", () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);
    const resizeCallbacks: Array<() => void> = [];
    class FakeResizeObserver {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(dom.window, "ResizeObserver", {
      configurable: true,
      value: FakeResizeObserver,
    });
    const elementProto = dom.window.Element.prototype;
    const htmlProto = dom.window.HTMLElement.prototype;
    const scrollTop = Object.getOwnPropertyDescriptor(elementProto, "scrollTop");
    const offsetTop = Object.getOwnPropertyDescriptor(htmlProto, "offsetTop");
    const scrolled = new WeakMap<Element, number>();
    Object.defineProperty(elementProto, "scrollTop", {
      configurable: true,
      get(this: Element) {
        return scrolled.get(this) ?? 0;
      },
      set(this: Element, value: number) {
        scrolled.set(this, value);
      },
    });
    Object.defineProperty(htmlProto, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return this.tagName === "MARK" ? 300 : 0;
      },
    });

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      flushSync(() => {
        root.render(
          <InlineCitation
            index={0}
            source={{ title: "Moby-Dick", page: 52, snippet: "… a perpendicular side ladder …" }}
            quotes={["a perpendicular side ladder"]}
          />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());

      const passage = document.querySelector("blockquote");
      assert(passage, "Expected the passage to render");
      assertEquals(passage.scrollTop, 276, "opens on the quote, a line below the top");

      // The card is capped after it opens: the browser clamps the scroll against the taller scrollport.
      passage.scrollTop = 120;
      for (const callback of resizeCallbacks) callback();
      assertEquals(
        passage.scrollTop,
        276,
        "the passage is back on its quote once its height settles",
      );

      root.unmount();
    } finally {
      if (scrollTop) Object.defineProperty(elementProto, "scrollTop", scrollTop);
      if (offsetTop) Object.defineProperty(htmlProto, "offsetTop", offsetTop);
      restore();
    }
  });

  it("closes only the card on Escape when it is open inside a dialog", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="dialog"><div id="root"></div></div></body></html>',
      { url: "https://example.com/" },
    );
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const dialog = document.getElementById("dialog");
      const rootElement = document.getElementById("root");
      assert(dialog && rootElement, "Expected the dialog and root to exist");
      // Stands in for a Veryfront Dialog, which registers itself with the same Escape arbiter.
      let dialogEscapes = 0;
      const unregisterDialog = registerDismissableLayer(document, () => dialog, () => {
        dialogEscapes += 1;
      });
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation index={0} source={{ title: "Moby-Dick", page: 52, snippet: "…" }} />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());
      assert(document.querySelector("blockquote"), "Expected the card to open");

      flushSync(() => {
        document.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      assertEquals(document.querySelector("blockquote"), null, "Escape closes the card");
      assertEquals(dialogEscapes, 0, "the same Escape leaves the dialog open");

      unregisterDialog();
      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("opens as a bottom sheet on a narrow viewport", () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="root"></div></body></html>',
      { url: "https://example.com/" },
    );
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 390 });
    const restore = installComponentDom(dom, DOM_OPTIONS);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);

      flushSync(() => {
        root.render(
          <InlineCitation index={0} source={{ title: "Moby-Dick", page: 86, snippet: "…" }} />,
        );
      });
      const trigger = document.querySelector("button");
      assert(trigger, "Expected citation chip to render");
      flushSync(() => trigger.click());

      const card = document.querySelector<HTMLElement>("[data-citation-card]");
      assert(card, "Expected the card to open");
      assertEquals(card.dataset.placement, "sheet");
      assertEquals(card.style.bottom, "0px");
      assertEquals(card.style.left, "0px");
      assertEquals(card.style.right, "0px");

      root.unmount();
    } finally {
      restore();
    }
  });
});
