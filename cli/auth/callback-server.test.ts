import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertNotEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { describeLoginError, getCallbackUrl } from "./callback-server.ts";

const GENERIC = "Authentication failed. Please try again.";

describe("Callback Server", () => {
  describe("getCallbackUrl", () => {
    it("should return correct callback URL format", () => {
      assertEquals(getCallbackUrl(9876), "http://localhost:9876/callback");
    });

    it("should use the provided port", () => {
      assertEquals(getCallbackUrl(12345), "http://localhost:12345/callback");
    });
  });

  describe("describeLoginError", () => {
    it("tells the user to sign in with their original method on a provider conflict", () => {
      assertEquals(
        describeLoginError("account_provider_conflict"),
        "This email is already linked to another sign-in method. Sign in with the method you used before.",
      );
      assertNotEquals(describeLoginError("account_provider_conflict"), GENERIC);
    });

    it("gives authentication_failed the generic message", () => {
      assertEquals(describeLoginError("authentication_failed"), GENERIC);
    });

    it("reports a declined consent as a cancellation", () => {
      assertStringIncludes(describeLoginError("access_denied"), "cancelled");
      assertStringIncludes(describeLoginError("cancelled"), "cancelled");
    });

    it("gives an unknown code the generic message without echoing it", () => {
      for (
        const code of ["AADSTS7000222", "<script>alert(1)</script>", "constructor", "__proto__"]
      ) {
        assertEquals(describeLoginError(code), GENERIC);
      }
    });
  });
});
