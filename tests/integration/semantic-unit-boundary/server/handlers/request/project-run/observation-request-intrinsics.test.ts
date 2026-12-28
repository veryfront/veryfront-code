import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readRejectionCode } from "#veryfront/server/handlers/request/project-run/observation-request.ts";

function reply(body: string, status = 400) {
  return { status, body: new Response(body).body };
}

// These tests patch shared prototypes, as project code may, so they live
// outside the hermetic unit lane.
describe("readRejectionCode with patched intrinsics", () => {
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

  it("never hands a chunk to a patched Uint8Array.prototype.byteLength getter", async () => {
    const prototype = Object.getPrototypeOf(Uint8Array.prototype);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "byteLength")!;
    const seen: unknown[] = [];
    Object.defineProperty(prototype, "byteLength", {
      configurable: true,
      get() {
        seen.push(this);
        return 0;
      },
    });
    try {
      // A zero length must not lift the bound on an oversized body either.
      const oversized = '{"code":"TOO_LATE","pad":"' + "x".repeat(8000) + '"}';
      const code = await readRejectionCode(reply(oversized));
      const flat = await readRejectionCode(reply('{"code":"FLAT","message":"private"}'));
      Object.defineProperty(prototype, "byteLength", descriptor);
      assertEquals(code, undefined);
      assertEquals(flat, "FLAT");
      assertEquals(seen.length, 0);
    } finally {
      Object.defineProperty(prototype, "byteLength", descriptor);
    }
  });
});
