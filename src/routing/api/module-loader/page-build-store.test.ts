import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { PageBuildStore } from "./page-build-store.ts";

const LASTING = { lasting: true };
const SPARE = { lasting: true, spare: true };

/** Room for 10 characters in up to 4 builds. Keys name their project before the slash. */
function createStore() {
  return new PageBuildStore<string>({
    maxEntries: 4,
    maxSizeBytes: 20,
    ttlMs: 1_000,
    lastingMs: 10_000,
    projectOf: (key) => key.split("/")[0]!,
  });
}

const names = (store: PageBuildStore<string>) => [...store.keys()].toSorted();

describe("routing/api/module-loader/page-build-store", () => {
  it("drops lasting builds before any other, the longest unused first", () => {
    const store = createStore();
    store.set("a/visited", "123");
    store.set("a/old", "123", LASTING);
    store.set("b/new", "123", LASTING);
    assertEquals(store.get("a/old"), "123");
    store.set("c/visited", "123");
    assertEquals(names(store), ["a/old", "a/visited", "c/visited"]);
    store.set("d/visited", "1234");
    assertEquals(names(store), ["a/visited", "c/visited", "d/visited"]);
    // Only then the cache drops what was not used for longest.
    store.set("e/visited", "1234");
    assertEquals(names(store), ["d/visited", "e/visited"]);
  });

  it("gives a build from spare time only free room or that of its own project", () => {
    const store = createStore();
    store.set("a/visited", "123");
    store.set("b/kept", "123", SPARE);
    store.set("a/kept", "123", SPARE);
    store.set("c/kept", "12", SPARE);
    assertEquals(names(store), ["a/kept", "a/visited", "b/kept"]);
    store.set("a/next", "1234", SPARE);
    assertEquals(names(store), ["a/next", "a/visited", "b/kept"]);
    // It doesn't fit even without the project's others, so they stay.
    store.set("a/long", "12345", SPARE);
    assertEquals(names(store), ["a/next", "a/visited", "b/kept"]);
  });

  it("counts a replaced build once, and the number of builds", () => {
    const store = createStore();
    store.set("a/1", "123456", SPARE);
    store.set("a/1", "1234567", SPARE);
    assertEquals(store.get("a/1"), "1234567");
    for (const name of ["b/2", "c/3", "d/4", "e/5"]) store.set(name, "", SPARE);
    assertEquals(names(store), ["a/1", "b/2", "c/3", "d/4"]);
    store.set("e/5", "");
    assertEquals([store.size, names(store)], [4, ["b/2", "c/3", "d/4", "e/5"]]);
  });

  it("keeps lasting builds longer, and gives the room of expired ones away", () => {
    using time = new FakeTime();
    const store = createStore();
    store.set("a/visited", "12345");
    store.set("b/kept", "12345", SPARE);
    time.tick(5_000);
    assertEquals(names(store), ["b/kept"]);
    store.set("c/kept", "12345", SPARE);
    assertEquals(names(store), ["b/kept", "c/kept"]);
    time.tick(60_000);
    assertEquals(names(store), []);
  });

  it("drops nothing for a build that is larger than all the room", () => {
    const store = createStore();
    store.set("a/visited", "123");
    store.set("b/kept", "123", SPARE);
    assertEquals(store.set("c/visited", "12345678901"), false);
    assertEquals(names(store), ["a/visited", "b/kept"]);
  });
});
