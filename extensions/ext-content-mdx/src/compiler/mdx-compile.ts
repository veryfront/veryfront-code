import { MDX_SOURCE_LIMIT } from "veryfront/internal/errors";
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
import { recmaHeadingsExport } from "../plugins/remark-headings.ts";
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
  const lineMap = [1];
  let originalLine = 1;
  function append(text: string, inserted = false): void {
    parts.push(text);
    for (const char of text) {
      if (char === "\n") {
        if (!inserted) originalLine++;
        lineMap.push(originalLine);
      }
    }
  }
  let cursor = 0;
  for (const [index, { name, start, end }] of bindings.entries()) {
    const before = source.slice(cursor, start);
    append(before);
    if (before.trim() && !/\n[ \t]*\r?\n$/.test(before)) append("\n", true);
    append(source.slice(start, end));
    const following = source.slice(end, bindings[index + 1]?.start);
    const boundary = following.search(/\r?\n(?:[ \t]*\r?\n|export\s|import\s|#{1,6}\s)/);
    const adjacent = boundary < 0 ? following : following.slice(0, boundary);
    const declarations = localDeclarations(adjacent);
    locals.set(name, declarations);
    cursor = end + (declarations.length ? adjacent.trimEnd().length : 0);
    // Blank removed locals without moving subsequent authored lines.
    append(source.slice(end, cursor).replace(/[^\r\n]/g, " "));
    // A blank line ends the ESM block before an adjacent heading or paragraph.
    if (cursor < source.length && !/^\r?\n[ \t]*\r?\n/.test(source.slice(cursor))) {
      append("\n", true);
    }
  }
  append(source.slice(cursor));
  return { body: parts.join(""), locals, lineMap };
}

// Restore authored positions before heading, rehype and Studio plugins consume them.
function remarkSourcePositions(
  { source, lineMap }: { source: string; lineMap: number[] },
): (tree: Root) => void {
  const offsets = [0];
  for (const match of source.matchAll(/\n/g)) offsets.push(match.index + 1);
  return (tree) => {
    visit(tree, (node) => {
      if (!node.position) return;
      for (const point of [node.position.start, node.position.end]) {
        point.line = lineMap[point.line - 1] ?? point.line;
        point.offset = (offsets[point.line - 1] ?? 0) + point.column - 1;
      }
    });
  };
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

  const { body: extractedBody, locals, lineMap } = prepareMetadata(source, exportBindings ?? []);
  remarkPlugins.unshift([remarkMetadataBindings, locals], [remarkSourcePositions, {
    source,
    lineMap,
  }]);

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
      recmaHeadingsExport,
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
