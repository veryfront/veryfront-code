import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  isOwnDataPropertyDescriptor,
  readOwnDataProperty,
  snapshotOwnDataPropertyArray,
} from "./data-property-descriptor.ts";

const identity = { label: "items", maximumEntries: 3, mapValue: (value: unknown) => value };

describe("agent/runtime/data-property-descriptor", () => {
  it("tells data descriptors from accessors and absent properties", () => {
    assertEquals(isOwnDataPropertyDescriptor(undefined), false);
    assertEquals(isOwnDataPropertyDescriptor({ value: undefined }), true);
    assertEquals(isOwnDataPropertyDescriptor({ get: () => 1 }), false);
  });

  it("reads an own data property", () => {
    assertEquals(readOwnDataProperty({ a: 1 }, "a", "input"), 1);
    assertEquals(readOwnDataProperty({ a: undefined }, "a", "input"), undefined);
  });

  it("returns undefined for a missing optional property and refuses a missing required one", () => {
    assertEquals(readOwnDataProperty({}, "a", "input", false), undefined);
    assertThrows(
      () => readOwnDataProperty({}, "a", "input"),
      TypeError,
      "input.a must be a data property",
    );
  });

  it("refuses inherited values and accessors without invoking them", () => {
    let invoked = false;
    const accessor = Object.defineProperty({}, "a", {
      get() {
        invoked = true;
        return 1;
      },
    });
    assertThrows(
      () => readOwnDataProperty(accessor, "a", "input", false),
      TypeError,
      "data property",
    );
    assertThrows(() => readOwnDataProperty(Object.create({ a: 1 }), "a", "input"), TypeError);
    assertEquals(invoked, false);
  });

  it("refuses non-objects and proxies", () => {
    for (const value of [null, undefined, 1, "a"]) {
      assertThrows(
        () => readOwnDataProperty(value, "a", "input"),
        TypeError,
        "input must be an object",
      );
    }
    assertThrows(
      () => readOwnDataProperty(new Proxy({ a: 1 }, {}), "a", "input"),
      TypeError,
      "input must not be a Proxy",
    );
  });

  it("snapshots an array into a frozen mapped copy", () => {
    const input = [1, 2];
    const snapshot = snapshotOwnDataPropertyArray(input, {
      ...identity,
      mapValue: (value, index) => [index, value],
    });
    assertEquals(snapshot, [[0, 1], [1, 2]]);
    assertEquals(Object.isFrozen(snapshot), true);
    input.push(3);
    assertEquals(snapshot.length, 2);
  });

  it("refuses non-arrays, proxies and arrays over the limit", () => {
    assertThrows(
      () => snapshotOwnDataPropertyArray({ length: 0 }, identity),
      TypeError,
      "items must be an array",
    );
    assertThrows(
      () => snapshotOwnDataPropertyArray(new Proxy([], {}), identity),
      TypeError,
      "items must not be a Proxy",
    );
    assertThrows(
      () => snapshotOwnDataPropertyArray([1, 2, 3, 4], identity),
      RangeError,
      "items may contain at most 3 entries",
    );
  });

  it("refuses holes and accessor entries", () => {
    const holed: number[] = [];
    holed[0] = 1;
    holed[2] = 3;
    assertThrows(
      () => snapshotOwnDataPropertyArray(holed, identity),
      TypeError,
      "items entry 1",
    );
    let invoked = false;
    const withAccessor = [1, 2];
    Object.defineProperty(withAccessor, 0, {
      get() {
        invoked = true;
        return 1;
      },
    });
    assertThrows(
      () => snapshotOwnDataPropertyArray(withAccessor, identity),
      TypeError,
      "items entry 0",
    );
    assertEquals(invoked, false);
  });

  it("propagates an error from the value mapper", () => {
    assertThrows(
      () =>
        snapshotOwnDataPropertyArray([1], {
          ...identity,
          mapValue: () => {
            throw new RangeError("bad entry");
          },
        }),
      RangeError,
      "bad entry",
    );
  });
});
