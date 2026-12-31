/**
 * Test: 003.1 Cache Behavior Fix
 *
 * Validates the fix for issue 003.1 from the architecture audit:
 *
 * 003.1 (HIGH): Redis cache now validates ALL file:// paths (local imports + HTTP bundles),
 *               not just HTTP bundles. This prevents "Module not found" errors when
 *               cached transforms reference temp paths from other pods.
 *
 * @see plans/architecture-audit/003.1-ssr-module-path-mismatch.md
 */

import "../../_helpers/contract-init.ts";
import { assert, assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";

describe("003.1 & 003.3 Cache Behavior Fixes", () => {
  describe("003.1 - File Path Extraction", () => {
    const ALL_FILE_PATHS_PATTERN = /file:\/\/([^"'\s]+\.(?:mjs|js|tsx|ts|jsx)(?:\?[^"'\s]*)?)/gi;

    function extractAllFilePaths(code: string): string[] {
      const paths: string[] = [];
      const seen = new Set<string>();

      let match: RegExpExecArray | null;
      while ((match = ALL_FILE_PATHS_PATTERN.exec(code)) !== null) {
        const path = match[1]?.replace(/\?.*$/, "");
        if (seen.has(path)) continue;

        seen.add(path);
        paths.push(path);
      }

      ALL_FILE_PATHS_PATTERN.lastIndex = 0;
      return paths;
    }

    it("should extract HTTP bundle paths", () => {
      const code = `
        import { useState } from "file:///tmp/veryfront-http-bundle/http-abc123.mjs";
        import { useEffect } from "file:///tmp/veryfront-http-bundle/http-def456.mjs";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 2);
      assert(paths.includes("/tmp/veryfront-http-bundle/http-abc123.mjs"));
      assert(paths.includes("/tmp/veryfront-http-bundle/http-def456.mjs"));
    });

    it("should extract local import paths", () => {
      const code = `
        import { utils } from "file:///tmp/veryfront-abc123/project/lib/utils.mjs";
        import Component from "file:///tmp/veryfront-abc123/project/components/Foo.mjs";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 2);
      assert(paths.includes("/tmp/veryfront-abc123/project/lib/utils.mjs"));
      assert(paths.includes("/tmp/veryfront-abc123/project/components/Foo.mjs"));
    });

    it("should extract mixed HTTP bundle and local import paths", () => {
      const code = `
        import { useState } from "file:///tmp/veryfront-http-bundle/http-abc123.mjs";
        import { utils } from "file:///tmp/veryfront-pod-a/project/lib/utils.mjs";
        import Component from "file:///tmp/veryfront-pod-a/project/components/Foo.mjs";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 3);
    });

    it("should deduplicate repeated paths", () => {
      const code = `
        import { a } from "file:///tmp/utils.mjs";
        import { b } from "file:///tmp/utils.mjs";
        import { c } from "file:///tmp/utils.mjs";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 1, "Should deduplicate identical paths");
    });

    it("should handle .js extension", () => {
      const code = `
        import { legacy } from "file:///tmp/legacy-module.js";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 1);
      assert(paths.includes("/tmp/legacy-module.js"));
    });

    it("should handle legacy .tsx cache paths", () => {
      const code = `
        import Markdown from "file:///app/.cache/markdown.tsx";
      `;

      const paths = extractAllFilePaths(code);
      assertEquals(paths.length, 1);
      assert(paths.includes("/app/.cache/markdown.tsx"));
    });
  });
});
