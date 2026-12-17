import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";

describe("veryfront/workflow entry", () => {
  it("registers the built-in schema validator when none is registered", async () => {
    const previous = tryResolve<SchemaValidator>("SchemaValidator");
    unregister("SchemaValidator");
    try {
      // A fresh instance of the entry module re-runs its top level, as the
      // first import of veryfront/workflow does in a script outside the runtime.
      await import(`./index.ts?entry=${crypto.randomUUID()}`);
      const validator = tryResolve<SchemaValidator>("SchemaValidator");
      assertExists(validator);
      assertEquals(typeof validator.object, "function");
    } finally {
      unregister("SchemaValidator");
      if (previous !== undefined) register<SchemaValidator>("SchemaValidator", previous);
    }
  });
});
