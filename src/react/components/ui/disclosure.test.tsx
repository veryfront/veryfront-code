import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { useDisclosure } from "./disclosure.ts";
import { useDisclosureIdRegistry } from "./disclosure-id-registry.ts";

it("keeps the active open handler current for consumers retaining the setter", async () => {
  let disclosure!: ReturnType<typeof useDisclosure>;
  const changes: string[] = [];
  function Probe({ source, open }: { source: string; open: boolean }) {
    disclosure = useDisclosure({ open, onOpenChange: (next) => changes.push(source + "=" + next) });
    return null;
  }
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const root = createRoot(document.getElementById("root")!);
  try {
    flushSync(() => root.render(<Probe source="first" open={false} />));
    const request = disclosure.setOpen;
    flushSync(() => root.render(<Probe source="second" open={false} />));
    flushSync(() => request(true));
    assertEquals(changes, ["second=true"]);
    assertEquals(disclosure.open, false);
    flushSync(() => root.render(<Probe source="second" open />));
    assertEquals(disclosure.open, true);
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});

it("protects replacement disclosure ids from stale cleanup and rejects duplicate ownership", async () => {
  let registry!: ReturnType<typeof useDisclosureIdRegistry>;
  function Probe() {
    registry = useDisclosureIdRegistry("trigger", ["fallback"]);
    return null;
  }
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const root = createRoot(document.getElementById("root")!);
  try {
    flushSync(() => root.render(<Probe />));
    const add = registry[2];
    const removeOld = flushSync(() => add("first", "old"));
    const removeSecond = flushSync(() => add("second", "other"));
    const removeNew = flushSync(() => add("first", "new"));
    flushSync(() => removeOld());
    assertEquals(registry[0], ["new", "other"]);
    assertEquals(registry[1], true);
    assertThrows(() => add("third", "other"), Error, "ids must be unique");
    flushSync(() => {
      removeNew();
      removeNew();
      removeSecond();
    });
    assertEquals(registry[0], ["fallback"]);
    assertEquals(registry[1], false);
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});
