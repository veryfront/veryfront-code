import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  executorStateJson,
  getExecutorAgentSystemSchema,
  getExecutorStateCapabilityIdsSchema,
} from "./executor-state-schema.ts";

describe("executor state", () => {
  it("disallows transport settings at both provider option levels", () => {
    const schema = getExecutorAgentSystemSchema();
    const accepts = (providerOptions: unknown) =>
      schema.safeParse([{ role: "system", content: "Context", providerOptions }]).success;
    assert(accepts({ provider: { cacheControl: { type: "ephemeral" } } }));
    for (const key of ["Headers", "base_URL", "api-key", "abortSignal"]) {
      assert(!accepts({ [key]: "unexpected" }));
      assert(!accepts({ provider: { [key]: "unexpected" } }));
    }
  });
  it("keeps steering and user text capabilities distinct", () => {
    const schema = getExecutorStateCapabilityIdsSchema();
    assert(schema.safeParse({ projectSteering: "steer", conversationUserText: "text" }).success);
    assert(!schema.safeParse({ projectSteering: "same", conversationUserText: "same" }).success);
  });
  it("detaches snapshots and reports serialization failures with a stable diagnostic", () => {
    const source = { nested: { value: "initial" } };
    const snapshot = executorStateJson(source);
    source.nested.value = "changed";
    assertEquals(snapshot, { nested: { value: "initial" } });
    for (const value of [undefined, 1n]) {
      assertThrows(() => executorStateJson(value), TypeError, "Invalid managed state data");
    }
  });
});
