/**
 * Writes the constants of a file into the module addresses that use them.
 *
 * Only `const` names at the top of a file count, and only when they hold one
 * fixed text, such as `const FOLDER = "widgets"`. Works on compiled code.
 *
 * @module modules/server/module-path-constants
 */

import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";

const MAX_CODE_LENGTH = 1_000_000;
/** The parser takes time that grows with the square of the number of comments. */
const MAX_COMMENTS = 10_000;
/** A text that can be part of an address. */
export const ADDRESS_PART = /^[^\s"'`$\\<>]{1,1000}$/;

/** Null when the code is too large or cannot be parsed. */
export async function parseCode(code: string): Promise<ASTNode | null> {
  const parser = tryResolve<CodeParser>("CodeParser");
  if (!parser || code.length > MAX_CODE_LENGTH) return null;
  try {
    const ast = await parser.parse({ code, filePath: "module.js" });
    return (ast.program as ASTNode | undefined) ?? ast;
  } catch {
    return null;
  }
}

/** Whether code can have more comments than are parsed. Counts what looks like one in a text too. */
function hasManyComments(code: string): boolean {
  let count = 0;
  for (const _start of code.matchAll(/\/[/*]/g)) if (++count > MAX_COMMENTS) return true;
  return false;
}

/** The code with a space for each comment. Null when it is too large or cannot be parsed. */
export async function removeComments(code: string, filePath: string): Promise<string | null> {
  const parser = tryResolve<CodeParser>("CodeParser");
  if (!parser || code.length > MAX_CODE_LENGTH || hasManyComments(code)) return null;
  try {
    const { comments } = await parser.parse({ code, filePath }) as { comments?: unknown };
    if (!Array.isArray(comments)) return null;
    const parts: string[] = [];
    let from = 0;
    for (const { start, end } of comments as { start: number; end: number }[]) {
      parts.push(code.slice(from, start));
      from = end;
    }
    return [...parts, code.slice(from)].join(" ");
  } catch {
    return null;
  }
}

/** Join `"a" + "b"` as the compiler does. */
export function joinFixedTexts(code: string): string {
  return code.replace(
    /(["'])[^"'\\\n]*\1(?:\s*\+\s*(["'])[^"'\\\n]*\2)+/g,
    (texts) => `"${texts.replace(/(["'])\s*\+\s*["']/g, "").slice(1, -1)}"`,
  );
}

/** What follows an address in the code. It tells whether a method changes the address. */
export function readNextCode(code: string, end: number): string {
  return /^[\s).]{0,3}/.exec(code.slice(end, end + 3))![0];
}

/** List the addresses that use constants, with the texts in place of the names. */
export function inlineConstants(program: ASTNode, code: string): string[] {
  try {
    const { joins, declared } = collectNodes(program);
    const constants = readConstants(program, declared);
    if (constants.size === 0) return [];
    return joins.map((join) => inlineNames(join, constants, code))
      .filter((address) => address.includes("/_vf_modules/"));
  } catch {
    return []; // Too deeply nested.
  }
}

/** Find the outermost joined texts, and how often the file declares each name. */
function collectNodes(program: ASTNode) {
  const joins: ASTNode[] = [];
  const declared = new Map<string, number>();
  const declare = (pattern: unknown) => {
    for (const name of listNames(pattern)) declared.set(name, (declared.get(name) ?? 0) + 1);
  };
  const nodes: [node: ASTNode, isInJoin: boolean][] = [[program, false]];
  for (let next = nodes.pop(); next; next = nodes.pop()) {
    const [node, isInJoin] = next;
    const isOwnJoin = isJoin(node);
    if (isOwnJoin && !isInJoin) joins.push(node);
    if (/^(?:VariableDeclarator|Function|Class)/.test(node.type)) declare(node.id);
    if (/^Import.*Specifier$/.test(node.type)) declare(node.local);
    if (node.type === "CatchClause") declare(node.param);
    if (Array.isArray(node.params)) node.params.forEach(declare);
    for (const part of listNodes(node)) nodes.push([part, isOwnJoin]);
  }
  return { joins, declared };
}

/** Read the constants at the top of a file. A name that is declared twice can stand for either. */
function readConstants(
  program: ASTNode,
  declared: ReadonlyMap<string, number>,
): Map<string, string> {
  const constants = new Map<string, string>();
  for (const statement of listNodes(program)) {
    const declaration = (statement.declaration ?? statement) as ASTNode;
    if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const { type, id, init } of listNodes(declaration)) {
      const name = isNode(id) && id.type === "Identifier" ? String(id.name) : "";
      if (type !== "VariableDeclarator" || declared.get(name) !== 1) continue;
      const text = readFixedText(init, constants);
      if (text !== null) constants.set(name, text);
    }
  }
  return constants;
}

/** Read a text that is written in place or put together from constants. */
function readFixedText(node: unknown, constants: ReadonlyMap<string, string>): string | null {
  if (!isNode(node)) return null;
  let text: string | null = null;
  if (node.type === "StringLiteral") text = String(node.value);
  else if (node.type === "Identifier") text = constants.get(String(node.name)) ?? null;
  else if (isJoin(node)) {
    const texts = listParts(node).map((part) =>
      typeof part === "string" ? part : readFixedText(part, constants)
    );
    text = texts.includes(null) ? null : texts.join("");
  }
  return text !== null && ADDRESS_PART.test(text) ? text : null;
}

/** Empty when the joined text uses no constant. */
function inlineNames(
  join: ASTNode,
  constants: ReadonlyMap<string, string>,
  code: string,
): string {
  let inlined = "";
  let end = join.start!;
  const add = (parent: ASTNode) => {
    for (const part of listParts(parent)) {
      if (typeof part === "string") continue;
      const text = part.type === "Identifier" ? constants.get(String(part.name)) : undefined;
      if (isJoin(part)) add(part);
      if (text === undefined) continue;
      const isInTemplate = parent.type === "TemplateLiteral";
      inlined += code.slice(end, part.start! - (isInTemplate ? 2 : 0)); // `${`
      inlined += isInTemplate ? text : `"${text}"`;
      end = part.end! + (isInTemplate ? 1 : 0);
    }
  };
  add(join);
  if (!inlined) return "";
  return joinFixedTexts(inlined + code.slice(end, join.end!) + readNextCode(code, join.end!));
}

/** List the fixed texts and the values of a joined text in their order. */
function listParts(join: ASTNode): (string | ASTNode)[] {
  if (join.type === "BinaryExpression") return [join.left as ASTNode, join.right as ASTNode];
  const values = join.expressions as ASTNode[];
  return (join.quasis as ASTNode[]).flatMap(({ value }, index) => {
    const text = (value as { cooked?: string }).cooked ?? "\\"; // No part of an address.
    return values[index] ? [text, values[index]] : [text];
  });
}

/** List the names that a pattern declares. */
function listNames(pattern: unknown): string[] {
  if (!isNode(pattern)) return [];
  if (pattern.type === "Identifier") return [String(pattern.name)];
  if (pattern.type === "AssignmentPattern") return listNames(pattern.left);
  if (pattern.type.endsWith("Property")) return listNames(pattern.value);
  return [...listNodes(pattern)].flatMap(listNames);
}

function isJoin(node: ASTNode): boolean {
  return node.type === "TemplateLiteral" ||
    (node.type === "BinaryExpression" && node.operator === "+");
}

function isNode(value: unknown): value is ASTNode {
  return typeof (value as ASTNode | null)?.type === "string";
}

export function* listNodes(node: ASTNode): Generator<ASTNode> {
  for (const key in node) {
    if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
    const value = node[key];
    if (isNode(value)) yield value;
    else if (Array.isArray(value)) yield* value.filter(isNode);
  }
}
