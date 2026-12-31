import type { ASTNode } from "#veryfront/extensions/parser/index.ts";

export function isNode(value: unknown): value is ASTNode {
  return typeof value === "object" && value !== null &&
    typeof (value as { type?: unknown }).type === "string";
}
