import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { matchFrontMatterSource } from "./front-matter-source.ts";

describe("front matter source offsets", () => {
  it("locates exact source slices for LF, CRLF and Unicode", () => {
    for (const newline of ["\n", "\r\n"]) {
      const metadata = "title: 日本語";
      const body = "Body\n---\nMore";
      const text = `---${newline}${metadata}${newline}---${newline}${body}`;
      const result = matchFrontMatterSource(text)!;
      assertEquals(result.frontMatter, metadata);
      assertEquals(result.body, body);
      assertEquals(result.frontMatterStart, 3 + newline.length);
      assertEquals(
        text.slice(result.frontMatterStart, result.frontMatterStart + metadata.length),
        metadata,
      );
      assertEquals(text.slice(result.bodyStart), body);
    }
  });
  it("handles empty metadata, empty bodies and the compiler's inline closing boundary", () => {
    assertEquals(matchFrontMatterSource("---\n---"), {
      frontMatter: "",
      body: "",
      frontMatterStart: 4,
      bodyStart: 7,
    });
    assertEquals(matchFrontMatterSource("---\ntitle: Hello---\nBody")?.frontMatter, "title: Hello");
    assertEquals(matchFrontMatterSource("---\nx: 1\n---")?.body, "");
  });
  it("requires an opening boundary at the start and a complete closing delimiter", () => {
    for (const text of ["", "text", " ---\nx: 1\n---", "---x\n---", "---\nx: 1", "---\nx---tail"]) {
      assertEquals(matchFrontMatterSource(text), undefined);
    }
  });
});
