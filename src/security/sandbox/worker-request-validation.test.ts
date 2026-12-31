import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  arrayElement,
  readDataProperty,
  readOptionalDataProperty,
  requireDenseArray,
  requirePlainDataRecord,
  requireRecordShape,
  requireString,
  snapshotStringRecord,
} from "./worker-request-validation.ts";

describe("worker request validation", () => {
  it("distinguishes missing fields from own undefined values on a null prototype", () => {
    const record = requireRecordShape(
      { __proto__: null, id: "abc", value: undefined },
      ["id"],
      ["value", "other"],
      "payload",
    );
    assertEquals(readDataProperty(record, "id"), "abc");
    assertEquals(readOptionalDataProperty(record, "value"), { present: true, value: undefined });
    assertEquals(readOptionalDataProperty(record, "other"), { present: false });
    assertThrows(
      () => readDataProperty(record, "other"),
      TypeError,
      "Invalid worker request other",
    );
  });

  it("rejects unexpected, missing and hidden keys", () => {
    const parse = (input: unknown) => requireRecordShape(input, ["id"], ["name"], "payload");
    assertThrows(() => parse({ id: 1, extra: true }), TypeError);
    assertThrows(() => parse({ name: "test" }), TypeError);
    assertThrows(() => parse({ id: 1, [Symbol("hidden")]: 2 }), TypeError);
    assertThrows(() => parse(Object.defineProperty({ id: 1 }, "hidden", { value: 2 })), TypeError);
  });

  it("rejects proxies and accessors without running project code", () => {
    const unexpected = (): never => {
      throw new Error("project hook ran");
    };
    const traps = { getPrototypeOf: unexpected, ownKeys: unexpected, get: unexpected };
    const accessor = { enumerable: true, get: unexpected };
    const record = Object.defineProperty({}, "id", accessor);
    const array = Object.defineProperty([], "0", accessor);
    assertThrows(() => requirePlainDataRecord(new Proxy({}, traps), "payload"), TypeError);
    assertThrows(() => requirePlainDataRecord(record, "payload"), TypeError);
    assertThrows(() => requireDenseArray(new Proxy([], traps), "items"), TypeError);
    assertThrows(() => requireDenseArray(array, "items"), TypeError);
  });

  it("accepts dense arrays up to the field limit and rejects gaps or extra properties", () => {
    const values = requireDenseArray(["a", "b"], "items", 2);
    assertEquals(arrayElement(values, 1, "items"), "b");
    assertThrows(() => requireDenseArray(values, "items", 1), TypeError);
    const sparse: string[] = [];
    sparse[1] = "b";
    assertThrows(() => requireDenseArray(sparse, "items"), TypeError);
    assertThrows(() => requireDenseArray(Object.assign([], { extra: 1 }), "items"), TypeError);
  });

  it("enforces string bounds and reports policy errors without field details", () => {
    assertEquals(requireString("abc", "id", 3), "abc");
    assertThrows(() => requireString("abcd", "id", 3), TypeError, "Invalid worker request id");
    assertThrows(() => requireString("", "id", 3, false), TypeError);
    assertThrows(
      () => requireString(null, "sourceIntegrationPolicy.mode"),
      TypeError,
      "Invalid source integration policy manifest",
    );
  });
});

describe("worker string collection snapshots", () => {
  it("copies string records and array values under one budget", () => {
    assertEquals(
      snapshotStringRecord({ a: "1", b: ["2", "3"] }, "params", true),
      { a: "1", b: ["2", "3"] },
    );
    assertThrows(
      () => snapshotStringRecord({ a: ["1"] }, "cookies", false),
      TypeError,
      "Invalid worker request cookies",
    );
    assertThrows(
      () => snapshotStringRecord({ a: "1", b: "2" }, "headers", false, undefined, 3),
      TypeError,
      "Invalid worker request headers",
    );
  });
});
