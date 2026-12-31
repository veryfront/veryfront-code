import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createOutputSchemaObservationFields,
  isOrdinaryRecordPrototype,
} from "./output-schema-observation.ts";

describe("output schema observation", () => {
  it("passes complete JSON data through without a snapshot envelope", () => {
    const fields = createOutputSchemaObservationFields({ answer: 42, tags: ["a"] });
    assertEquals(fields.objectEncoding, undefined);
    assertEquals(JSON.stringify(fields.object), '{"answer":42,"tags":["a"]}');
    assertEquals(fields.data, fields.object);
  });

  it("wraps partial data in a snapshot envelope with its reasons", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    const fields = createOutputSchemaObservationFields({
      circular,
      ratio: Number.NaN,
      get secret() {
        return "hidden";
      },
    });
    assertEquals(fields.objectEncoding, "snapshot");
    assertEquals(JSON.parse(JSON.stringify(fields.object)), {
      captureStatus: "partial",
      reasons: ["circular", "unsupported_number", "unsupported_property", "accessor_property"],
      value: {
        circular: { name: "loop", self: "[circular]" },
        ratio: "[unsupported number]",
        secret: "[unsupported accessor]",
      },
    });
  });

  it("truncates arrays past the item limit", () => {
    const fields = createOutputSchemaObservationFields(Array.from({ length: 102 }, (_, i) => i));
    const object = fields.object as { reasons: string[]; value: unknown[] };
    assertEquals(object.reasons, ["array_truncated"]);
    assertEquals(object.value.length, 101);
    assertEquals(object.value[100], "[truncated 2 items]");
  });

  it("treats only null, Object.prototype and null-rooted prototypes as ordinary", () => {
    assertEquals(isOrdinaryRecordPrototype(null), true);
    assertEquals(isOrdinaryRecordPrototype(Object.prototype), true);
    assertEquals(isOrdinaryRecordPrototype(Object.create(null)), true);
    assertEquals(isOrdinaryRecordPrototype(Array.prototype), false);
    assertEquals(isOrdinaryRecordPrototype(new Proxy({}, {})), false);
    const nullRootedFunction = function () {
      return undefined;
    };
    Object.setPrototypeOf(nullRootedFunction, null);
    assertEquals(isOrdinaryRecordPrototype(nullRootedFunction), true);
    assertEquals(isOrdinaryRecordPrototype("text"), false);
  });
});
