import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser, NodePath } from "#veryfront/extensions/parser/index.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import {
  appendDependencyPinningPathKey,
  normalizeExtension,
} from "#veryfront/transforms/import-rewriter/url-builder.ts";

/** Keep computed imports out of esbuild's host-filesystem glob expansion. */
export async function preserveBrowserComputedImports(
  source: string,
  filePath: string,
  projectDir: string,
  dependencyPinningCacheKey?: string,
): Promise<string> {
  if (!source.includes("import")) return source;
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath });
  const positions: Array<{ start: number; end: number }> = [];
  const visit = ({ node }: NodePath): void => {
    const callee = node.callee as ASTNode | undefined;
    if (node.type === "CallExpression" && callee?.type !== "Import") return;
    const argument = node.type === "ImportExpression"
      ? node.source as ASTNode
      : (node.arguments as ASTNode[])[0];
    if (
      !argument || argument.type === "StringLiteral" ||
      (argument.type === "TemplateLiteral" && (argument.expressions as unknown[]).length === 0)
    ) return;
    const start = argument.start;
    const end = argument.end;
    if (start === undefined || end === undefined) {
      throw new Error("Computed import positions unavailable");
    }
    positions.push({ start, end });
  };
  parser.traverse(ast, { CallExpression: visit, ImportExpression: visit });
  if (positions.length === 0) return source;
  const modulePath = normalizeExtension(relative(projectDir, filePath).replaceAll("\\", "/"))
    .split("/").map(encodeURIComponent).join("/");
  const base = appendDependencyPinningPathKey(
    `/_vf_modules/${modulePath}`,
    dependencyPinningCacheKey,
  );
  // The base belongs to the authored module, even when esbuild inlines it into
  // another entry. The module server remains responsible for target admission.
  const loader =
    `(specifier => { specifier = \`\${specifier}\`; return specifier.startsWith("./") || specifier.startsWith("../") ? new URL(specifier, new URL(${
      JSON.stringify(base)
    }, import.meta.url)).href : specifier; })`;
  const edits = positions.flatMap(({ start, end }) => [
    { position: start, text: `${loader}(` },
    { position: end, text: ")" },
  ]);
  for (const { position, text } of edits.toSorted((a, b) => b.position - a.position)) {
    source = source.slice(0, position) + text + source.slice(position);
  }
  return source;
}
