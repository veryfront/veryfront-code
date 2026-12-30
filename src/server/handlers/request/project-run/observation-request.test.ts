import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  captureOperatorFailureCodes,
  type OperatorFailureCapture,
} from "#veryfront/observability/operator-failure-code.test-helpers.ts";
import { readRejectionCode, recordGenericObservationFailureCode } from "./observation-request.ts";

function reply(body: string | null, status = 400) {
  return { status, body: body === null ? null : new Response(body).body };
}

describe("readRejectionCode", () => {
  it("returns the code of a flat error body", async () => {
    assertEquals(
      await readRejectionCode(reply('{"code":"RUN_EVENT_NOT_ALLOWED","message":"secret text"}')),
      "RUN_EVENT_NOT_ALLOWED",
    );
  });

  it("returns the code of a nested error body", async () => {
    assertEquals(
      await readRejectionCode(reply('{"error":{"code":"validation-failed","message":"x"}}')),
      "validation-failed",
    );
  });

  it("never returns message text or an unsafe code", async () => {
    assertEquals(await readRejectionCode(reply('{"message":"token abc123"}')), undefined);
    assertEquals(await readRejectionCode(reply('{"code":"has spaces and secret"}')), undefined);
    assertEquals(await readRejectionCode(reply('{"code":"' + "A".repeat(80) + '"}')), undefined);
  });

  it("ignores empty, non-JSON and oversized bodies", async () => {
    assertEquals(await readRejectionCode(reply(null)), undefined);
    assertEquals(await readRejectionCode(reply("<html>bad gateway</html>", 502)), undefined);
    assertEquals(
      await readRejectionCode(reply('{"code":"TOO_LATE","pad":"' + "x".repeat(8000) + '"}')),
      undefined,
    );
  });
});

describe("recordGenericObservationFailureCode", () => {
  let capture: OperatorFailureCapture | undefined;
  afterEach(() => capture?.restore());

  function captureOperator() {
    capture = captureOperatorFailureCodes();
    return capture;
  }

  it("logs the code and records it on the active span", () => {
    const { logs, events } = captureOperator();
    recordGenericObservationFailureCode("RUN_CONTEXT_UNAVAILABLE");
    assertEquals(logs.length, 1);
    assertEquals(JSON.stringify(logs).includes("RUN_CONTEXT_UNAVAILABLE"), true);
    assertEquals(events.length, 1);
    assertEquals(JSON.stringify(events).includes("RUN_CONTEXT_UNAVAILABLE"), true);
  });

  it("neither logs nor records a token, a connection string or other text", () => {
    const { logs, events } = captureOperator();
    const values: unknown[] = [
      "sk-ant-abc123DEF",
      "ghp_AbC123",
      "AKIAIOSFODNN7EXAMPLE",
      "db.internal:5432",
      "postgres:hunter2",
      "postgres://user:pw@db.internal/x",
      "Run failed: private detail",
      "lower_case_code",
      "SINGLEWORD",
      `${"A".repeat(40)}_${"B".repeat(40)}`,
      undefined,
      42,
    ];
    for (const value of values) recordGenericObservationFailureCode(value);
    assertEquals(logs, []);
    assertEquals(events, []);
  });
});
