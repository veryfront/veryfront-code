import { assertEquals, assertMatch, assertStrictEquals } from "@std/assert";
import type * as React from "react";
import { notFound, redirect } from "#veryfront/data/helpers.ts";
import {
  REACT_SSR_RENDERER_BUNDLE_BASE64,
  REACT_SSR_RENDERER_BUNDLE_SHA256,
} from "./worker-renderer-bundle.generated.ts";
import { createIsolatedSsrRenderer } from "./worker-renderer.ts";

Deno.test("React worker bundle is base64-safe and matches its generated digest", async () => {
  assertMatch(REACT_SSR_RENDERER_BUNDLE_BASE64, /^[A-Za-z0-9+/]+={0,2}$/);
  assertEquals(REACT_SSR_RENDERER_BUNDLE_BASE64.includes(")"), false);

  const bundleBytes = Uint8Array.fromBase64(REACT_SSR_RENDERER_BUNDLE_BASE64);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bundleBytes),
  ).toHex();
  assertEquals(digest, REACT_SSR_RENDERER_BUNDLE_SHA256);
});

Deno.test("React worker renderer produces a bounded byte stream", async () => {
  const renderer = createIsolatedSsrRenderer();
  const element = renderer.createElement(
    (props: { message: string }) => props.message,
    { message: "extension-owned React SSR" },
  );
  const stream = await renderer.renderToReadableStream(element);

  assertEquals(await new Response(stream).text(), "extension-owned React SSR");
  assertEquals(Object.isFrozen(renderer), true);
});

for (
  const [kind, failure] of [
    ["redirect", redirect("/new")],
    ["not-found", notFound()],
    ["error", new Error("worker render failed")],
  ] as const
) {
  Deno.test(`React worker renderer propagates a loading-boundary ${kind}`, async () => {
    const renderer = createIsolatedSsrRenderer();
    const react = renderer.react as typeof React;
    function Page(): never {
      throw failure;
    }
    const outcome = await renderer.renderToReadableStream(
      react.createElement(react.Suspense, {
        fallback: react.createElement("p", null, "Loading"),
      }, react.createElement(Page)),
    ).then(async (stream) => {
      await new Response(stream).text();
      return undefined;
    }).catch((error: unknown) => error);
    assertStrictEquals(outcome, failure);
  });
}

Deno.test("React worker renderer fails a handed-over shell when its page later throws", async () => {
  const renderer = createIsolatedSsrRenderer();
  const react = renderer.react as typeof React;
  const release = Promise.withResolvers<void>();
  const failure = new Error("late worker render failure");
  async function Page(): Promise<never> {
    await release.promise;
    throw failure;
  }
  const stream = await renderer.renderToReadableStream(
    react.createElement(
      "main",
      null,
      react.createElement(react.Suspense, {
        fallback: react.createElement("p", null, "Loading"),
      }, react.createElement(Page)),
    ),
  );
  const reader = stream.getReader();
  assertEquals((await reader.read()).done, false);
  release.resolve();
  const outcome = await (async () => {
    while (!(await reader.read()).done) { /* drain the shell */ }
  })().then(() => undefined, (error: unknown) => error);
  reader.releaseLock();
  assertStrictEquals(outcome, failure);
});

Deno.test("React worker renderer publishes one react-dom that cannot be replaced", () => {
  const key = Symbol.for("veryfront.isolated-ssr.react-dom.v1");
  createIsolatedSsrRenderer();
  const published = Object.getOwnPropertyDescriptor(globalThis, key);
  createIsolatedSsrRenderer();
  assertEquals(Object.getOwnPropertyDescriptor(globalThis, key), published);
  assertEquals(typeof published?.value.createPortal, "function");
  assertEquals([published?.writable, published?.configurable], [false, false]);
});
