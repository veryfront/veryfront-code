import { assertEquals, assertMatch } from "@std/assert";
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

Deno.test("React worker renderer publishes one react-dom that cannot be replaced", () => {
  const key = Symbol.for("veryfront.isolated-ssr.react-dom.v1");
  createIsolatedSsrRenderer();
  const published = Object.getOwnPropertyDescriptor(globalThis, key);
  createIsolatedSsrRenderer();
  assertEquals(Object.getOwnPropertyDescriptor(globalThis, key), published);
  assertEquals(typeof published?.value.createPortal, "function");
  assertEquals([published?.writable, published?.configurable], [false, false]);
});

Deno.test("React worker renderer logs a component's error but not a control result", async () => {
  const renderer = createIsolatedSsrRenderer();
  const logged: unknown[] = [];
  const consoleError = console.error;
  console.error = (...values: unknown[]) => logged.push(...values);
  try {
    const render = (thrown: unknown) =>
      renderer.renderToReadableStream(renderer.createElement(() => {
        throw thrown;
      }, {}));
    await render(Object.defineProperty(
      { redirect: { destination: "/" }, cookies: [{ name: "session", value: "private" }] },
      Symbol.for("veryfront.dataControlResult"),
      { value: true },
    ));
    assertEquals(logged, []);
    const failure = new Error("page failed");
    await Promise.resolve(render(failure)).catch(() => {});
    assertEquals(logged, [failure]);
  } finally {
    console.error = consoleError;
  }
});

Deno.test("React worker renderer answers a thrown control result as output", async () => {
  const renderer = createIsolatedSsrRenderer();
  const render = async (thrown: unknown) => {
    const element = renderer.createElement(() => {
      throw thrown;
    }, {});
    return await new Response(await renderer.renderToReadableStream(element)).text();
  };
  const redirect = Object.defineProperty(
    { redirect: { destination: "/next?token=1", permanent: false } },
    Symbol.for("veryfront.dataControlResult"),
    { value: true },
  );
  const answer =
    '<!--veryfront-control-result-->{"redirect":{"destination":"/next?token=1","permanent":false}}';
  assertEquals(await render(redirect), answer);
  assertEquals(await render(new Error("wrapped", { cause: redirect })), answer);

  const failure = new Error("page failed");
  assertEquals(await render(failure).catch((error) => error), failure);
  // The mark counts, not the shape.
  const lookalike = { notFound: true };
  assertEquals(await render(lookalike).catch((error) => error), lookalike);
});
