import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { VeryfrontError } from "#veryfront/errors";
import { isProjectSourceDiagnostic } from "#veryfront/transforms/shared/source-diagnostics.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { crossProjectStrategy } from "./cross-project-strategy.ts";
import type { ImportSpecifierInfo, RewriteContext } from "../types.ts";

function makeCtx(overrides: Partial<RewriteContext> = {}): RewriteContext {
  return {
    filePath: "app/page.tsx",
    projectDir: "/project",
    projectId: "proj-1",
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
    end: specifier.length,
    statementStart: 0,
    statementEnd: specifier.length,
    raw: {
      n: specifier,
      s: 0,
      e: specifier.length,
      ss: 0,
      se: specifier.length,
      d: -1,
      a: -1,
    } as ImportSpecifierInfo["raw"],
  };
}

describe("transforms/import-rewriter/strategies/cross-project-strategy", () => {
  describe("CrossProjectStrategy", () => {
    it("has name 'cross-project'", () => {
      assertEquals(crossProjectStrategy.name, "cross-project");
    });

    it("has priority 4", () => {
      assertEquals(crossProjectStrategy.priority, 4);
    });
  });

  describe("matches", () => {
    it("matches versioned cross-project import", () => {
      assertEquals(
        crossProjectStrategy.matches("my-project@1.0.0/@/components/Button", makeCtx()),
        true,
      );
    });

    it("matches latest cross-project import", () => {
      assertEquals(crossProjectStrategy.matches("my-project/@/components/Button", makeCtx()), true);
    });

    it("does not match bare import", () => {
      assertEquals(crossProjectStrategy.matches("react", makeCtx()), false);
    });

    it("does not match relative import", () => {
      assertEquals(crossProjectStrategy.matches("./foo", makeCtx()), false);
    });
  });

  describe("rewrite", () => {
    it("keeps a package's unsupported import reportable", () => {
      const error = assertThrows(() =>
        crossProjectStrategy.rewrite(
          makeInfo("my-project/@/Button"),
          makeCtx({ filePath: "/project/node_modules/ui/Button.tsx" }),
        )
      );
      assertEquals(isProjectSourceDiagnostic(error), false);
    });

    for (const target of ["browser", "ssr"] as const) {
      for (const specifier of ["my-project@1.0.0/@/components/Button", "my-project/@/Button"]) {
        it(`refuses ${specifier} for the ${target} target`, () => {
          const error = assertThrows(
            () => crossProjectStrategy.rewrite(makeInfo(specifier), makeCtx({ target })),
            VeryfrontError,
          ) as VeryfrontError;
          assertEquals(error.slug, "invalid-import");
          assertEquals(isProjectSourceDiagnostic(error), true);
          assertStringIncludes(error.message, `Cross-project import "${specifier}"`);
          assertEquals(error.message.includes("/project"), false);
          assertEquals(error.message.includes("page.tsx"), false);
        });
      }
    }
  });
});
