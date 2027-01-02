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

it("only forwards bundle text references when Studio supports them", () => {
  for (
    const href of [
      "/references/xml/order-schema.xml",
      "/references/scripts/load.sh",
      "/references/data.csv",
    ]
  ) {
    assertEquals(knowledgeReference(href), null);
    assertEquals(knowledgeReference(href, true), href);
  }
  for (
    const href of [
      "/references/../secret.xml",
      "/references/%2e%2e/a.sh",
      "/references/file.bin",
      "//references/x.xml",
      "/app/a.xml",
      "https://example.com/references/a.xml",
    ]
  ) {
    assertEquals(knowledgeReference(href, true), null);
  }
});
