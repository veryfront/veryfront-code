import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import {
  isFrameworkSpecifier,
  resolveFrameworkSpecifier,
  resolveWorkerFrameworkModuleUrl,
} from "./worker-framework-linkage.ts";
import { getCompiledFrameworkReadPaths } from "./worker-permissions.ts";

const READ_ROOT = "/opt/framework/src";

describe("worker framework linkage", () => {
  it("recognises the framework package and its subpaths only", () => {
    assertEquals(isFrameworkSpecifier("veryfront"), true);
    assertEquals(isFrameworkSpecifier("veryfront/agent"), true);
    assertEquals(isFrameworkSpecifier("veryfront-extra"), false);
    assertEquals(isFrameworkSpecifier("./veryfront"), false);
  });

  it("resolves real framework specifiers inside the compiled worker read scope", () => {
    const readRoots = getCompiledFrameworkReadPaths();
    for (const specifier of ["veryfront", "veryfront/agent", "veryfront/errors/general"]) {
      const url = resolveWorkerFrameworkModuleUrl(specifier, { readRoots });
      assertEquals(url, resolveFrameworkSpecifier(specifier));
      assertEquals(readRoots.some((root) => fromFileUrl(url).startsWith(`${root}/`)), true);
    }
  });

  it("returns a contained file URL", () => {
    const url = resolveWorkerFrameworkModuleUrl("veryfront/agent", {
      resolve: () => "file:///opt/framework/src/agent/index.ts",
      readRoots: [READ_ROOT],
    });
    assertEquals(url, "file:///opt/framework/src/agent/index.ts");
  });

  it("refuses an export outside the worker's framework read scope", () => {
    assertThrows(
      () =>
        resolveWorkerFrameworkModuleUrl("veryfront/cli", {
          resolve: () => "file:///opt/framework/cli/main.ts",
          readRoots: [READ_ROOT],
        }),
      TypeError,
      "outside the project worker's framework read scope",
    );
    assertThrows(
      () =>
        resolveWorkerFrameworkModuleUrl("veryfront", {
          resolve: () => "file:///opt/framework/src/../cli/main.ts",
          readRoots: [READ_ROOT],
        }),
      TypeError,
      "outside",
    );
  });

  it("refuses a non-local or decorated module URL", () => {
    for (
      const resolved of [
        "https://example.test/src/index.ts",
        "data:text/javascript,export%20{}",
        "file:///opt/framework/src/index.ts?v=1",
        "file:///opt/framework/src/index.ts#x",
      ]
    ) {
      assertThrows(
        () =>
          resolveWorkerFrameworkModuleUrl("veryfront", {
            resolve: () => resolved,
            readRoots: [READ_ROOT],
          }),
        TypeError,
        "did not resolve to a local module",
      );
    }
  });

  it("propagates an unresolvable export and rejects non-framework specifiers", () => {
    assertThrows(
      () =>
        resolveWorkerFrameworkModuleUrl("veryfront/missing", {
          resolve: () => {
            throw new TypeError("Unknown export './missing'");
          },
          readRoots: [READ_ROOT],
        }),
      TypeError,
      "Unknown export",
    );
    assertThrows(
      () => resolveWorkerFrameworkModuleUrl("zod", { readRoots: [READ_ROOT] }),
      TypeError,
      "Not a framework specifier",
    );
  });
});
