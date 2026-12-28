import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readRejectionCode } from "./observation-request.ts";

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

  it("never hands the parsed body to a patched Object.prototype getter", async () => {
    const seen: unknown[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "error");
    Object.defineProperty(Object.prototype, "error", {
      configurable: true,
      get() {
        seen.push(this);
        return { code: "INJECTED" };
      },
    });
    try {
      assertEquals(
        await readRejectionCode(reply('{"code":42,"message":"private detail"}')),
        undefined,
      );
      assertEquals(seen.length, 0);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "error", descriptor);
      else delete (Object.prototype as Record<string, unknown>).error;
    }
  });

  it("keeps the code pattern when RegExp.prototype.test is patched", async () => {
    const test = RegExp.prototype.test;
    RegExp.prototype.test = () => true;
    try {
      assertEquals(await readRejectionCode(reply('{"code":"has spaces and secret"}')), undefined);
    } finally {
      RegExp.prototype.test = test;
    }
  });
});
