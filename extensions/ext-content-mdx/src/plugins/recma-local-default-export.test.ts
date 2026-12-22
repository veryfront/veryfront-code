import { Parser } from "acorn";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { recmaLocalDefaultExport } from "./recma-local-default-export.ts";

function parse(source: string) {
  return Parser.parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

function run(source: string) {
  const program = parse(source);
  let localName: string | undefined;
  recmaLocalDefaultExport({
    onLocalName: (name) => {
      localName = name;
    },
  })(program);
  return { program, localName };
}

describe("MDX local default export", () => {
  it("unwraps a named default function", () => {
    const { program, localName } = run(
      'const title = "export default x";\nexport default function MDXContent() {}',
    );
    assertEquals(localName, "MDXContent");
    assertEquals(program.body.map((node) => node.type), [
      "VariableDeclaration",
      "FunctionDeclaration",
    ]);
  });

  it("drops a default export specifier and keeps the others", () => {
    const { program, localName } = run(
      "function MDXContent() {}\nconst x = 1;\nexport { MDXContent as default, x };",
    );
    assertEquals(localName, "MDXContent");
    const last = program.body.at(-1);
    if (last?.type !== "ExportNamedDeclaration") throw new Error("missing export");
    assertEquals(last.specifiers.length, 1);
  });

  it("removes an export statement left empty", () => {
    const { program } = run("function MDXContent() {}\nexport { MDXContent as default };");
    assertEquals(program.body.map((node) => node.type), ["FunctionDeclaration"]);
  });

  it("leaves an anonymous default export and reports nothing", () => {
    const { program, localName } = run("export default () => null;");
    assertEquals(localName, undefined);
    assertEquals(program.body[0]?.type, "ExportDefaultDeclaration");
  });
});
