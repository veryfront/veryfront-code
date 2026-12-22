import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, withTempDir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import { searchProjectKnowledge } from "#veryfront/knowledge/index.ts";

describe("scoped search excerpts", () => {
  it("removes private links before scoring without editing the authorized document", async () => {
    await withTempDir(async (projectDir) => {
      const path = "knowledge/allowed/report.md";
      const content = [
        "---",
        "title: Summary",
        "---",
        "[Vacation policy]() and [Local anchor](#details)",
        "",
        "Statement on file. [Private appendix](../private/debt.md) Balance due.",
        "",
        "[Public appendix](ok.md) and [Web](https://example.org)",
        "",
        "![hidden](%2e%2e/private/bank.png) [Other](/knowledge/private/finance.md)",
        "",
        "Read [confidential][id] and ![classified][id].",
        "",
        "[id]: ../private/ledger.md",
        "[id]: ../private/duplicate.md",
        "[unused]: ../private/unused.md",
        "",
        "Literal: `[example](../private/example.md)`",
      ].join("\r\n");
      await mkdir(join(projectDir, "knowledge/allowed"), { recursive: true });
      await writeTextFile(join(projectDir, path), content);
      const config = { projectDir, scope: "knowledge/allowed/**" };
      for (
        const query of [
          "debt",
          "bank",
          "finance",
          "confidential",
          "classified",
          "ledger",
          "duplicate",
          "unused",
        ]
      ) {
        const result = await searchProjectKnowledge({ query }, config);
        assertEquals(result.mode, "browse", query);
        assertEquals(result.data.map((item) => item.matched_fields), [[]], query);
        assertEquals(result.data[0]?.passages, undefined, query);
      }
      for (
        const [query, expected] of [
          ["vacation", "[Vacation policy]()"],
          ["anchor", "[Local anchor](#details)"],
          ["statement", "Statement on file."],
          ["balance", "Balance due."],
          ["public", "[Public appendix](ok.md)"],
          ["web", "https://example.org"],
          ["literal", "../private/example.md"],
        ] as const
      ) {
        const matches = await searchProjectKnowledge({ query }, config);
        const excerpt = matches.data[0]?.passages?.[0]?.text ?? "";
        assertStringIncludes(excerpt, expected);
        assertEquals(excerpt.includes("debt"), false);
      }
      assertEquals(
        (await searchProjectKnowledge({ lookup_target: path }, config)).data[0]?.content,
        content,
      );
    });
  });
  it("uses the configured root for absolute and relative links", async () => {
    await withTempDir(async (projectDir) => {
      const root = "docs/knowledge";
      await mkdir(join(projectDir, root, "public"), { recursive: true });
      await writeTextFile(
        join(projectDir, root, "public/report.md"),
        [
          "[Authorized appendix](/docs/knowledge/public/appendix.md)",
          "[Reference](/public/reference.md)",
          "[Outside](../../outside.md)",
          "[Denied](/private/invoice.md)",
        ].join("\n\n"),
      );
      for (const contentDir of [root, "./docs/knowledge/", join(projectDir, root)]) {
        const config = { projectDir, contentDir, scope: "docs/knowledge/public/**" };
        for (const query of ["authorized", "reference", "invoice", "outside"]) {
          const result = await searchProjectKnowledge({ query }, config);
          assertEquals(
            result.mode,
            query === "authorized" || query === "reference" ? "search" : "browse",
            query,
          );
        }
      }
    });
  });
});
