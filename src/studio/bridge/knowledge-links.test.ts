import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { knowledgeReference } from "./knowledge-links.ts";

describe("Knowledge preview references", () => {
  it("preserves the source spelling for the bundle resolver", () => {
    for (const href of ["/tables/orders.md", "../policies/revenue.md#terms", "orders.md"]) {
      assertEquals(knowledgeReference(href), href);
    }
  });
  it("leaves other targets to the browser", () => {
    for (
      const href of [
        "https://example.com/doc.md",
        "//example.com/doc.md",
        "#part",
        "a.pdf",
        "mailto:a.md",
        "a\\b.md",
        " /a.md",
      ]
    ) {
      assertEquals(knowledgeReference(href), null);
    }
  });
});
