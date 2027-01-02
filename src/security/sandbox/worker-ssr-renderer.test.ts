import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { initializeIsolatedSsrRenderer } from "./worker-ssr-renderer.ts";

describe("worker SSR renderer initialization", () => {
  it("uses the configured renderer and returns a frozen snapshot", async () => {
    const renderer = await initializeIsolatedSsrRenderer({
      reactModuleUrl: null,
      isolatedSsrRendererModuleUrl:
        new URL("./worker-ssr-renderer.fixture.ts", import.meta.url).href,
    });

    assertEquals(renderer.createElement("main", null), "main");
    assertEquals(typeof renderer.renderToReadableStream, "function");
    assertEquals(Object.isFrozen(renderer), true);
  });

  it("requires a configured renderer when the host did not prepare React", async () => {
    await assertRejects(
      () =>
        initializeIsolatedSsrRenderer({
          reactModuleUrl: null,
          isolatedSsrRendererModuleUrl: null,
        }),
      Error,
      "Install and register @veryfront/ext-react-ssr",
    );
  });
});
