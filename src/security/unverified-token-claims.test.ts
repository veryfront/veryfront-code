import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readUnverifiedTokenScopes, readUnverifiedTokenUse } from "./unverified-token-claims.ts";

function token(claims: Record<string, unknown>): string {
  const payload = btoa(JSON.stringify(claims))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `test-header.${payload}.test-signature`;
}

describe("readUnverifiedTokenScopes", () => {
  it("reads the scope claim as a string list", () => {
    assertEquals(readUnverifiedTokenScopes(token({ scope: ["runs:write", "sandboxes:write"] })), [
      "runs:write",
      "sandboxes:write",
    ]);
  });

  it("reads an empty scope list as granting nothing", () => {
    assertEquals(readUnverifiedTokenScopes(token({ scope: [] })), []);
  });

  it("drops entries that are not strings", () => {
    assertEquals(readUnverifiedTokenScopes(token({ scope: ["runs:write", 7, null] })), [
      "runs:write",
    ]);
  });

  it("reports no readable scope list for a claim of another shape", () => {
    assertEquals(readUnverifiedTokenScopes(token({ scope: "runs:write" })), undefined);
    assertEquals(readUnverifiedTokenScopes(token({ tokenUse: "run" })), undefined);
  });

  it("reports no readable scope list for an opaque or malformed token", () => {
    assertEquals(readUnverifiedTokenScopes("vf_opaque_credential"), undefined);
    assertEquals(
      readUnverifiedTokenScopes("test-header.not-base64url-json.test-signature"),
      undefined,
    );
    assertEquals(readUnverifiedTokenScopes(""), undefined);
  });
});

describe("readUnverifiedTokenUse", () => {
  it("reads the tokenUse claim", () => {
    assertEquals(
      readUnverifiedTokenUse(token({ tokenUse: "sandbox_execution" })),
      "sandbox_execution",
    );
  });

  it("reports no token use for an opaque token", () => {
    assertEquals(readUnverifiedTokenUse("vf_opaque_credential"), undefined);
  });
});
