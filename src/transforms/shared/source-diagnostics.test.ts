import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isProjectSourceDiagnostic, recordProjectSourceDiagnostic } from "./source-diagnostics.ts";

describe("project source diagnostic paths", () => {
  const cause = Object.assign(new SyntaxError("Unexpected token"), { pos: 1 });
  const cases: [string, boolean][] = [
    ["app/page.tsx", true],
    ["./app/page.tsx", true],
    ["/project/app/page.tsx", true],
    ["app/../page.tsx", true],
    ["app\\page.tsx", true],
    ["../page.tsx", false],
    ["app/../../page.tsx", false],
    ["..\\page.tsx", false],
    ["/project-other/page.tsx", false],
    ["/framework/src/page.tsx", false],
    ["node_modules/veryfront/page.tsx", false],
    ["/project/node_modules/veryfront/page.tsx", false],
    ["app/page.css", false],
  ];
  for (const [path, expected] of cases) {
    it(`classifies ${path}`, () => {
      const error = new Error("Compilation failed");
      assertEquals(recordProjectSourceDiagnostic(error, cause, path, "/project"), error);
      assertEquals(isProjectSourceDiagnostic(error), expected);
    });
  }

  it("requires a source diagnostic and project context", () => {
    for (
      const [diagnostic, path, project] of [
        [new Error("Compiler unavailable"), "app/page.tsx", "/project"],
        [cause, undefined, "/project"],
        [cause, "app/page.tsx", undefined],
        [
          Object.assign(
            new Error("Parameter decorators only work when experimental decorators are enabled"),
            { pos: 1 },
          ),
          "app/page.tsx",
          "/project",
        ],
      ] as const
    ) {
      const error = new Error("Compilation failed");
      recordProjectSourceDiagnostic(error, diagnostic, path, project);
      assertEquals(isProjectSourceDiagnostic(error), false);
    }
  });
});
