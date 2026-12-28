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
});
