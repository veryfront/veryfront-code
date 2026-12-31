import { MDX_SOURCE_LIMIT } from "veryfront/errors";
import { compile } from "@mdx-js/mdx";
import type { Program } from "acorn";
import type { Root } from "mdast";
import { visit } from "unist-util-visit";
import type { Pluggable } from "unified";
import type { ContentCompileOptions, ContentProcessingResult } from "veryfront/extensions/content";
import { extractFrontmatter } from "veryfront/transforms/frontmatter";
import { rewriteBodyImports, rewriteCompiledImports } from "veryfront/transforms/import-rewriter";
import { getRehypePlugins, getRemarkPlugins } from "../plugins/plugin-loader.ts";
import { rehypeNodePositions } from "../plugins/rehype-node-positions.ts";
import {
  type FrontmatterBinding,
  recmaFrontmatterBinding,
} from "../plugins/recma-frontmatter-binding.ts";
import { recmaLayoutExport } from "../plugins/recma-layout-export.ts";
import { recmaLocalDefaultExport } from "../plugins/recma-local-default-export.ts";

type PluggableList = Pluggable[];

// The Markdown parser runs before remark transformers, so its work must be
// bounded independently of the syntax tree budget.
const MAX_MDX_SOURCE_CHARACTERS = 256 * 1024;

function remarkMetadataBindings(names: string[]): (tree: Root) => void {
  return (tree) => {
    visit(tree, "mdxjsEsm", (node) => {
      const program = node.data?.estree as Program | undefined;
      if (!program) return;
      // Metadata literals stay local so browser transforms can remove bindings
      // that only a server data function reads.
      program.body = program.body.map((statement) => localMetadataDeclaration(statement, names));
    });
  };
}

function localMetadataDeclaration(statement: Program["body"][number], names: string[]) {
  if (
    statement.type !== "ExportNamedDeclaration" ||
    statement.declaration?.type !== "VariableDeclaration"
  ) return statement;
  return statement.declaration.declarations.every(({ id }) =>
      id.type === "Identifier" && names.includes(id.name)
    )
    ? statement.declaration
    : statement;
}

export async function compileMdx(options: ContentCompileOptions): Promise<ContentProcessingResult> {
  const {
    projectDir,
    content,
    frontmatter: providedFrontmatter,
    filePath,
    target = "server",
    baseUrl,
    studioEmbed,
    outputFormat = "program",
    providerImportSource,
    remarkPlugins: additionalRemarkPlugins = [],
    rehypePlugins: additionalRehypePlugins = [],
  } = options;

  if (content.length > MAX_MDX_SOURCE_CHARACTERS) {
    throw MDX_SOURCE_LIMIT.create();
  }

  const remarkPlugins = [
    ...getRemarkPlugins(),
    ...additionalRemarkPlugins,
  ] as PluggableList;
  const rehypePlugins = [
    ...getRehypePlugins(),
    ...additionalRehypePlugins,
  ] as PluggableList;

  if (studioEmbed && filePath) {
    rehypePlugins.push([rehypeNodePositions, { filePath }] as Pluggable);
  }

  const { body: extractedBody, frontmatter: extractedFrontmatter, exportBindings } =
    extractFrontmatter(
      content,
      providedFrontmatter,
      "mdx",
    );

  remarkPlugins.unshift([remarkMetadataBindings, exportBindings ?? []]);

  const shouldRewriteImports = !options.preserveImports && Boolean(filePath) &&
    (target === "browser" || target === "server");
  const body = shouldRewriteImports
    ? rewriteBodyImports(extractedBody, { filePath: filePath!, target, baseUrl, projectDir })
    : extractedBody;

  let frontmatterBinding: FrontmatterBinding | undefined;
  let localDefaultExport: string | undefined;
  const programPlugins = outputFormat === "program"
    ? [
      recmaLayoutExport,
      ...(options.localDefaultExport
        ? [[recmaLocalDefaultExport, {
          onLocalName: (name: string) => {
            localDefaultExport = name;
          },
        }]]
        : []),
    ]
    : [];
  const compiled = await compile(body, {
    outputFormat,
    // Always false: @mdx-js/mdx development mode emits extra JSX
    // transforms that break the existing rendering pipeline.
    development: false,
    remarkPlugins,
    rehypePlugins,
    // The frontmatter binding is a plain `const`, so it is valid in both
    // output formats. The layout export only applies to ES modules.
    recmaPlugins: [
      [recmaFrontmatterBinding, {
        frontmatter: extractedFrontmatter,
        onBinding: (binding: FrontmatterBinding) => {
          frontmatterBinding = binding;
        },
      }],
      ...programPlugins,
    ] as PluggableList,
    providerImportSource,
    jsxImportSource: "react",
  });

  const headings = (compiled.data?.headings as
    | Array<{ id: string; text: string; level: number }>
    | undefined) ??
    [];

  const compiledString = String(compiled);
  const compiledCode = shouldRewriteImports
    ? rewriteCompiledImports(compiledString, {
      filePath: filePath!,
      target,
      baseUrl,
      projectDir,
    })
    : compiledString;

  return {
    compiledCode,
    frontmatter: extractedFrontmatter,
    globals: {},
    headings,
    nodeMap: new Map(),
    frontmatterBinding,
    localDefaultExport,
  };
}
