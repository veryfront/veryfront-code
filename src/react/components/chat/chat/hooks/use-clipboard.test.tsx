import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { useClipboard, type UseClipboardResult } from "./use-clipboard.ts";

it("replaces failed feedback when copying the next message succeeds", async () => {
  let clipboard!: UseClipboardResult;
  function Probe() {
    clipboard = useClipboard();
    return null;
  }
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const root = createRoot(document.getElementById("root")!);
  let allowed = false;
  Object.defineProperty(document, "execCommand", {
    value: (command: string) => allowed && command === "copy",
  });
  try {
    flushSync(() => root.render(<Probe />));
    await clipboard.copy("first", document);
    await waitFor(() => clipboard.failed);
    assertEquals(clipboard.copied, false);
    assertEquals(clipboard.text, "first");
    allowed = true;
    await clipboard.copy("second", document);
    await waitFor(() => clipboard.copied);
    assertEquals(clipboard.failed, false);
    assertEquals(clipboard.text, "second");
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});
