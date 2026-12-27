import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __injectCacheForTests,
  clearDomainCache,
  getEnvironmentType,
  lookupProjectByDomain,
} from "./domain-lookup.ts";
import type { DomainLookupResult } from "./domain-lookup.ts";

function makeResult(envName: string | null): DomainLookupResult | null {
  if (envName == null) return null;

  return {
    project_id: "p1",
    project_slug: "test",
    project_name: "Test",
    environment: { id: "e1", name: envName },
    release_id: null,
  };
}

describe("server/utils/domain-lookup", () => {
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
        get: () => Promise.resolve(JSON.stringify(makeResult("preview"))),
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

  describe("getEnvironmentType", () => {
    it("should return undefined for null result", () => {
      assertEquals(getEnvironmentType(null), undefined);
    });

    it("should return undefined for null environment", () => {
      const result: DomainLookupResult = {
        project_id: "p1",
        project_slug: "test",
        project_name: "Test",
        environment: null,
        release_id: null,
      };

      assertEquals(getEnvironmentType(result), undefined);
    });

    it("should return production for 'production' env", () => {
      assertEquals(getEnvironmentType(makeResult("production")), "production");
    });

    it("should return production for 'prod' env", () => {
      assertEquals(getEnvironmentType(makeResult("prod")), "production");
    });

    it("should return production for 'Production' (case-insensitive)", () => {
      assertEquals(getEnvironmentType(makeResult("Production")), "production");
    });

    it("should return preview for 'preview' env", () => {
      assertEquals(getEnvironmentType(makeResult("preview")), "preview");
    });

    it("should return preview for 'staging' env", () => {
      assertEquals(getEnvironmentType(makeResult("staging")), "preview");
    });

    it("should return preview for 'development' env", () => {
      assertEquals(getEnvironmentType(makeResult("development")), "preview");
    });

    it("should return preview for unrecognized env names", () => {
      // Unknown env names default to "preview" (safe: does not expose production content).
      assertEquals(getEnvironmentType(makeResult("custom")), "preview");
    });

    it("should return production for env containing 'production' substring", () => {
      assertEquals(getEnvironmentType(makeResult("my-production-env")), "production");
    });

    it("should return preview for env containing 'preview' substring", () => {
      assertEquals(getEnvironmentType(makeResult("my-preview-env")), "preview");
    });

    it("should return preview for env containing 'staging' substring", () => {
      assertEquals(getEnvironmentType(makeResult("staging-us-east")), "preview");
    });

    it("should return preview for env containing 'development' substring", () => {
      assertEquals(getEnvironmentType(makeResult("development-local")), "preview");
    });
  });

  describe("clearDomainCache", () => {
    afterEach(() => {
      __injectCacheForTests(null);
    });

    it("clears the cache without throwing", () => {
      // Should not throw even when no injected cache
      clearDomainCache();
    });

    it("clears injected cache repository", () => {
      let clearCalled = false;
      const mockRepo = {
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        clear: () => {
          clearCalled = true;
          return Promise.resolve();
        },
      };
      __injectCacheForTests(mockRepo as any);
      clearDomainCache();
      assertEquals(clearCalled, true);
    });
  });

  describe("__injectCacheForTests", () => {
    afterEach(() => {
      __injectCacheForTests(null);
    });

    it("can inject a mock cache repository", () => {
      const mockRepo = {
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      };
      // Should not throw
      __injectCacheForTests(mockRepo as any);
    });

    it("can reset to null", () => {
      __injectCacheForTests(null);
      // Should not throw
    });
  });
});
