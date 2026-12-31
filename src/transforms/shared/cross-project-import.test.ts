import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  isCrossProjectImport,
  unsupportedCrossProjectImportError,
} from "./cross-project-import.ts";

describe("transforms/shared/cross-project-import", () => {
  describe("isCrossProjectImport", () => {
    const positiveTable: [string, string][] = [
      ["versioned import", "my-project@1.0.0/@/components/Button"],
      ["versioned with caret", "my-project@^1.0.0/@/components/Button"],
      ["versioned with tilde", "my-project@~2.3.4/@/lib/utils"],
      ["versioned with x range", "my-project@1.x/@/foo"],
      ["latest (no version)", "my-project/@/components/Button"],
      ["slug with digits", "app123/@/index"],
    ];

    for (const [label, specifier] of positiveTable) {
      it(`returns true for ${label}: ${specifier}`, () => {
        assertEquals(isCrossProjectImport(specifier), true);
      });
    }

    const negativeTable: [string, string][] = [
      ["plain bare import", "react"],
      ["scoped package", "@tanstack/react-query"],
      ["relative import", "./foo"],
      ["http URL", "https://esm.sh/react"],
      ["veryfront internal", "#veryfront/utils"],
      ["alias import", "@/components/Button"],
      ["empty string", ""],
      ["uppercase slug", "MyProject/@/foo"],
      ["no path after /@/", "my-project@1.0.0/@/"],
      ["no path after /@/ (unversioned)", "my-project/@/"],
    ];

    for (const [label, specifier] of negativeTable) {
      it(`returns false for ${label}: ${specifier}`, () => {
        assertEquals(isCrossProjectImport(specifier), false);
      });
    }

  });

  describe("unsupportedCrossProjectImportError", () => {
    it("names the specifier, the file and what to do instead", () => {
      const error = unsupportedCrossProjectImportError(
        "my-project@1.0.0/@/components/Button",
        "app/page.tsx",
      );

      assertEquals(error.slug, "invalid-import");
      assertEquals(error.status, 400);
      assertEquals(
        error.message,
        'Cross-project import "my-project@1.0.0/@/components/Button" in app/page.tsx is not ' +
          "supported. Copy the module into this project or install it as a package.",
      );
    });
  });
});
