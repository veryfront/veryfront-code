import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseWorkerTaskResult } from "./worker-task-protocol.ts";

describe("task worker validation failures", () => {
  for (const errorCode of ["INPUT_VALIDATION_FAILED", "OUTPUT_VALIDATION_FAILED"] as const) {
    for (const reason of ["invalid", "schema_uncompilable"] as const) {
      it(`preserves ${errorCode} with ${reason} across the worker boundary`, () => {
        const result = {
          success: false,
          error: "Declared schema validation failed",
          errorCode,
          errorDetail: { reason, errors: [{ path: "/confidence", message: "must be number" }] },
          durationMs: 1,
          schemaViolation: null,
        };
        assertEquals(parseWorkerTaskResult(JSON.parse(JSON.stringify(result))), result);
      });
    }
  }
});
