import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DOCUMENTED_ERRORS } from "./documented-errors.ts";
import { ERROR_REGISTRY } from "./error-registry.ts";
import { INTEGRATION_TOOL_CALL_REFUSED } from "./integration-tool-call-refused.ts";

describe("documented errors", () => {
  it("list a refused integration tool call, which is not a public error", () => {
    const { slug } = INTEGRATION_TOOL_CALL_REFUSED;
    assertStrictEquals(DOCUMENTED_ERRORS[slug], INTEGRATION_TOOL_CALL_REFUSED);
    assertEquals(Object.hasOwn(ERROR_REGISTRY, slug), false);
  });
});
