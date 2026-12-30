import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { matchContent } from "./content-passages.ts";

function normalizeText(value: string): string {
  return value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
}

function search(content: string, query: string) {
  const tokens = [...new Set(normalizeText(query).split(" ").filter((token) => token.length >= 2))];
  return matchContent(content, normalizeText(query), tokens, normalizeText);
}

// Page 52 of the ingested Moby-Dick PDF as the knowledge ingest writes it: PDF lines, no blank line between them.
const PAGE_52 = [
  "<!-- page 52 -->",
  "",
  "jacket seemed almost to drag him to the floor with the weight of the water it had absorbed. However,",
  "hat and coat and overshoes were one by one removed, and hung up in a little space in an adjacent",
  "corner; when, arrayed in a decent suit, he quietly approached the pulpit.",
  "Like most old fashioned pulpits, it was a very lofty one, and since a regular stairs to such a",
  "height would, by its long angle with the floor, seriously contract the already small area of the",
  "chapel, the architect, it seemed, had acted upon the hint of Father Mapple, and finished the pulpit",
  "without a stairs, substituting a perpendicular side ladder, like those used in mounting a ship",
  "from a boat at sea. The wife of a whaling captain had provided the chapel with a handsome pair of",
  "red worsted man-ropes for this ladder, which, being itself nicely headed, and stained with a",
  "mahogany colour, the whole contrivance, considering what manner of chapel it was, seemed by no",
  "means in bad taste.",
].join("\n");

describe("matchContent passages", () => {
  it("keeps BOM-prefixed OKF metadata out of passages and ranking", () => {
    for (const newline of ["\n", "\r\n"]) {
      const body = "The vacation policy is available.";
      const source = ["\uFEFF---", "type: note", "---custom: metadataonly", "---", body].join(
        newline,
      );
      assertEquals(search(source, "metadataonly"), null);
      assertEquals(search(source, "vacation policy"), search(body, "vacation policy"));
    }
  });

  it("keeps the first paragraph between an empty header and a Markdown divider", () => {
    for (const prefix of ["", "\uFEFF"]) {
      for (const newline of ["\n", "\r\n"]) {
        const body = "The vacation policy is available.";
        const source = prefix + ["---", "---", body, "", "---", "", "More details."].join(newline);
        assertEquals(search(source, "vacation policy"), search(body, "vacation policy"));
      }
    }
  });

  it("keeps the rest of the sentence after the last matched word", () => {
    const passage = search(PAGE_52, "How does Father Mapple get up into his pulpit?")?.passages[0];

    assertEquals(passage?.page, 52);
    assertStringIncludes(passage?.text ?? "", "hint of Father Mapple, and finished the pulpit");
    assertStringIncludes(passage?.text ?? "", "perpendicular side ladder");
    assertEquals(passage?.text.endsWith("from a boat at sea."), true, passage?.text);
  });

  it("bounds a passage whose sentence never ends", () => {
    const paragraph = `${"lorem ipsum ".repeat(40)}pulpit ${"dolor sit amet ".repeat(80)}`;
    const passage = search(paragraph, "pulpit")?.passages[0];

    assertStringIncludes(passage?.text ?? "", "pulpit");
    assertEquals((passage?.text.length ?? 0) <= 600, true, `length ${passage?.text.length}`);
    assertEquals((passage?.text.length ?? 0) >= 300, true, `length ${passage?.text.length}`);
  });
});
