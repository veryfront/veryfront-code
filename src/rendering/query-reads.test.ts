import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { QueryReads } from "./query-reads.ts";

describe("rendering/query-reads", () => {
  it("shares a page whose components don't take the query", () => {
    const reads = new QueryReads();
    reads.expectPage();
    reads.watchQuery();
    assertEquals(reads.ignoresLeftOutParams, true);
  });

  it("doesn't share a page once a component takes the query", () => {
    const reads = new QueryReads();
    reads.expectPage();
    reads.watchQuery()();
    assertEquals(reads.ignoresLeftOutParams, false);
  });

  it("doesn't share a page whose router wasn't watched", () => {
    const reads = new QueryReads();
    assertEquals(reads.ignoresLeftOutParams, true);
    reads.expectPage();
    assertEquals(reads.ignoresLeftOutParams, false);
  });
});
