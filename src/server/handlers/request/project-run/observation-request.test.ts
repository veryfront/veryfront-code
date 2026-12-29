import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { afterEach } from "#veryfront/testing/bdd.ts";
import {
  _resetShimForTests,
  setGlobalActiveSpanAccessor,
} from "#veryfront/observability/tracing/api-shim.ts";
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
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  afterEach(() => {
    Object.assign(console, originalConsole);
    _resetShimForTests();
  });

  function capture() {
    const logs: unknown[][] = [];
    const events: Array<{ name: string; attributes: unknown }> = [];
    const sink = (...args: unknown[]) => {
      logs.push(args);
    };
    console.log = sink;
    console.warn = sink;
    console.error = sink;
    const span = {
      addEvent: (name: string, attributes?: unknown) => events.push({ name, attributes }),
      setAttribute: () => {},
      isRecording: () => true,
    };
    setGlobalActiveSpanAccessor({
      getActiveSpan: () => span as never,
      getSpan: () => span as never,
    });
    return { logs, events };
  }

  it("logs the code and records it on the active span", () => {
    const { logs, events } = capture();
    recordGenericObservationFailureCode("RUN_CONTEXT_UNAVAILABLE");
    assertEquals(logs.length, 1);
    assertEquals(JSON.stringify(logs).includes("RUN_CONTEXT_UNAVAILABLE"), true);
    assertEquals(events.length, 1);
    assertEquals(JSON.stringify(events).includes("RUN_CONTEXT_UNAVAILABLE"), true);
  });

  it("neither logs nor records a token, a connection string or other text", () => {
    const { logs, events } = capture();
    const values: unknown[] = [
      "sk-ant-abc123DEF",
      "ghp_AbC123",
      "AKIAIOSFODNN7EXAMPLE",
      "db.internal:5432",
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
