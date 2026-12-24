import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  boundedJsonByteLength,
  snapshotBoundedJsonValue,
  snapshotBoundedJsonValueWithByteLength,
  snapshotBoundedParsedJsonValue,
  utf8ByteLength,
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

  it("counts UTF-8 bytes for a string without encoding it", () => {
    const verify = (value: string) =>
      assertEquals(utf8ByteLength(value), encoder.encode(value).byteLength);
    for (let code = 0; code <= 0xffff; code++) verify(String.fromCharCode(code));
    for (const value of ["", "ascii", "é中😀", "\ud800𐀀", "\udc00\ud800", "􏿿"]) {
      verify(value);
    }
  });
});
