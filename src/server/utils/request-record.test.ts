import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { requestRecord } from "./request-record.ts";

describe("requestRecord", () => {
  it("keeps own fields and nested references across promise resolution", async () => {
    const nested = { id: "example" };
    const fields = { nested, optional: undefined };
    const result = await Promise.resolve(requestRecord(fields));
    assertEquals(Object.getPrototypeOf(result), null);
    assertStrictEquals(result.nested, nested);
    assertEquals(Object.hasOwn(result, "optional"), true);
    assertEquals(Object.getPrototypeOf(fields), Object.prototype);
  });
});
