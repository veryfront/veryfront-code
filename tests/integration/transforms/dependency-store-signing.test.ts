import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { signRequest } from "#veryfront/transforms/dependency-store/sigv4.ts";

const SECRET = "test-secret-key";

describe("dependency store request signing", () => {
  it("signs with the primitives it loaded with, not ones replaced later", async () => {
    const seen: string[] = [];
    const original = TextEncoder.prototype.encode;
    TextEncoder.prototype.encode = function (input?: string): Uint8Array<ArrayBuffer> {
      seen.push(input ?? "");
      return original.call(this, input);
    };
    let signed: Record<string, string>;
    try {
      signed = await signRequest(
        {
          method: "GET",
          url: new URL("https://objects.example.test/dependency-store/blob/abc"),
          headers: {},
          body: new Uint8Array(),
        },
        { accessKeyId: "test-access-key", secretAccessKey: SECRET, region: "test-1" },
      );
    } finally {
      TextEncoder.prototype.encode = original;
    }

    assertEquals(seen.filter((text) => text.includes(SECRET)), []);
    assertEquals(signed.authorization?.startsWith("AWS4-HMAC-SHA256 Credential="), true);
  });
});
