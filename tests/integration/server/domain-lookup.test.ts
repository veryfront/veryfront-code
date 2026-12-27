import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __injectCacheForTests,
  clearDomainCache,
  lookupProjectByDomain,
} from "#veryfront/server/utils/domain-lookup.ts";

describe("server/utils/domain-lookup network boundary", () => {
  const cfg = { apiBaseUrl: "https://api.veryfront.test", apiToken: "test-token" };

  beforeEach(() => {
    clearDomainCache();
  });

  afterEach(() => {
    clearDomainCache();
  });

  it("returns prototype-free domain records on fetch and cache hits", async () => {
    const config = { apiBaseUrl: "https://api.example.test", apiToken: "fixture" };
    const lookup = () => lookupProjectByDomain("docs.example.test", config);
    let requests = 0;
    try {
      await withMockFetch(() => {
        requests++;
        return Promise.resolve(Response.json({ id: "p1", slug: "demo", name: "Demo" }));
      }, async () => {
        const first = await lookup();
        const cached = await lookup();
        assertEquals(first?.project_slug, "demo");
        assertEquals(requests, 1);
        assertEquals(Object.getPrototypeOf(first), null);
        assertEquals(Object.getPrototypeOf(cached), null);
      });
      __injectCacheForTests({
        get: () =>
          Promise.resolve(JSON.stringify({
            project_id: "p1",
            project_slug: "test",
            project_name: "Test",
            environment: { id: "e1", name: "preview" },
            release_id: null,
          })),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        context: { projectId: "p1", environment: "preview", versionId: "v1" },
      });
      const restored = await lookup();
      assertEquals(restored?.project_slug, "test");
      assertEquals(Object.getPrototypeOf(restored), null);
    } finally {
      __injectCacheForTests(null);
      clearDomainCache();
    }
  });

  it("returns null when the lookup API answers 404", async () => {
    await withMockFetch(
      (() => Promise.resolve(new Response(null, { status: 404 }))) as typeof fetch,
      async () => {
        assertEquals(
          await lookupProjectByDomain("missing.example.com", cfg),
          null,
          "a 404 means the domain is not mapped",
        );
      },
    );
  });

  it("normalizes port suffix and letter case to one cache key", async () => {
    let fetchCalls = 0;
    await withMockFetch(
      (() => {
        fetchCalls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "proj-1",
              name: "App",
              slug: "app",
              environments: [
                {
                  id: "env-1",
                  name: "production",
                  domains: ["app.example.com"],
                  active_release_id: "rel-1",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
      async () => {
        const first = await lookupProjectByDomain("app.example.com", cfg);
        assertEquals(
          first,
          {
            project_id: "proj-1",
            project_slug: "app",
            project_name: "App",
            environment: { id: "env-1", name: "production" },
            release_id: "rel-1",
          },
          "the matching environment and its active release must be extracted from the project body",
        );

        const second = await lookupProjectByDomain("App.Example.com:8443", cfg);
        assertEquals(
          second,
          first,
          "the normalized domain must resolve to the same cached result",
        );
        assertEquals(
          fetchCalls,
          1,
          "port suffix and letter case must normalize to one cache key",
        );
      },
    );
  });
});
