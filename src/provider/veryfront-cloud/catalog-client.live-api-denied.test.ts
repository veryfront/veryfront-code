import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  __resetVeryfrontCloudCatalogForTests,
  loadVeryfrontCloudCatalog,
} from "./catalog-client.ts";

// Tests with a fixture token and no base URL load the catalog from production's API.
// Test processes must never reach it: Deno lanes deny the host (--deny-net), and Node
// and Bun lanes load tests/shared/deny-live-api-fetch.mjs, which refuses its DNS and
// fetch. This goes through the real client and its pinned transport.
const deniedCount = (globalThis as Record<symbol, unknown>)[
  Symbol.for("veryfront.test.deniedLiveApiRequests")
] as (() => number) | undefined;

describe("Veryfront Cloud catalog in a test process", () => {
  afterEach(() => __resetVeryfrontCloudCatalogForTests());

  for (const host of ["api.veryfront.com", "api.veryfront.org"]) {
    it(`never reaches ${host}`, async () => {
      if (!isDeno) assert(deniedCount, "the Node and Bun test lanes must load the live API guard");
      const before = deniedCount?.() ?? 0;
      const catalog = await loadVeryfrontCloudCatalog({
        apiBaseUrl: `https://${host}`,
        apiToken: "vf_test",
        fresh: true,
      });
      assertEquals(catalog, undefined);
      if (!isDeno) assert(deniedCount!() > before, `the request to ${host} was not refused`);
    });
  }
});
