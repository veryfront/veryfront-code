import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ChatSidebarRenameEditor } from "./sidebar-rename-editor.tsx";

for (
  const [key, expected] of [["Escape", "cancel"], ["Enter", "commit"], ["Tab", "commit"]] as const
) {
  it("finishes a rename once on " + key + " followed by blur", async () => {
    const dom = new JSDOM('<div id="root"></div>');
    // React's legacy input-event handling probes these methods on focus in jsdom.
    Object.defineProperties(dom.window.HTMLElement.prototype, {
      attachEvent: { value: () => {} },
      detachEvent: { value: () => {} },
    });
    const restore = installComponentDom(dom);
    const host = document.getElementById("root")!;
    const root = createRoot(host);
    const actions: string[] = [];
    const render = (value: string) =>
      flushSync(() =>
        root.render(
          <ChatSidebarRenameEditor
            value={value}
            onChange={() => {}}
            onCommit={() => actions.push("commit")}
            onCancel={() => actions.push("cancel")}
          />,
        )
      );
    try {
      render("Original");
      render("Edited");
      const input = host.querySelector("input")!;
      assertEquals(input.getAttribute("aria-label"), "Rename Original");
      input.focus();
      const event = new dom.window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      assertEquals(event.defaultPrevented, key !== "Tab");
      assertEquals(actions, key === "Tab" ? [] : [expected]);
      input.blur();
      assertEquals(actions, [expected]);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });
}
