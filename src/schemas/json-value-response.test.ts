import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  boundedJsonByteLength,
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

  it("writes own data properties that a polluted prototype cannot intercept", () => {
    let intercepted = 0;
    const polluted = ["type", "0", "items"];
    for (const key of polluted) {
      Object.defineProperty(key === "0" ? Array.prototype : Object.prototype, key, {
        configurable: true,
        set() {
          intercepted++;
        },
        get() {
          return "from the prototype";
        },
      });
    }
    Object.defineProperty(Object.prototype, "frozen", {
      configurable: true,
      writable: false,
      value: "from the prototype",
    });
    try {
      const value = { type: "object", frozen: 1, items: [10, 20] };
      const snapshot = snapshotBoundedJsonValue(value);
      assertEquals(snapshot.success, true);
      if (!snapshot.success) return;
      assertEquals(intercepted, 0);
      assertEquals(snapshot.value, value);
      const copy = snapshot.value as Record<string, unknown>;
      for (const key of ["type", "frozen", "items"]) {
        assertEquals(Object.getOwnPropertyDescriptor(copy, key), {
          value: (value as Record<string, unknown>)[key],
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      assertEquals(Object.getOwnPropertyDescriptor(copy.items as unknown[], "0"), {
        value: 10,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } finally {
      for (const key of polluted) {
        delete (key === "0" ? Array.prototype : Object.prototype)[key as never];
      }
      delete (Object.prototype as Record<string, unknown>).frozen;
    }
  });

  it("copies a parsed __proto__ key as an own property without reparenting", () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"kept":1}');
    const snapshot = snapshotBoundedJsonValue(parsed);
    assertEquals(snapshot.success, true);
    if (!snapshot.success) return;
    const copy = snapshot.value as Record<string, unknown>;
    assertEquals(Object.getPrototypeOf(copy), Object.prototype);
    assertEquals(Object.keys(copy), ["__proto__", "kept"]);
    assertEquals(Object.getOwnPropertyDescriptor(copy, "__proto__")?.value, {
      polluted: true,
    });
    assertEquals(({} as Record<string, unknown>).polluted, undefined);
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
