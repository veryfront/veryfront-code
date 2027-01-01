import { MDX_DOCUMENT_LIMIT } from "veryfront/internal/errors";
import type { Root } from "mdast";
import type { Node, Parent } from "unist";

// Downstream AST plugins can scan sibling lists repeatedly. Admit a bounded
// tree before those plugins run, including the Markdown-to-HTML conversion.
const MAX_DOCUMENT_NODES = 25000;

export function remarkDocumentComplexity(): (tree: Root) => void {
  return (tree: Root): void => {
    let nodes = 1;
    const pending: Node[] = [tree];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (!("children" in node)) continue;
      const children = (node as Parent).children;
      nodes += children.length;
      if (nodes > MAX_DOCUMENT_NODES) {
        throw MDX_DOCUMENT_LIMIT.create();
      }
      // Count first, so an excessive sibling list is refused without adding
      // its members to the traversal stack.
      for (const child of children) pending.push(child);
    }
  };
}
