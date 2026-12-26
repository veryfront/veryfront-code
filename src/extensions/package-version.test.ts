import { assertInstanceOf, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertCompatibleExtensionVersion } from "./package-version.ts";

const name = "@veryfront/ext-content-mdx";

describe("first-party extension compatibility", () => {
  it("allows patch skew in both directions and keeps third-party versioning independent", () => {
    assertCompatibleExtensionVersion(name, "1.2.3", "1.2.4");
    assertCompatibleExtensionVersion(name, "1.2.5", "1.2.4");
    assertCompatibleExtensionVersion("@other/ext-content-mdx", "2.0.0", "1.2.4");
  });

  it("reports both versions and the matching install for an incompatible release", () => {
    for (const version of ["1.1.9", "1.3.0", "2.0.0", "1.2.4-rc.1"]) {
      const error = assertThrows(() => assertCompatibleExtensionVersion(name, version, "1.2.4"));
      assertInstanceOf(error, Error);
      assertStringIncludes(error.message, "veryfront@1.2.4");
      assertStringIncludes(error.message, `${name}@${version}`);
      assertStringIncludes(error.message, `deno add npm:${name}@1.2.4`);
    }
  });

  it("rejects pre-1.0 patch skew in both directions", () => {
    assertCompatibleExtensionVersion(name, "0.1.1295", "0.1.1295");
    for (const version of ["0.1.999", "0.1.1296"]) {
      assertThrows(
        () => assertCompatibleExtensionVersion(name, version, "0.1.1295"),
        Error,
        version,
      );
    }
  });

  it("only accepts the identical release candidate", () => {
    const rc = "1.2.4-rc.2";
    assertCompatibleExtensionVersion(name, rc, rc);
    for (const version of ["1.2.4-rc.1", "1.2.4", "1.2.5"]) {
      assertThrows(() => assertCompatibleExtensionVersion(name, version, rc), Error, rc);
    }
  });
});
