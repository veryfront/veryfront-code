import { Parser, type Program } from "acorn";
import { collectTopLevelBindings } from "./recma-frontmatter-binding.ts";
import GithubSlugger from "github-slugger";
import type { Heading, Root } from "mdast";
import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import type { VFile } from "vfile";

interface HeadingEntry {
  text: string;
  id: string;
  level: number;
}

interface HeadingWithHProperties extends Heading {
  data?: Heading["data"] & {
    hProperties?: Record<string, unknown>;
  };
}

export function remarkMdxHeadings(): (tree: Root, file: VFile) => void {
  const slugger = new GithubSlugger();

  return (tree: Root, file: VFile): void => {
    const headings: HeadingEntry[] = [];

    slugger.reset();

    visit(tree, "heading", (node: HeadingWithHProperties) => {
      const text = toString(node);
      const id = slugger.slug(text);

      node.data ??= {};
      node.data.hProperties ??= {};
      node.data.hProperties.id = id;

      headings.push({ text, id, level: node.depth });
    });

    file.data.headings = headings;

    const bindings = new Set<string>();
    visit(tree, "mdxjsEsm", (node) => {
      const program = node.data?.estree as Program | undefined;
      if (program) {
        for (const name of collectTopLevelBindings(program)) bindings.add(name);
      }
    });
    let name = "headings";
    let suffix = 1;
    while (bindings.has(name)) name = `_headings${suffix++}`;
    file.data.headingsBinding = name;
    const headingsExport = {
      type: "mdxjsEsm",
      value: "",
      data: {
        estree: Parser.parse(
          `export const ${name} = ${JSON.stringify(headings)};`,
          { ecmaVersion: "latest", sourceType: "module" },
        ),
      },
    };

    tree.children.unshift(headingsExport as (typeof tree.children)[number]);
  };
}

/** Keep the public headings export independent of authored module bindings. */
export function recmaHeadingsExport(): (program: Program, file: VFile) => void {
  return (program, file) => {
    const name = file.data.headingsBinding;
    if (typeof name !== "string" || name === "headings") return;
    program.body = program.body.flatMap((statement) => {
      if (
        statement.type === "ExportNamedDeclaration" &&
        statement.declaration?.type === "VariableDeclaration" &&
        statement.declaration.declarations[0]?.id.type === "Identifier" &&
        statement.declaration.declarations[0].id.name === name
      ) {
        return [
          statement.declaration,
          ...Parser.parse(`const ${name} = null; export { ${name} as headings };`, {
            ecmaVersion: "latest",
            sourceType: "module",
          }).body.slice(1),
        ];
      }
      if (statement.type === "ReturnStatement" && statement.argument?.type === "ObjectExpression") {
        for (const property of statement.argument.properties) {
          if (
            property.type === "Property" && property.key.type === "Identifier" &&
            property.key.name === name
          ) {
            property.key = { ...property.key, name: "headings" };
            property.shorthand = false;
          }
        }
      }
      return [statement];
    });
  };
}
