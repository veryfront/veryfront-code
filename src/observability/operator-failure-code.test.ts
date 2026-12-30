import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isOperatorErrorCode, recordOperatorFailureCode } from "./operator-failure-code.ts";
import {
  captureOperatorFailureCodes,
  type OperatorFailureCapture,
} from "./operator-failure-code.test-helpers.ts";

const site = { logMessage: "test failure", spanEvent: "test.failure" };

describe("recordOperatorFailureCode", () => {
  let capture: OperatorFailureCapture | undefined;
  afterEach(() => capture?.restore());

  it("logs the code and records it under the site's span event", () => {
    capture = captureOperatorFailureCodes();
    recordOperatorFailureCode("RUN_CONTEXT_UNAVAILABLE", site);
    assertEquals(capture.logs.length, 1);
    assertEquals(JSON.stringify(capture.logs).includes("RUN_CONTEXT_UNAVAILABLE"), true);
    assertEquals(capture.events, [{
      name: "test.failure",
      attributes: { "error.code": "RUN_CONTEXT_UNAVAILABLE" },
    }]);
  });

  it("drops a value that is not a platform code", () => {
    capture = captureOperatorFailureCodes();
    for (const value of ["sk-ant-abc123DEF", "db.internal:5432", "SINGLEWORD", undefined]) {
      assertEquals(isOperatorErrorCode(value), false);
      recordOperatorFailureCode(value, site);
    }
    assertEquals(capture.logs, []);
    assertEquals(capture.events, []);
  });
});
