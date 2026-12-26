import { assertEquals, assertStringIncludes, assertThrows } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import {
  APPROVED_VERSIONS,
  assertReleaseAllowed,
  checkReleaseVersions,
  isReleaseAllowed,
} from "./release-policy.mjs";

function reader(overrides: Record<string, string> = {}): (path: string) => string {
  const files: Record<string, string> = {
    "deno.json": JSON.stringify({ version: "0.2.0", workspace: ["./extensions/ext-a"] }),
    "extensions/ext-a/deno.json": JSON.stringify({ version: "0.1.0" }),
    "src/utils/version-constant.ts": 'export const VERSION = "0.2.0";\n',
    ...overrides,
  };
  return (path) => {
    const content = files[path];
    if (content === undefined) throw new Error(`Unexpected read: ${path}`);
    return content;
  };
}

describe("scripts/release-policy", () => {
  it("has no approved version of 1.0 or higher", () => {
    // Change this together with APPROVED_VERSIONS, after Koji's approval.
    assertEquals(APPROVED_VERSIONS, []);
  });

  it("allows 0.x versions", () => {
    for (const version of ["0.1.1295", "0.1.1295-rc", "0.1.1295-rc.42", "0.99.0"]) {
      assertEquals(isReleaseAllowed(version), true, version);
    }
  });

  it("refuses 1.0 and higher, prereleases and unreadable versions", () => {
    const refused = ["1.0.0", "1.0.0-rc", "1.0.0-rc.1", "1.0.0-alpha.0", "2.3.4", "10.0.0"];
    for (const version of [...refused, "v1.0.0", "00.1.0", "1", "", undefined, null]) {
      assertEquals(isReleaseAllowed(version), false, String(version));
    }
  });

  it("names the approval that a refused version needs", () => {
    const error = assertThrows(() => assertReleaseAllowed("1.0.0-rc", "deno.json"), Error);
    assertStringIncludes(error.message, 'deno.json: version "1.0.0-rc" may not be released');
    assertStringIncludes(error.message, "needs Koji's (@kwakayama) approval of that exact release");
  });

  it("allows only the exact approved version and its numbered builds", () => {
    assertEquals(isReleaseAllowed("1.0.0", ["1.0.0"]), true);
    assertEquals(isReleaseAllowed("1.0.0-rc.7", ["1.0.0-rc"]), true);
    assertEquals(isReleaseAllowed("1.0.0", ["1.0.0-rc"]), false);
    assertEquals(isReleaseAllowed("1.0.0-rc", ["1.0.0"]), false);
    assertEquals(isReleaseAllowed("1.0.0.1", ["1.0.0"]), false);
    assertEquals(isReleaseAllowed("1.0.1", ["1.0.0"]), false);
  });

  it("checks the framework, every workspace package and the runtime constant", () => {
    assertEquals(checkReleaseVersions(reader()), 3);
    const refused: Record<string, string> = {
      "deno.json": JSON.stringify({ version: "1.0.0", workspace: [] }),
      "extensions/ext-a/deno.json": JSON.stringify({ version: "1.0.0-rc.1" }),
      "src/utils/version-constant.ts": 'export const VERSION = "1.0.0";\n',
    };
    for (const [path, content] of Object.entries(refused)) {
      const error = assertThrows(() => checkReleaseVersions(reader({ [path]: content })), Error);
      assertStringIncludes(error.message, `${path}: version`);
    }
    const runtimePackage = JSON.stringify({
      veryfront: { npm: { runtimePackages: [{ name: "@veryfront/ext-a-node", version: "1.0.0" }] } },
    });
    assertThrows(
      () => checkReleaseVersions(reader({ "extensions/ext-a/deno.json": runtimePackage })),
      Error,
      "@veryfront/ext-a-node",
    );
  });
});
