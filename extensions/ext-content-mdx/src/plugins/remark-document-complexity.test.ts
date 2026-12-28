import { assertEquals, assertThrows } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import type { Root } from "mdast";
import { remarkDocumentComplexity } from "./remark-document-complexity.ts";

function siblings(count: number): Root {
  return {
    type: "root",
    children: Array.from({ length: count }, () => ({ type: "paragraph", children: [] })),
  };
}

describe("remarkDocumentComplexity", () => {
  it("preserves documents at the node boundary", () => {
    const tree = siblings(9999);
    remarkDocumentComplexity()(tree);
    assertEquals(tree.children.length, 9999);
  });

  it("refuses excessive sibling nodes with a clear error", () => {
    assertThrows(
      () => remarkDocumentComplexity()(siblings(10000)),
      Error,
      "MDX document exceeds 10000 nodes",
    );
  });

  it("counts nested nodes without recursion", () => {
    const tree = siblings(9998);
    tree.children.push({ type: "paragraph", children: [{ type: "text", value: "text" }] });
    assertThrows(
      () => remarkDocumentComplexity()(tree),
      Error,
      "MDX document exceeds 10000 nodes",
    );
  });

  it("preserves large code fences with few nodes", () => {
    const value = "<script ".repeat(100000);
    const tree: Root = { type: "root", children: [{ type: "code", lang: "html", value }] };
    remarkDocumentComplexity()(tree);
    assertEquals(tree.children[0], { type: "code", lang: "html", value });
  });
});
