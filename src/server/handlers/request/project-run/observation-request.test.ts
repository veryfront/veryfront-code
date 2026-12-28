import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isSafeErrorCode, readRejectionCode } from "./observation-request.ts";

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

describe("isSafeErrorCode", () => {
  it("accepts short machine identifiers", () => {
    for (const code of ["RUN_STORE_UNAVAILABLE", "http.502", "a:b-c_d"]) {
      assertEquals(isSafeErrorCode(code), true);
    }
  });

  it("rejects anything that could carry text, a path or a URL", () => {
    const values: unknown[] = [
      "",
      "1ABC",
      "has space",
      "postgres://user:pw@db.internal/x",
      "/internal/runtime.ts",
      "user@example.com",
      "A".repeat(65),
      undefined,
      42,
      { code: "X" },
    ];
    for (const value of values) assertEquals(isSafeErrorCode(value), false);
  });
});
