import { MDX_SOURCE_LIMIT } from "veryfront/errors";
import { compile } from "@mdx-js/mdx";
import { Parser, type Program } from "acorn";
import acornJsx from "acorn-jsx";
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

const moduleParser = Parser.extend(acornJsx());
type LocalDeclarations = Map<string, Program["body"]>;
type MetadataBindings = NonNullable<ReturnType<typeof extractFrontmatter>["exportBindings"]>;

// MDX accepts only imports and exports in an ESM block. Keep adjacent local
// declarations in the module AST without exposing them as named exports.
function localDeclarations(source: string): Program["body"] {
  if (!/^\r?\n[ \t]*(?:const|let|var|function|class|async\s+function)\b/.test(source)) return [];
  try {
    const { body } = moduleParser.parse(source, { ecmaVersion: "latest", sourceType: "module" });
    return body.every(({ type }) =>
        type === "VariableDeclaration" || type === "FunctionDeclaration" ||
        type === "ClassDeclaration"
      )
      ? body
      : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

function prepareMetadata(source: string, bindings: MetadataBindings) {
  const locals: LocalDeclarations = new Map();
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, { name, start, end }] of bindings.entries()) {
    const before = source.slice(cursor, start);
    parts.push(before);
    if (before.trim() && !/\n[ \t]*\r?\n$/.test(before)) parts.push("\n");
    parts.push(source.slice(start, end));
    const following = source.slice(end, bindings[index + 1]?.start);
    const boundary = following.search(/\r?\n(?:[ \t]*\r?\n|export\s|import\s|#{1,6}\s)/);
    const adjacent = boundary < 0 ? following : following.slice(0, boundary);
    const declarations = localDeclarations(adjacent);
    locals.set(name, declarations);
    cursor = end + (declarations.length ? adjacent.trimEnd().length : 0);
    // A blank line ends the ESM block before an adjacent heading or paragraph.
    if (cursor < source.length && !/^\r?\n[ \t]*\r?\n/.test(source.slice(cursor))) parts.push("\n");
  }
  parts.push(source.slice(cursor));
  return { body: parts.join(""), locals };
}

function remarkMetadataBindings(locals: LocalDeclarations): (tree: Root) => void {
  return (tree) => {
    visit(tree, "mdxjsEsm", (node) => {
      const program = node.data?.estree as Program | undefined;
      if (!program) return;
      // Metadata literals stay local so browser transforms can remove bindings
      // that only a server data function reads.
      program.body = program.body.flatMap((statement) => {
        if (
          statement.type !== "ExportNamedDeclaration" ||
          statement.declaration?.type !== "VariableDeclaration"
        ) return [statement];
        const id = statement.declaration.declarations[0]?.id;
        const declarations = id?.type === "Identifier" ? locals.get(id.name) : undefined;
        return declarations ? [statement.declaration, ...declarations] : [statement];
      });
    });
  };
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

  const { body: source, frontmatter: extractedFrontmatter, exportBindings } = extractFrontmatter(
    content,
    providedFrontmatter,
    "mdx",
  );

  const { body: extractedBody, locals } = prepareMetadata(source, exportBindings ?? []);
  remarkPlugins.unshift([remarkMetadataBindings, locals]);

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
