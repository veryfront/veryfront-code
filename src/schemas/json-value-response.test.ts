import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  boundedJsonByteLength,
  JSON_VALUE_MAX_DEPTH,
  JSON_VALUE_MAX_NODES,
  snapshotBoundedJsonValue,
  snapshotBoundedJsonValueWithByteLength,
  snapshotBoundedParsedJsonValue,
} from "./json-value.ts";

describe("byte-bounded parsed JSON snapshots", () => {
  it("matches TextEncoder byte counts across UTF-16 boundaries and surrogate combinations", () => {
    const encoder = new TextEncoder();
    const verify = (value: string) => {
      assertEquals(boundedJsonByteLength(value), encoder.encode(JSON.stringify(value)).byteLength);
      const decodedBytes = encoder.encode(value).byteLength + 2;
      assertEquals(snapshotBoundedParsedJsonValue(value, decodedBytes).success, true);
      assertEquals(snapshotBoundedParsedJsonValue(value, decodedBytes - 1).success, false);
    };
    for (let code = 0; code <= 0xffff; code++) verify(String.fromCharCode(code));
    let state = 0x12345678;
    for (let sample = 0; sample < 2000; sample++) {
      let value = "";
      for (let index = 0; index < 12; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        value += String.fromCharCode(state >>> 16);
      }
      verify(value);
    }
    for (const value of ["😀", "\ud800\ud800\udc00", "\udc00\ud800", "é中😀", "\udbff\udfff"]) {
      verify(value);
    }
  });
  it("keeps authored string and aggregate defaults unchanged", () => {
    const large = "a".repeat(1400000);
    assertEquals(snapshotBoundedJsonValue({ data: large }).success, false);
    assertEquals(snapshotBoundedParsedJsonValue({ data: large }, 4 * 1024 * 1024).success, true);
    const many = Array.from({ length: 6 }, () => "a".repeat(900000));
    assertEquals(snapshotBoundedJsonValue(many).success, false);
    assertEquals(snapshotBoundedParsedJsonValue(many, 16 * 1024 * 1024).success, true);
  });
  it("does not count normalized numeric spellings as additional source bytes", () => {
    const source = '{"values":[1e20,1e20,1e20]}';
    assertEquals(
      snapshotBoundedParsedJsonValue(
        JSON.parse(source),
        new TextEncoder().encode(source).byteLength,
      ).success,
      true,
    );
  });
  it("preserves prototype, accessor, cycle, depth, node and key rejection", () => {
    let access = 0;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        access++;
        return "private";
      },
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let deep: unknown = {};
    for (let index = 0; index < 130; index++) deep = { nested: deep };
    const invalid = [
      Object.create({ inherited: true }),
      accessor,
      cyclic,
      deep,
      Array(100001).fill(null),
      { ["k".repeat(16385)]: true },
      { value: Infinity },
    ];
    for (const input of invalid) {
      assertEquals(snapshotBoundedParsedJsonValue(input, 16 * 1024 * 1024).success, false);
    }
    assertEquals(access, 0);
  });
  it("rejects invalid source budgets and decoded data above the declared source budget", () => {
    for (const budget of [0, -1, Infinity, NaN, 1.5]) {
      assertEquals(snapshotBoundedParsedJsonValue({}, budget).success, false);
    }
    assertEquals(snapshotBoundedParsedJsonValue({ data: "a".repeat(100) }, 50).success, false);
  });
});

describe("snapshots that report their own serialized size", () => {
  const encoder = new TextEncoder();

  it("reports the size a caller would have measured by reserializing the snapshot", () => {
    const values: unknown[] = [
      {},
      [],
      null,
      0,
      "",
      { type: "object", properties: { id: { type: "string" }, tags: { type: "array" } } },
      [1, "two", true, null, { nested: { deep: ["é中😀"] } }],
      { 'key with "quotes" and \\ escapes': "value\nwith\tcontrolcharacters" },
      { unicode: "é中😀􏿿" },
    ];
    for (const value of values) {
      const snapshot = snapshotBoundedJsonValueWithByteLength(value);
      const plain = snapshotBoundedJsonValue(value);
      assertEquals(snapshot.success, true);
      assertEquals(plain.success, true);
      if (!snapshot.success || !plain.success) continue;
      assertEquals(
        snapshot.serializedBytes,
        encoder.encode(JSON.stringify(snapshot.value)).byteLength,
      );
      assertEquals(snapshot.value, plain.value);
      assertEquals(snapshot.serializedBytes, boundedJsonByteLength(value));
    }
  });

  it("captures sibling descriptors before visiting children in schema order", () => {
    const reads: string[] = [];
    const observe = <T extends object>(label: string, value: T) =>
      new Proxy(value, {
        getOwnPropertyDescriptor(target, key) {
          reads.push(`${label}.${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
    const nested = observe("item", { type: "string" });
    const fields = observe("fields", [nested, { type: "number" }]);
    const schema = observe("schema", { anyOf: fields, required: ["name"] });
    const result = snapshotBoundedJsonValue(schema);
    assertEquals(reads, [
      "schema.anyOf",
      "schema.required",
      "fields.length",
      "fields.0",
      "fields.1",
      "item.type",
    ]);
    nested.type = "changed";
    assertEquals(result, {
      success: true,
      value: { anyOf: [{ type: "string" }, { type: "number" }], required: ["name"] },
    });
    assertEquals(snapshotBoundedJsonValue({ anyOf: [{ type: Infinity }, undefined] }), {
      success: false,
      path: ["anyOf", 0, "type"],
    });
  });

  it("applies narrower structural budgets during the size walk", () => {
    const value = { items: [null, 1] };
    const snapshot = (maxDepth: number, maxNodes: number) =>
      snapshotBoundedJsonValueWithByteLength(value, 128, 128, { maxDepth, maxNodes });
    assertEquals(snapshot(2, 4), snapshotBoundedJsonValueWithByteLength(value));
    assertEquals(snapshot(1, 4), { success: false, path: ["items", 0] });
    assertEquals(snapshot(2, 3), { success: false, path: ["items", 1] });
    assertEquals(snapshot(2, 0), { success: false, path: [] });
    assertEquals(snapshot(JSON_VALUE_MAX_DEPTH + 1, 4), { success: false, path: [] });
    assertEquals(snapshot(2, JSON_VALUE_MAX_NODES + 1), { success: false, path: [] });
    for (const invalid of [-1, 1.5, NaN, Infinity]) {
      assertEquals(snapshot(invalid, 4), { success: false, path: [] });
      assertEquals(snapshot(2, invalid), { success: false, path: [] });
    }
  });

  it("keeps decoded and escaped budgets separate for schema keys and values", () => {
    const key = 'field"\\\u0000\ud800';
    const text = '\b\t\n\f\r\u001f"\\é中😀\udc00';
    const schema = { [key]: text };
    const exact = encoder.encode(JSON.stringify(schema)).length;
    const raw = encoder.encode(text).length;
    const decoded = encoder.encode(key).length + raw + 7;
    const failure = { success: false, path: [key] } as const;
    assertEquals(snapshotBoundedJsonValueWithByteLength(schema, raw, exact), {
      success: true,
      value: schema,
      serializedBytes: exact,
    });
    assertEquals(snapshotBoundedJsonValue(schema, raw - 1, exact), failure);
    assertEquals(snapshotBoundedJsonValue(schema, raw, exact - 1), failure);
    assertEquals(snapshotBoundedParsedJsonValue(schema, decoded).success, true);
    assertEquals(snapshotBoundedParsedJsonValue(schema, decoded - 1), failure);
  });

  it("rejects exactly what the plain snapshot rejects, with the same path", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const invalid: unknown[] = [
      cyclic,
      { value: Infinity },
      Object.create({ inherited: true }),
      { nested: { data: "a".repeat(1400000) } },
    ];
    for (const value of invalid) {
      const plain = snapshotBoundedJsonValue(value);
      const sized = snapshotBoundedJsonValueWithByteLength(value);
      assertEquals(sized.success, false);
      assertEquals(plain.success, false);
      if (sized.success || plain.success) continue;
      assertEquals(sized.path, plain.path);
    }
  });

  it("copies keys the prototype chain answers to as plain own data properties", () => {
    // `__proto__` is the native instance of the hazard a plain write carries:
    // on a runtime that keeps Object.prototype's accessor, assigning it would
    // reparent the copy instead of creating the property. `toString` and
    // `constructor` are inherited data properties, which must be shadowed by
    // own ones rather than read through. This test deliberately pollutes
    // nothing: a unit test that mutates a shared intrinsic is not hermetic.
    const source = '{"__proto__":{"polluted":true},"toString":"own","constructor":1,"kept":[2,3]}';
    const parsed = JSON.parse(source) as Record<string, unknown>;
    const snapshot = snapshotBoundedJsonValue(parsed);
    assertEquals(snapshot.success, true);
    if (!snapshot.success) return;
    const copy = snapshot.value as Record<string, unknown>;
    assertEquals(Object.getPrototypeOf(copy), Object.prototype);
    assertEquals(Object.keys(copy), ["__proto__", "toString", "constructor", "kept"]);
    for (const key of ["__proto__", "toString", "constructor", "kept"]) {
      assertEquals(Object.getOwnPropertyDescriptor(copy, key), {
        value: parsed[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    // Array elements are always defined rather than written, since
    // Array.prototype can be reparented, and must look the same either way.
    assertEquals(Object.getOwnPropertyDescriptor(copy.kept as unknown[], "0"), {
      value: 2,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    assertEquals(({} as Record<string, unknown>).polluted, undefined);
    assertEquals(JSON.stringify(copy), JSON.stringify(parsed));
  });

  it("rejects invalid ceilings without walking the value", () => {
    let access = 0;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        access++;
        return "private";
      },
    });
    for (const limit of [0, -1, Infinity, NaN, 1.5]) {
      assertEquals(snapshotBoundedJsonValueWithByteLength(accessor, limit).success, false);
      assertEquals(snapshotBoundedJsonValueWithByteLength(accessor, 1024, limit).success, false);
    }
    assertEquals(access, 0);
  });
});
