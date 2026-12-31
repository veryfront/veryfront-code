import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { registerDismissableLayer } from "./dismissable-layer.ts";

it("routes Escape to the top connected surface in DOM order even when registration is reversed", () => {
  const dom = new JSDOM("<main><aside></aside></main><footer></footer>");
  const restore = installComponentDom(dom);
  const doc = document;
  const calls: string[] = [];
  const add = (tag: string) => {
    const element = doc.querySelector<HTMLElement>(tag)!;
    return registerDismissableLayer(doc, () => element, () => calls.push(tag));
  };
  const removeFooter = add("footer");
  const removeChild = add("aside");
  const removeParent = add("main");
  function escape() {
    return doc.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
    );
  }
  try {
    assertEquals(escape(), false);
    doc.querySelector("footer")!.remove();
    escape();
    removeChild();
    removeChild();
    escape();
    assertEquals(calls, ["footer", "aside", "main"]);
    removeParent();
    assertEquals(escape(), true);
  } finally {
    removeFooter();
    removeChild();
    removeParent();
    restore();
  }
});

it("respects composition and previously handled key events", () => {
  const dom = new JSDOM("<main></main>");
  const restore = installComponentDom(dom);
  const doc = document;
  let calls = 0;
  const remove = registerDismissableLayer(doc, () => doc.body, () => calls++);
  try {
    for (
      const options of [{ key: "Tab" }, { key: "Escape", isComposing: true }, {
        key: "Escape",
        keyCode: 229,
      }]
    ) {
      const event = new dom.window.KeyboardEvent("keydown", { ...options, cancelable: true });
      assertEquals(doc.dispatchEvent(event), true);
    }
    const handled = new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    handled.preventDefault();
    doc.dispatchEvent(handled);
    assertEquals(calls, 0);
  } finally {
    remove();
    restore();
  }
});
