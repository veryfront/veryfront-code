import { resolve } from "#veryfront/extensions/contracts.ts";
import { loadDefaultCodeParser } from "#veryfront/extensions/parser/defaults.ts";
import type { ASTNode, CodeParser, NodePath } from "#veryfront/extensions/parser/index.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import {
  appendDependencyPinningPathKey,
  normalizeExtension,
} from "#veryfront/transforms/import-rewriter/url-builder.ts";

export type ResolveBrowserImportPattern = (
  parts: string[],
  exact?: boolean,
) => Promise<Array<{ specifier: string; path: string }>>;

// Only duplicate literal import attributes. Computed options must still be
// evaluated once at the original call site, before native coercion.
function attributeLiteral(options: ASTNode): string | undefined {
  const property = (object: ASTNode) => {
    if (object.type !== "ObjectExpression") return;
    const properties = object.properties as ASTNode[];
    const item = properties[0];
    if (properties.length !== 1 || item?.type !== "ObjectProperty" || item.computed) return;
    const key = item.key as ASTNode;
    return { name: key.name ?? key.value, value: item.value as ASTNode };
  };
  const entry = property(options);
  if (!entry || (entry.name !== "with" && entry.name !== "assert")) return;
  const type = property(entry.value);
  if (type?.name !== "type" || type.value.type !== "StringLiteral") return;
  return JSON.stringify({ [entry.name]: { type: type.value.value } });
}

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
  let parser = resolve<CodeParser>("CodeParser");
  if (source.includes("require") && !parser.isUnboundCommonJsCall) {
    const fallback = await loadDefaultCodeParser();
    if (!fallback?.isUnboundCommonJsCall) {
      throw new Error("CodeParser cannot analyze CommonJS bindings");
    }
    parser = fallback;
  }
  const ast = await parser.parse({ code: source, filePath });
  const patterns: Array<{
    start: number;
    end: number;
    parts: string[][];
    commonJS: boolean;
    attributes?: string;
  }> = [];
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
  // Without a project reader, keep the caller's existing asset handling.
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
    if (
      !resolvePattern && tail !== undefined &&
      (hasOptions || !/\.(?:[cm]?[jt]sx?)(?:[?#].*)?$/i.test(tail))
    ) {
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
  const branches = (node: ASTNode): ASTNode[] => {
    node = unwrap(node);
    return node.type === "ConditionalExpression"
      ? [...branches(node.consequent as ASTNode), ...branches(node.alternate as ASTNode)]
      : [node];
  };
  const importCall = (path: NodePath) => {
    const { node } = path;
    const callee = node.callee as ASTNode | undefined;
    const commonJS = callee?.type === "Identifier" && callee.name === "require";
    if (commonJS && !parser.isUnboundCommonJsCall?.(path)) return;
    if (node.type === "CallExpression" && callee?.type !== "Import" && !commonJS) return;
    const args = node.arguments as ASTNode[] | undefined;
    if (commonJS && args?.length !== 1) return;
    const argument = node.type === "ImportExpression" ? node.source as ASTNode : args?.[0];
    const options = node.type === "ImportExpression" ? node.options as ASTNode : args?.[1];
    const start = callee?.start ?? node.start;
    const end = callee?.end ?? (start === undefined ? undefined : start + 6);
    return { commonJS, argument, options, start, end };
  };
  const visit = (path: NodePath): void => {
    const call = importCall(path);
    if (!call) return;
    const { commonJS, argument, options, start, end } = call;
    const attributes = options ? attributeLiteral(options) : undefined;
    const parts = argument
      ? branches(argument).map(patternParts).filter((part): part is string[] => !!part)
      : [];
    if (commonJS && !resolvePattern) {
      if (argument) branches(argument).forEach(trackPattern);
      return;
    }
    if (
      resolvePattern && (!options || attributes) && start !== undefined && end !== undefined &&
      parts.some((part) => part.length > 1 && /^\.\.?\//.test(part[0] ?? ""))
    ) {
      patterns.push({ start, end, parts, commonJS, attributes });
    } else if (argument && !commonJS) collect(argument, !!options);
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
  for (const { start, end, parts, commonJS, attributes } of patterns) {
    const resolvePart = (part: string[]) => {
      if (part.length === 1) return [{ specifier: part[0], path: part[0] }];
      if (!/^\.\.?\//.test(part[0] ?? "")) return [];
      // Open-ended imports discover scripts only; unrelated assets stay on the
      // module-server fallback. Filename prefixes retain exact asset discovery.
      const openEnded = !commonJS && !attributes && part.at(-1) === "" &&
        part.at(-2)!.endsWith("/");
      const exact = !openEnded &&
        (commonJS || !!attributes || !/\.(?:[cm]?[jt]sx?)$/.test(part.at(-1)!));
      if (!exact && !openEnded) onPattern?.();
      return resolvePattern!(part, exact);
    };
    const targets = (await Promise.all(parts.map(resolvePart))).flat();
    const method = commonJS ? "require" : "import";
    const suffix = attributes ? ", " + attributes : "";
    const cases = targets.map(({ specifier, path }) =>
      `case ${JSON.stringify(specifier)}: return ${method}(${JSON.stringify(path)}${suffix});`
    ).join("\n");
    const fallback = commonJS ? "require(specifier)" : `import(${loader}(specifier)${suffix})`;
    edits.push({
      position: start,
      remove: end - start,
      text: `(specifier => { switch (specifier) { ${cases} } return ${fallback}; })`,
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
