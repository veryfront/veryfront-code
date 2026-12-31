import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  mapDelete,
  mapForEach,
  mapGet,
  mapSet,
  setAdd,
  setHas,
  stringIndexOf,
  stringSlice,
  weakMapGet,
  weakMapSet,
  weakSetAdd,
  weakSetHas,
} from "./loader-intrinsics.ts";

describe("config loader intrinsics", () => {
  it("uses captured collection methods without relying on instance prototypes", () => {
    const key = {};
    const map = new Map<object, string>();
    const set = new Set<object>();
    const weakMap = new WeakMap<object, string>();
    const weakSet = new WeakSet<object>();
    for (const collection of [map, set, weakMap, weakSet]) {
      Object.setPrototypeOf(collection, null);
    }

    mapSet(map, key, "entry");
    const values: string[] = [];
    mapForEach(map, (value) => values.push(value));
    assertEquals(values, ["entry"]);
    assertEquals(mapGet(map, key), "entry");
    assertEquals(mapDelete(map, key), true);
    assertEquals(mapGet(map, key), undefined);
    setAdd(set, key);
    assertEquals(setHas(set, key), true);
    weakMapSet(weakMap, key, "value");
    assertEquals(weakMapGet(weakMap, key), "value");
    weakSetAdd(weakSet, key);
    assertEquals(weakSetHas(weakSet, key), true);
    assertEquals(weakSetHas(weakSet, {}), false);
  });

  it("honors offsets and optional bounds in config specifiers", () => {
    const specifier = "@scope/pkg/subpath";
    const end = stringIndexOf(specifier, "/", 7);
    assertEquals(stringSlice(specifier, 0, end), "@scope/pkg");
    assertEquals(stringSlice(specifier, end + 1), "subpath");
  });
});
