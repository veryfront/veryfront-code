import { Parser } from "acorn";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { recmaFrontmatterBinding } from "./recma-frontmatter-binding.ts";

function parse(source: string) {
  return Parser.parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

describe("MDX frontmatter binding", () => {
  it("declares frontmatter after the imports", () => {
    const program = parse('import { jsx } from "react/jsx-runtime";\nconst x = 1;');
    recmaFrontmatterBinding({ frontmatter: { title: "Questions", date: new Date(0) } })(program);
    assertEquals(program.body.map((node) => node.type), [
      "ImportDeclaration",
      "VariableDeclaration",
      "VariableDeclaration",
    ]);
    const declaration = program.body[1];
    if (declaration?.type !== "VariableDeclaration") throw new Error("missing declaration");
    assertEquals(declaration.kind, "const");
    const declarator = declaration.declarations[0];
    assertEquals(declarator?.id.type === "Identifier" && declarator.id.name, "frontmatter");
    assertEquals(declarator?.init?.type, "ObjectExpression");
  });

  it("keeps the directive prologue first", () => {
    const program = Parser.parse('"use strict";\nconst x = 1;', {
      ecmaVersion: "latest",
      sourceType: "script",
    });
    recmaFrontmatterBinding({ frontmatter: { title: "Questions" } })(program);
    const first = program.body[0];
    assertEquals(first?.type === "ExpressionStatement" && first.directive, "use strict");
    assertEquals(program.body[1]?.type, "VariableDeclaration");
  });

  for (
    const source of [
      "export const frontmatter = { layout: 'x' };",
      "const frontmatter = {};",
      "let { frontmatter } = globalThis;",
      'import { frontmatter } from "./meta.js";',
      "function frontmatter() {}",
      "class frontmatter {}",
    ]
  ) {
    it(`keeps an authored binding: ${source}`, () => {
      const program = parse(source);
      const before = JSON.stringify(program);
      recmaFrontmatterBinding({ frontmatter: { title: "Questions" } })(program);
      assertEquals(JSON.stringify(program), before);
    });
  }

  it("declares the binding when frontmatter only appears in a nested scope", () => {
    const program = parse("function helper() { const frontmatter = {}; }");
    recmaFrontmatterBinding({ frontmatter: {} })(program);
    assertEquals(program.body.length, 2);
  });
  for (
    const [source, expected] of [
      ["const x = 1;", "local"],
      ["const frontmatter = {};", "local"],
      ['import { frontmatter } from "./meta.js";', "local"],
      ["export const frontmatter = {};", "exported"],
      ["const meta = {};\nexport { meta as frontmatter };", "exported"],
      ['export { frontmatter } from "./meta.js";', "exported"],
      ['export * as frontmatter from "./meta.js";', "exported"],
      ["export const snippet = `\nexport const frontmatter = {}\n`;", "local"],
    ] as const
  ) {
    it(`reports a ${expected} binding: ${JSON.stringify(source)}`, () => {
      let reported: string | undefined;
      recmaFrontmatterBinding({
        frontmatter: {},
        onBinding: (binding) => {
          reported = binding;
        },
      })(parse(source));
      assertEquals(reported, expected);
    });
  }
});
