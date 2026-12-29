import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser, NodePath } from "#veryfront/extensions/parser/index.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import {
  appendDependencyPinningPathKey,
  normalizeExtension,
} from "#veryfront/transforms/import-rewriter/url-builder.ts";

export type ResolveBrowserImportPattern = (
  parts: string[],
) => Promise<Array<{ specifier: string; path: string }>>;

/** Keep computed imports out of esbuild's host-filesystem glob expansion. */
export async function preserveBrowserComputedImports(
  source: string,
  filePath: string,
  projectDir: string,
  dependencyPinningCacheKey?: string,
  resolvePattern?: ResolveBrowserImportPattern,
  onPattern?: () => void,
): Promise<string> {
  if (!source.includes("import") && !source.includes("require")) return source;
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath });
  const patterns: Array<{ start: number; parts: string[][] }> = [];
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
  // Script globs resolve against virtual source files when a reader is supplied.
  // Unmatched addresses retain module-server resolution instead of host globs.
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
  const trackPattern = (argument: ASTNode): void => {
    const parts = patternParts(argument);
    if (parts && parts.length > 1 && /^\.\.?\//.test(parts[0] ?? "")) onPattern?.();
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
    if (tail !== undefined && (hasOptions || !/\.(?:[cm]?[jt]sx?)(?:[?#].*)?$/i.test(tail))) {
      // Only branches left for esbuild can acquire new bundled asset matches.
      trackPattern(argument);
      return;
    }
    const { start, end } = argument;
    if (start === undefined || end === undefined) {
      throw new Error("Computed import positions unavailable");
    }
    positions.push({ start, end });
  };
  const patternParts = (node: ASTNode): string[] | undefined => {
    node = unwrap(node);
    if (node.type === "TemplateLiteral") {
      return (node.quasis as Array<{ value: { cooked: string | null } }>).map((q) =>
        q.value.cooked ?? ""
      );
    }
    if (node.type === "StringLiteral") return [node.value as string];
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = patternParts(node.left as ASTNode) ?? ["", ""];
      const right = patternParts(node.right as ASTNode) ?? ["", ""];
      return [...left.slice(0, -1), left.at(-1)! + right[0], ...right.slice(1)];
    }
    return undefined;
  };
  const visit = ({ node }: NodePath): void => {
    const callee = node.callee as ASTNode | undefined;
    const isRequire = callee?.type === "Identifier" && callee.name === "require";
    if (node.type === "CallExpression" && callee?.type !== "Import" && !isRequire) return;
    const argument = node.type === "ImportExpression"
      ? node.source as ASTNode
      : (node.arguments as ASTNode[])[0];
    const hasOptions = node.type === "ImportExpression"
      ? node.options != null
      : (node.arguments as ASTNode[]).length > 1;
    const branches = (node: ASTNode): ASTNode[] => {
      node = unwrap(node);
      return node.type === "ConditionalExpression"
        ? [...branches(node.consequent as ASTNode), ...branches(node.alternate as ASTNode)]
        : [node];
    };
    const parts = argument
      ? branches(argument).map(patternParts).filter((part): part is string[] => !!part)
      : [];
    if (isRequire) {
      if (argument) branches(argument).forEach(trackPattern);
      return;
    }
    if (
      resolvePattern && !hasOptions && parts.every((part) =>
        part.length === 1 ||
        (/^\.\.?\//.test(part[0] ?? "") && /\.(?:[cm]?[jt]sx?)$/.test(part.at(-1)!))
      ) && parts.some((part) =>
        part.length > 1 &&
        /^\.\.?\//.test(part[0] ?? "") && /\.(?:[cm]?[jt]sx?)$/.test(part.at(-1)!)
      ) && node.start !== undefined
    ) {
      onPattern?.();
      patterns.push({ start: node.start, parts });
    } else if (argument) collect(argument, hasOptions);
  };
  parser.traverse(ast, { CallExpression: visit, ImportExpression: visit });
  if (positions.length === 0 && patterns.length === 0) return source;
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
    `(specifier => { if (typeof specifier !== "string") return specifier; return specifier.startsWith("./") || specifier.startsWith("../") ? ${
      JSON.stringify(directory)
    } + specifier : specifier; })`;
  const edits: Array<{ position: number; text: string; remove?: number }> = positions.flatMap((
    { start, end },
  ) => [
    { position: start, text: `${loader}((` },
    { position: end, text: "))" },
  ]);
  for (const { start, parts } of patterns) {
    const resolvePart = (part: string[]) => {
      if (part.length === 1) return [{ specifier: part[0], path: part[0] }];
      if (/^\.\.?\//.test(part[0] ?? "") && /\.(?:[cm]?[jt]sx?)$/.test(part.at(-1)!)) {
        return resolvePattern!(part);
      }
      return [];
    };
    const targets = (await Promise.all(parts.map(resolvePart))).flat();
    const cases = targets.map(({ specifier, path }) =>
      `case ${JSON.stringify(specifier)}: return import(${JSON.stringify(path)});`
    ).join("\n");
    edits.push({
      position: start,
      remove: 6,
      text:
        `(specifier => { switch (specifier) { ${cases} } return import(${loader}(specifier)); })`,
    });
  }
  const chunks: string[] = [];
  let cursor = 0;
  for (const { position, text, remove = 0 } of edits.toSorted((a, b) => a.position - b.position)) {
    chunks.push(source.slice(cursor, position), text);
    cursor = position + remove;
  }
  chunks.push(source.slice(cursor));
  return chunks.join("");
}
