import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ImportSpecifierInfo, RewriteContext } from "../types.ts";
import { aliasStrategy, rewriteSsrProjectAliasSpecifier } from "./alias-strategy.ts";

function makeCtx(overrides: Partial<RewriteContext> = {}): RewriteContext {
  return {
    filePath: "/project/pages/index.tsx",
    projectDir: "/project",
    projectId: "test",
    target: "browser",
    dev: false,
    reactVersion: "19.1.1",
    ...overrides,
  };
}

function makeInfo(specifier: string): ImportSpecifierInfo {
  return {
    specifier,
    isDynamic: false,
    start: 0,
    end: 0,
    statementStart: 0,
    statementEnd: 0,
    raw: {} as ImportSpecifierInfo["raw"],
  };
}

describe("AliasStrategy", () => {
  it("keeps query and fragment after the transport suffix", () => {
    const result = aliasStrategy.rewrite(
      makeInfo("@/helper.tsx?raw#part"),
      makeCtx({ moduleServerUrl: "/_vf_modules" }),
    );
    assertEquals(result.specifier, "/_vf_modules/helper.tsx.js?raw#part");
  });

  it("retains every authored source ending across alias transports", () => {
    for (const target of ["browser", "ssr"] as const) {
      for (const moduleServerUrl of [undefined, "/_vf_modules"]) {
        for (const extension of ["ts", "tsx", "jsx", "mjs"]) {
          const result = aliasStrategy.rewrite(
            makeInfo(`@/helper.${extension}`),
            makeCtx({ target, moduleServerUrl }),
          );
          const prefix = target === "ssr" || moduleServerUrl ? "/_vf_modules/" : "../";
          assertEquals(
            result.specifier,
            `${prefix}helper.${extension}${extension === "mjs" ? "" : ".js"}`,
          );
        }
      }
    }
  });

  describe("matches", () => {
    it("should match @/ imports", () => {
      assertEquals(aliasStrategy.matches("@/components/Button", makeCtx()), true);
    });

    it("should not match scoped packages", () => {
      assertEquals(aliasStrategy.matches("@tanstack/react-query", makeCtx()), false);
    });

    it("should not match relative imports", () => {
      assertEquals(aliasStrategy.matches("./utils", makeCtx()), false);
    });
  });

  describe("rewrite", () => {
    it("uses the JSON transport suffix for browser preview, local dev and SSR", () => {
      for (
        const [ctx, expected] of [
          [makeCtx(), "../lib/data.json.js"],
          [makeCtx({ moduleServerUrl: "/_vf_modules" }), "/_vf_modules/lib/data.json.js"],
          [makeCtx({ target: "ssr" }), "/_vf_modules/lib/data.json.js"],
        ] as const
      ) {
        assertEquals(aliasStrategy.rewrite(makeInfo("@/lib/data.json"), ctx).specifier, expected);
      }
    });

    it("should rewrite @/ to relative path from root-level file", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/components/Button"),
        makeCtx({ filePath: "/project/pages/index.tsx" }),
      );

      assertEquals(result.specifier, "../components/Button.js");
    });

    it("should rewrite @/ from nested file", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/utils/helper"),
        makeCtx({ filePath: "/project/components/ui/Card.tsx" }),
      );

      assertEquals(result.specifier, "../../utils/helper.js");
    });

    it("should keep existing extension for known extensions", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/lib/data.js"),
        makeCtx({ filePath: "/project/pages/index.tsx" }),
      );

      assertEquals(result.specifier?.endsWith(".js"), true);
    });

    it("should add .js extension when no known extension", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/utils/math"),
        makeCtx({ filePath: "/project/pages/index.tsx" }),
      );

      assertEquals(result.specifier?.endsWith(".js"), true);
    });

    it("should rewrite @/ to /_vf_modules/ path for SSR target", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/components/Button"),
        makeCtx({ target: "ssr", filePath: "/project/pages/index.tsx" }),
      );
      assertEquals(result.specifier, "/_vf_modules/components/Button.js");
    });

    it("should rewrite @/ with nested path to /_vf_modules/ for SSR", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/components/forms/ContactForm"),
        makeCtx({ target: "ssr", filePath: "/project/components/sections/ContactSection.tsx" }),
      );
      assertEquals(result.specifier, "/_vf_modules/components/forms/ContactForm.js");
    });

    it("should normalize extension for SSR", () => {
      const result = aliasStrategy.rewrite(
        makeInfo("@/lib/data.tsx"),
        makeCtx({ target: "ssr", filePath: "/project/pages/index.tsx" }),
      );
      assertEquals(result.specifier, "/_vf_modules/lib/data.tsx.js");
    });

    describe("moduleServerUrl path", () => {
      it("should use absolute path when moduleServerUrl is configured", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/utils"),
          makeCtx({
            filePath: "/project/components/elements/Textarea.tsx",
            moduleServerUrl: "/_vf_modules",
          }),
        );
        assertEquals(result.specifier, "/_vf_modules/lib/utils.js");
      });

      it("should handle file index path mismatch with moduleServerUrl", () => {
        // When file index returns "elements/Textarea.tsx" instead of "components/elements/Textarea.tsx"
        // Using moduleServerUrl avoids the relative path calculation issue entirely
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/utils"),
          makeCtx({
            filePath: "elements/Textarea.tsx",
            projectDir: "/project",
            moduleServerUrl: "/_vf_modules",
          }),
        );
        // With moduleServerUrl, we always use absolute paths - no relative path calculation needed
        assertEquals(result.specifier, "/_vf_modules/lib/utils.js");
      });

      it("should preserve the captured snapshot on a browser child-module URL", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/child"),
          makeCtx({
            moduleServerUrl: "/_vf_modules",
            dependencyPinningCacheKey: "on:snapshot-a",
          }),
        );

        assertEquals(
          result.specifier,
          "/_vf_modules/_pins/on%3Asnapshot-a/lib/child.js",
        );
      });
    });

    describe("CSS file imports (issue #453)", () => {
      it("should NOT append .js to .css imports for SSR", () => {
        // Bug: @/globals.css becomes /_vf_modules/globals.css.js
        // because .css is not in the known extension list
        const result = aliasStrategy.rewrite(
          makeInfo("@/globals.css"),
          makeCtx({ target: "ssr", filePath: "/project/app/layout.tsx" }),
        );
        // Expected: /_vf_modules/globals.css (preserve .css extension)
        // Actual (bug): /_vf_modules/globals.css.js
        assertEquals(result.specifier, "/_vf_modules/globals.css");
      });

      it("should NOT append .js to .css imports with moduleServerUrl", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/globals.css"),
          makeCtx({
            filePath: "/project/app/layout.tsx",
            moduleServerUrl: "/_vf_modules",
          }),
        );
        assertEquals(result.specifier, "/_vf_modules/globals.css");
      });

      it("should NOT append .js to .css imports in browser fallback", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/globals.css"),
          makeCtx({ filePath: "/project/app/layout.tsx" }),
        );
        // Should preserve .css, not become globals.css.js
        assertEquals(result.specifier?.endsWith(".css"), true);
        assertEquals(result.specifier?.endsWith(".css.js"), false);
      });
    });

    describe("relative path fallback (no moduleServerUrl)", () => {
      it("should handle file at components/elements depth correctly", () => {
        // File is at components/elements/Textarea.tsx
        // @/lib/utils should become ../../lib/utils.js (go up 2 levels to root)
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/utils"),
          makeCtx({ filePath: "/project/components/elements/Textarea.tsx" }),
        );
        assertEquals(result.specifier, "../../lib/utils.js");
      });

      it("relative path when file index has different structure (known limitation)", () => {
        // When file index returns "elements/Textarea.tsx" without components/ prefix
        // and no moduleServerUrl is configured, relative path calculation uses the file path as-is.
        // This is a known limitation - use moduleServerUrl for production deployments.
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/utils"),
          makeCtx({ filePath: "elements/Textarea.tsx", projectDir: "/project" }),
        );
        // depth=1 (only "elements"), so we get ../lib/utils.js
        // This is "correct" given the input, but may not match the expected module structure
        assertEquals(result.specifier, "../lib/utils.js");
      });

      it("should rewrite an explicit .ts extension to .js", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/constants.ts"),
          makeCtx({ filePath: "/project/pages/test/b-ts-ext-lib.tsx" }),
        );
        assertEquals(result.specifier, "../../lib/constants.ts.js");
      });

      it("should rewrite an explicit .tsx extension to .js", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/components/Badge.tsx"),
          makeCtx({ filePath: "/project/pages/test/c-tsx-ext-component.tsx" }),
        );
        assertEquals(result.specifier, "../../components/Badge.tsx.js");
      });

      it("retains an explicit .js filename", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/legacy.js"),
          makeCtx({ filePath: "/project/pages/index.tsx" }),
        );
        assertEquals(result.specifier, "../lib/legacy.js");
      });

      it("should preserve the captured snapshot on a relative browser fallback", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/child.ts"),
          makeCtx({
            filePath: "/project/pages/index.tsx",
            dependencyPinningCacheKey: "on:snapshot-a",
          }),
        );

        assertEquals(
          result.specifier,
          "../lib/child.ts.js",
        );
      });
    });

    describe("source extensions in moduleServerUrl and ssr targets", () => {
      it("should rewrite .ts to .js with moduleServerUrl", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/constants.ts"),
          makeCtx({ moduleServerUrl: "/_vf_modules" }),
        );
        assertEquals(result.specifier, "/_vf_modules/lib/constants.ts.js");
      });

      it("should rewrite .tsx to .js for ssr", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/components/Badge.tsx"),
          makeCtx({
            target: "ssr",
            dependencyPinningCacheKey: "on:snapshot-a",
          }),
        );
        // The SSR adapter appends the snapshot together with its other query
        // params, so this intermediate path must remain query-free.
        assertEquals(result.specifier, "/_vf_modules/components/Badge.tsx.js");
      });
    });

    // The rewrite composes its URL by concatenation, so a dot segment in the
    // authored path survives into the emitted specifier and is collapsed only
    // by the browser or the SSR importer — landing the import on an arbitrary
    // same-origin path that is then cached as an executable module. The check
    // has to run on every target, not just the one the module cache sees.
    describe("module-transport containment", () => {
      const escapes = [
        "@/../_veryfront/modules/foo",
        "@/./../_veryfront/modules/foo",
        "@/components/../../_veryfront/modules/foo",
        "@/%2e%2e/_veryfront/modules/foo",
        "@/..\\_veryfront/modules/foo",
        "@/",
      ];

      for (const target of ["browser", "ssr"] as const) {
        for (const specifier of escapes) {
          it(`refuses ${JSON.stringify(specifier)} for the ${target} target`, () => {
            assertThrows(
              () =>
                aliasStrategy.rewrite(
                  makeInfo(specifier),
                  makeCtx({ target, moduleServerUrl: "/_vf_modules" }),
                ),
              Error,
              "escapes the /_vf_modules/ module transport",
            );
          });
        }
      }

      it("refuses an escaping alias with no moduleServerUrl configured", () => {
        // The relative fallback concatenates the authored path too, so it is
        // not exempt.
        assertThrows(
          () =>
            aliasStrategy.rewrite(
              makeInfo("@/../../etc/passwd"),
              makeCtx({ filePath: "/project/pages/index.tsx" }),
            ),
          Error,
          "escapes the /_vf_modules/ module transport",
        );
      });

      it("omits the authored query and fragment from the rejection message", () => {
        const error = assertThrows(
          () =>
            aliasStrategy.rewrite(
              makeInfo("@/../secrets?token=EXAMPLE-CREDENTIAL-VALUE#EXAMPLE-FRAGMENT"),
              makeCtx({ moduleServerUrl: "/_vf_modules" }),
            ),
          Error,
          "escapes the /_vf_modules/ module transport",
        );
        // The testing front door types assertThrows as unknown.
        if (!(error instanceof Error)) throw new Error("Expected an Error");
        assertEquals(error.message.includes("EXAMPLE-CREDENTIAL-VALUE"), false);
        assertEquals(error.message.includes("EXAMPLE-FRAGMENT"), false);
      });

      it("still rewrites a contained alias that merely contains dots", () => {
        const result = aliasStrategy.rewrite(
          makeInfo("@/lib/my.config.helper"),
          makeCtx({ moduleServerUrl: "/_vf_modules" }),
        );
        assertEquals(result.specifier, "/_vf_modules/lib/my.config.helper.js");
      });

      // `isUnresolvedTenantImport` in rendering/orchestrator/module-loader
      // normalizes an already-failed specifier through this helper purely to
      // classify the error. Throwing there would replace a diagnostic with a
      // crash, so the uncontained case is a null result, not an exception —
      // the emitting caller above is the one that rejects it.
      it("returns null rather than throwing for an escaping alias", () => {
        assertEquals(rewriteSsrProjectAliasSpecifier("@/../_veryfront/modules/foo"), null);
        assertEquals(rewriteSsrProjectAliasSpecifier("@/"), null);
        assertEquals(
          rewriteSsrProjectAliasSpecifier("@/components/Card"),
          "/_vf_modules/components/Card.js",
        );
      });
    });
  });
});
