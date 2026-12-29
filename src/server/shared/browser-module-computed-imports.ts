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
  const unwrap = (node: ASTNode): ASTNode => {
    while (
      [
        "TSAsExpression",
        "TSTypeAssertion",
        "TSSatisfiesExpression",
        "TSNonNullExpression",
        "ParenthesizedExpression",
      ].includes(node.type)
    ) {
      node = node.expression as ASTNode;
    }
    return node;
  };
  const isStatic = (node: ASTNode): boolean => {
    node = unwrap(node);
    return node.type === "StringLiteral" ||
      (node.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0) ||
      (node.type === "BinaryExpression" && node.operator === "+" &&
        isStatic(node.left as ASTNode) && isStatic(node.right as ASTNode));
  };
  // Keep esbuild's asset glob loaders, import attributes and dependency tracking.
  // Only script globs need runtime module-server resolution: .js addresses can
  // represent virtual .tsx files that cannot be discovered on the host disk.
  const literalTail = (node: ASTNode): string | undefined => {
    node = unwrap(node);
    if (node.type === "TemplateLiteral") {
      const quasis = node.quasis as Array<{ value: { cooked?: string; raw: string } }>;
      return quasis.at(-1)?.value.cooked ?? quasis.at(-1)?.value.raw;
    }
    if (node.type === "StringLiteral") return node.value as string;
    if (node.type === "BinaryExpression" && node.operator === "+") {
      return literalTail(node.right as ASTNode);
    }
    return undefined;
  };
  const collect = (argument: ASTNode, hasOptions: boolean): void => {
    argument = unwrap(argument);
    if (isStatic(argument)) return;
    if (argument.type === "ConditionalExpression") {
      collect(argument.consequent as ASTNode, hasOptions);
      collect(argument.alternate as ASTNode, hasOptions);
      return;
    }
    const tail = literalTail(argument);
    if (tail !== undefined && (hasOptions || !/\.(?:[cm]?[jt]sx?)(?:[?#].*)?$/i.test(tail))) return;
    const { start, end } = argument;
    if (start === undefined || end === undefined) {
      throw new Error("Computed import positions unavailable");
    }
    positions.push({ start, end });
  };
  const visit = ({ node }: NodePath): void => {
    const callee = node.callee as ASTNode | undefined;
    if (node.type === "CallExpression" && callee?.type !== "Import") return;
    const argument = node.type === "ImportExpression"
      ? node.source as ASTNode
      : (node.arguments as ASTNode[])[0];
    const hasOptions = node.type === "ImportExpression"
      ? node.options != null
      : (node.arguments as ASTNode[]).length > 1;
    if (argument) collect(argument, hasOptions);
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
  // Native import resolves this root-relative address, including dot segments.
  // Avoid injecting a URL/globalThis reference into an authored lexical scope.
  const directory = base.slice(0, base.lastIndexOf("/") + 1);
  const loader =
    `(specifier => { specifier = \`\${specifier}\`; return specifier.startsWith("./") || specifier.startsWith("../") ? ${
      JSON.stringify(directory)
    } + specifier : specifier; })`;
  const edits = positions.flatMap(({ start, end }) => [
    { position: start, text: `${loader}((` },
    { position: end, text: "))" },
  ]);
  const chunks: string[] = [];
  let cursor = 0;
  for (const { position, text } of edits.toSorted((a, b) => a.position - b.position)) {
    chunks.push(source.slice(cursor, position), text);
    cursor = position;
  }
  chunks.push(source.slice(cursor));
  return chunks.join("");
}
