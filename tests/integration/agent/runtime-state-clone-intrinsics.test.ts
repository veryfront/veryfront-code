import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("keeps unknown runtime state opaque after an unclassified host clone failure", async () => {
  const original = globalThis.structuredClone;
  let attempts = 0;
  try {
    globalThis.structuredClone = () => {
      attempts++;
      throw new TypeError("Unclassified clone failure");
    };
    const { cloneRuntimeStateMutableData } = await import(
      `#veryfront/agent/runtime/runtime-state-clone.ts?failure=${crypto.randomUUID()}`
    );
    attempts = 0;
    let probes = 0;
    const source = new Proxy({}, {
      getPrototypeOf() {
        probes++;
        return Object.prototype;
      },
    });
    assertStrictEquals(cloneRuntimeStateMutableData(source, false), source);
    assertEquals(attempts, 1);
    assertEquals(probes, 0);
  } finally {
    globalThis.structuredClone = original;
  }
});
