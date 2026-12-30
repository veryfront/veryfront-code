import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  hydrateAllClientBoundaries,
  importClientModule,
  parseClientRef,
} from "#veryfront/rendering/rsc/hydrate-client.ts";

// importClientModule memoizes resolved client modules on the global
// __VF_CLIENT_MOD_CACHE map, so exercising the cache is a host effect and
// belongs here rather than in the colocated unit test.
describe("rendering/rsc/hydrate-client module cache", () => {
  afterEach(() => {
    delete (globalThis as unknown as { __VF_CLIENT_MOD_CACHE?: unknown }).__VF_CLIENT_MOD_CACHE;
  });

  it("reuses cached client modules per manifest hash", async () => {
    const reference = parseClientRef(
      "/_veryfront/rsc/module?rel=app%2FCachedCounter.tsx#default",
    )!;
    const moduleA = { id: "a", default: () => null };
    const moduleB = { id: "b", default: () => null };
    let imports = 0;
    const importWithHash = (hash: string, mod: typeof moduleA) =>
      importClientModule({ version: 1, hash, modules: [] }, reference, "rsc-module", {
        importModule: () => {
          imports++;
          return Promise.resolve(mod);
        },
      });

    assertEquals(await importWithHash("a", moduleA), moduleA, "the first import resolves");
    assertEquals(
      await importWithHash("a", moduleB),
      moduleA,
      "same manifest hash must hit the module cache",
    );
    assertEquals(imports, 1, "same manifest hash must not import the module twice");
    assertEquals(
      await importWithHash("b", moduleB),
      moduleB,
      "a manifest hash change must bypass the cached module",
    );
    assertEquals(imports, 2, "a manifest hash change must import the module again");
  });

  it("hydrates server-page markers without the global component manifest", async () => {
    const script = {
      tagName: "SCRIPT",
      textContent: JSON.stringify({
        clientBoundaries: true,
        dependencyPinningCacheKey: "on:pins-a",
      }),
      getAttribute: (name: string) => name === "type" ? "application/json" : null,
    };
    const boundary = { dataset: { clientRef: "/_vf_modules/components/Counter.js#Counter" } };
    const doc = {
      body: { firstElementChild: script },
      querySelectorAll: (selector: string) =>
        selector === "[data-client-ref]" ? [boundary] : [script],
    } as unknown as Document;
    let manifestRequests = 0;
    globalThis.__VF_TEST_MODE__ = true;
    try {
      await withMockFetch(() => {
        manifestRequests++;
        return Promise.resolve(new Response("Duplicate client component ID", { status: 500 }));
      }, () => hydrateAllClientBoundaries(doc));
      assertEquals(globalThis.__VF_HYDRATE_CALLED, true);
      assertEquals(manifestRequests, 0);
    } finally {
      delete globalThis.__VF_TEST_MODE__;
      delete globalThis.__VF_HYDRATE_CALLED;
      delete globalThis.__VF_MANIFEST_HASH;
    }
  });

  it("keeps direct module imports separate across dependency snapshots without a manifest hash", async () => {
    const reference = parseClientRef("/_vf_modules/components/Counter.js#Counter")!;
    const previousCache = globalThis.__VF_CLIENT_MOD_CACHE;
    globalThis.__VF_CLIENT_MOD_CACHE = new Map();
    const importedUrls: string[] = [];
    const importModule = (url: string) => {
      importedUrls.push(url);
      return Promise.resolve({ url });
    };
    try {
      for (const pin of ["on:pins-a", "on:pins-b", "on:pins-a"]) {
        await importClientModule(
          { version: 1, modules: [], dependencyPinningCacheKey: pin },
          reference,
          "rsc-module",
          { importModule },
        );
      }
      assertEquals(importedUrls, [
        "/_vf_modules/_pins/on%3Apins-a/components/Counter.js",
        "/_vf_modules/_pins/on%3Apins-b/components/Counter.js",
      ]);
    } finally {
      globalThis.__VF_CLIENT_MOD_CACHE = previousCache;
    }
  });
});
