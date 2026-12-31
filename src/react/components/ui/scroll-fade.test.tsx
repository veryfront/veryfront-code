import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { ScrollFade } from "./scroll-fade.tsx";

it("marks only edges with content beyond the one-pixel scroll tolerance", async () => {
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ScrollFade>Transcript</ScrollFade>));
    const viewport = host.querySelector("div")!;
    Object.defineProperties(viewport, {
      scrollHeight: { value: 300 },
      clientHeight: { value: 100 },
    });
    const edges = (top: number) => {
      viewport.scrollTop = top;
      flushSync(() => {
        viewport.dispatchEvent(new document.defaultView!.Event("scroll"));
      });
      return {
        above: viewport.hasAttribute("data-scrolled"),
        below: viewport.hasAttribute("data-overflow"),
      };
    };
    assertEquals(edges(1), { above: false, below: true });
    assertEquals(edges(100), { above: true, below: true });
    assertEquals(edges(199), { above: true, below: false });
    assertEquals(edges(0), { above: false, below: true });
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});
