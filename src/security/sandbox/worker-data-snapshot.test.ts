import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { notFound, redirect } from "#veryfront/data/helpers.ts";
import {
  type DataSnapshotBudget,
  snapshotDataResultForBoundary,
  snapshotStructuredDataRecord,
} from "./worker-data-snapshot.ts";

function freshBudget(): DataSnapshotBudget {
  return { nodes: 0, utf8Bytes: 0 };
}

describe("worker data snapshot", () => {
  it("copies plain structured data into fresh objects", () => {
    const input = { title: "hi", items: [1, true, null, { nested: "x" }] };
    const snapshot = snapshotStructuredDataRecord(input, freshBudget());
    assertEquals(snapshot, input);
    assert(snapshot !== input);
    assert(snapshot.items !== input.items);
  });

  it("rejects values structured data cannot carry", () => {
    for (const value of [{ n: Number.NaN }, { f: () => 1 }, { d: new Date(0) }, [1], "text"]) {
      assertThrows(
        () => snapshotStructuredDataRecord(value, freshBudget()),
        TypeError,
        "Invalid worker request render data",
      );
    }
  });

  it("rejects data nested past the depth limit", () => {
    let value: Record<string, unknown> = {};
    const root = value;
    for (let depth = 0; depth < 70; depth++) {
      const child: Record<string, unknown> = {};
      value.child = child;
      value = child;
    }
    assertThrows(
      () => snapshotStructuredDataRecord(root, freshBudget()),
      TypeError,
      "Invalid worker request render data",
    );
  });

  it("charges every node to the shared budget", () => {
    const budget = freshBudget();
    snapshotStructuredDataRecord({ a: "ab", b: [1, 2] }, budget);
    assertEquals(budget.nodes, 7);
    assertEquals(budget.utf8Bytes, 4);
  });

  it("keeps a redirect and drops props beside it", () => {
    assertEquals(
      snapshotDataResultForBoundary({
        props: { ignored: true },
        redirect: { destination: "/next", permanent: true },
        revalidate: 5,
      }),
      { redirect: { destination: "/next", permanent: true } },
    );
  });

  it("accepts the results redirect() and notFound() return", () => {
    const metadata = {
      headers: { "x-route": "moved" },
      cookies: [{ name: "seen", value: "1", path: "/" }],
    };
    for (
      const [result, expected] of [
        [redirect("/next"), { redirect: { destination: "/next", permanent: false } }],
        [
          redirect("/next", true, metadata),
          { redirect: { destination: "/next", permanent: true }, ...metadata },
        ],
        [notFound(), { notFound: true }],
        [notFound(metadata), { notFound: true, ...metadata }],
      ] as const
    ) {
      const snapshot = snapshotDataResultForBoundary(result);
      assertEquals(snapshot, expected);
      assertEquals(Object.getOwnPropertySymbols(snapshot), []);
    }
  });

  it("still rejects a result carrying any other hidden key", () => {
    for (const key of [Symbol("other"), "hidden"]) {
      for (const result of [{ props: {} }, redirect("/next"), notFound()]) {
        assertThrows(
          () => snapshotDataResultForBoundary(Object.defineProperty(result, key, { value: 1 })),
          TypeError,
          "Invalid isolated data result",
        );
      }
    }
  });

  it("rejects an accessor on a control result without running it", () => {
    let reads = 0;
    const result = Object.defineProperty(redirect("/next"), "headers", {
      enumerable: true,
      get() {
        reads++;
        return { "x-route": "moved" };
      },
    });
    assertThrows(
      () => snapshotDataResultForBoundary(result),
      TypeError,
      "Invalid isolated data result",
    );
    assertEquals(reads, 0);
  });

  it("keeps props, revalidate, headers and cookies of a content result", () => {
    assertEquals(
      snapshotDataResultForBoundary({
        props: { title: "hi" },
        revalidate: false,
        headers: { "x-one": "1" },
        cookies: [{ name: "a", value: "b", sameSite: "lax", maxAge: 60, httpOnly: true }],
        unknown: "dropped",
      }),
      {
        props: { title: "hi" },
        revalidate: false,
        headers: { "x-one": "1" },
        cookies: [{ name: "a", value: "b", sameSite: "lax", maxAge: 60, httpOnly: true }],
      },
    );
  });

  it("reports every malformed result as an invalid isolated data result", () => {
    for (
      const value of [
        null,
        { notFound: "yes" },
        { revalidate: -1 },
        { redirect: {} },
        { cookies: [{ name: "a", value: "b", sameSite: "sometimes" }] },
        { props: { n: Number.POSITIVE_INFINITY } },
      ]
    ) {
      assertThrows(
        () => snapshotDataResultForBoundary(value),
        TypeError,
        "Invalid isolated data result",
      );
    }
  });
});
