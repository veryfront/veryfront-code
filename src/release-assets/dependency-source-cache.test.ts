import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createDependencySourceCache } from "./dependency-source-cache.ts";

function source(id: string, code: string) {
  return { id, code, contentType: "text/javascript" as const };
}

describe("release-assets/dependency-source-cache", () => {
  it("keeps the first source of a URL", () => {
    const cache = createDependencySourceCache();
    const first = source("a", "1");
    assertStrictEquals(cache.add("a", first), first);
    assertStrictEquals(cache.add("a", source("a", "2")), first);
    assertStrictEquals(cache.get("a"), first);
  });

  it("does not keep a source over the byte limit, and still keeps smaller ones", () => {
    const cache = createDependencySourceCache({ maxBytes: 8 });
    cache.add("a", source("a", "12"));
    const large = source("b", "123");
    assertStrictEquals(cache.add("b", large), large);
    assertEquals(cache.get("b"), undefined);
    cache.add("c", source("c", "12"));
    assertEquals(cache.get("c")?.code, "12");
  });

  it("does not keep more sources than the module limit", () => {
    const cache = createDependencySourceCache({ maxModules: 1 });
    cache.add("a", source("a", "1"));
    cache.add("b", source("b", "1"));
    assertEquals(cache.get("a")?.code, "1");
    assertEquals(cache.get("b"), undefined);
  });
});
