import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { Avatar } from "./avatar.tsx";

it("uses a single initial for muted avatars unless an accent is specified", () => {
  assertStringIncludes(renderToString(<Avatar name="  ada lovelace" tone="muted" />), ">A<");
  assertStringIncludes(renderToString(<Avatar name=" " tone="muted" />), ">?<");
  assertStringIncludes(
    renderToString(<Avatar name="Ada Lovelace" tone="muted" accentColor="red" />),
    ">AL<",
  );
});

it("falls back to initials after a load error and tries a changed source", async () => {
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  const show = (src: string) =>
    flushSync(() => root.render(<Avatar name="Ada Lovelace" avatarSrc={src} />));
  try {
    show("/missing.jpg");
    const image = host.querySelector("img")!;
    assertEquals(image.getAttribute("referrerpolicy"), "no-referrer");
    flushSync(() => {
      image.dispatchEvent(new document.defaultView!.Event("error"));
    });
    assertEquals(host.textContent, "AL");
    assertEquals(host.querySelector("img"), null);
    show("/updated.jpg");
    await waitFor(() => host.querySelector("img")?.getAttribute("src") === "/updated.jpg");
    assertEquals(host.querySelector("img")!.alt, "Ada Lovelace");
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});
