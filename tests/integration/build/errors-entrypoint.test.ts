import { parse } from "npm:@babel/parser@7.29.2";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const root = new URL("../../../", import.meta.url);
const policy = JSON.parse(
  Deno.readTextFileSync(new URL("scripts/api/public-api.json", root)),
);

function exportedNames(source: string): string[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  return ast.program.body.flatMap((statement) => {
    assert(statement.type === "ExportNamedDeclaration");
    assertEquals(statement.declaration, null);
    assert(statement.source);
    return statement.specifiers.map((specifier) => {
      const name = specifier.exported;
      return name.type === "Identifier" ? name.name : name.value;
    });
  }).sort();
}

describe("stable errors entry point", () => {
  it("exports exactly the promised names", () => {
    const source = Deno.readTextFileSync(new URL("src/errors/index.ts", root));
    assertEquals(
      exportedNames(source),
      [...policy.entries["./errors"].stableExports].sort(),
    );
  });
});
