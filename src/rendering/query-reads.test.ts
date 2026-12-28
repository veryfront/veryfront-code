import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { QueryReads } from "./query-reads.ts";

type Query = Record<string, string>;

describe("rendering/query-reads", () => {
  const cases: Array<[string, (query: Query) => unknown, boolean]> = [
    ["no read", () => undefined, true],
    ["a param that the key holds", (query) => query.q, true],
    ["a param that the key leaves out", (query) => query.utm_source, false],
    ["the same param in other letters", (query) => query.UTM_Source, false],
    ["a check for the param", (query) => "gclid" in query, false],
    ["an own-property check", (query) => Object.hasOwn(query, "gclid"), false],
    ["a list of all params", (query) => Object.keys(query), false],
    ["a copy", (query) => ({ ...query }), false],
    ["a JSON text", (query) => JSON.stringify(query), false],
  ];
  for (const [name, read, ignores] of cases) {
    it(`${ignores ? "shares" : "doesn't share"} a page after ${name}`, () => {
      const reads = new QueryReads();
      reads.expectPage();
      read(reads.watchRouter({ q: "1" }));
      assertEquals(reads.ignoresLeftOutParams, ignores);
    });
  }

  it("hands the values on unchanged", () => {
    const query = new QueryReads().watchRouter({ q: "1", utm_source: "a" });
    assertEquals({ ...query }, { q: "1", utm_source: "a" });
  });

  it("follows the project's own policy", () => {
    const listed = new QueryReads({ policy: "include-list", params: ["q"] });
    listed.watchRouter({}).q;
    assertEquals(listed.ignoresLeftOutParams, true);
    listed.watchRouter({}).sort;
    assertEquals(listed.ignoresLeftOutParams, false);
  });

  it("doesn't share a page whose router wasn't watched", () => {
    const reads = new QueryReads();
    reads.watch({});
    assertEquals(reads.ignoresLeftOutParams, true);
    reads.expectPage();
    assertEquals(reads.ignoresLeftOutParams, false);
  });
});
