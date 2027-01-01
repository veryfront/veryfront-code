import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";
import { RUN_OUTPUT_LIMIT_BYTES } from "#veryfront/task/run-output-limit.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createExecutionFailure,
  createInputValidationFailure,
  enforceRunOutputLimit,
} from "./execute-response.ts";

describe("project run execution responses", () => {
  it("uses the measured result for both the returned response and the wire", () => {
    let calls = 0;
    const result = { toJSON: () => ++calls };
    const artifacts = [{ id: "report" }];
    const { response, wireJson } = enforceRunOutputLimit({ success: true, result, artifacts });
    assertEquals(calls, 1);
    assertEquals(response, { success: true, result: 1, artifacts });
    assertEquals(JSON.parse(wireJson), response);
  });

  it("omits an undefined result on the wire", () => {
    const { wireJson } = enforceRunOutputLimit({ success: true, result: undefined });
    assertEquals(JSON.parse(wireJson), { success: true });
  });

  it("replaces oversized successes but preserves an existing failure", () => {
    const result = "x".repeat(RUN_OUTPUT_LIMIT_BYTES - 1);
    const limited = enforceRunOutputLimit({ success: true, result });
    assertEquals(limited.response.success, false);
    assertEquals(limited.response.error_code, "OUTPUT_TOO_LARGE");
    assertEquals(limited.response.error_detail, {
      size_bytes: RUN_OUTPUT_LIMIT_BYTES + 1,
      limit_bytes: RUN_OUTPUT_LIMIT_BYTES,
    });
    assertEquals("result" in limited.response, false);
    assertEquals(JSON.parse(limited.wireJson), limited.response);

    const failure = createExecutionFailure(new Error("execution failed"), 15);
    assertEquals(failure, {
      success: false,
      error: "execution failed",
      logs: null,
      duration_ms: 15,
    });
    const failed = enforceRunOutputLimit({ ...failure, result });
    assertEquals(failed.response, failure);
    assertEquals(JSON.parse(failed.wireJson), failure);
  });

  it("reports structured input errors only for validation failures with details", () => {
    const errors = [{ path: "/name", message: "Required" }];
    const error = INPUT_VALIDATION_FAILED.create({ detail: "Missing name", context: { errors } });
    const failure = createInputValidationFailure(error, 7);
    assertEquals(failure, {
      success: false,
      error: error.message,
      error_code: "INPUT_VALIDATION_FAILED",
      error_detail: { errors },
      logs: null,
      duration_ms: 7,
    });
    assertEquals(JSON.parse(enforceRunOutputLimit(failure!).wireJson), failure);
    assertEquals(createInputValidationFailure(new Error("unrelated"), 7), null);
    assertEquals(
      createInputValidationFailure(INPUT_VALIDATION_FAILED.create({ detail: "invalid" }), 7),
      null,
    );
  });
});
