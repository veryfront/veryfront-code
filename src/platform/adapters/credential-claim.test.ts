import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readCredentialClaim } from "./credential-claim.ts";

describe("credential hints", () => {
  it("reads only the requested own claim from an object", () => {
    const encoded = btoa(JSON.stringify({ projectId: "demo", exp: 60 }));
    const token = "a." + encoded + ".b";
    assertEquals(readCredentialClaim(token, "projectId"), "demo");
    assertEquals(readCredentialClaim(token, "exp"), 60);
    assertEquals(readCredentialClaim("a." + btoa("{}") + ".b", "projectId"), undefined);
  });

  it("matches the proxy project limits without changing the expiry hint limit", () => {
    const encode = (projectId: string, padding: number) =>
      "a." + btoa(JSON.stringify({ projectId, exp: 60, extra: "x".repeat(padding) })) + ".b";
    const token = encode("demo", 8192);
    assertEquals(readCredentialClaim(token, "projectId"), "demo");
    assertEquals(readCredentialClaim(token, "exp"), undefined);
    assertEquals(readCredentialClaim(encode("demo", 65536), "projectId"), undefined);
    assertEquals(readCredentialClaim(encode("x".repeat(513), 0), "projectId"), undefined);
  });

  it("ignores malformed and oversized payloads", () => {
    for (const payload of ["", "!", btoa("null"), btoa("[]"), btoa("x"), "a".repeat(8193)]) {
      assertEquals(readCredentialClaim("a." + payload + ".b", "exp"), undefined);
    }
  });
});
