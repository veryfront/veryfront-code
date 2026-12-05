import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { chunk, chunkWithOffsets, chunkWithPageMarkers, chunkWithPages } from "./chunk.ts";

describe("embedding/chunk", () => {
  it("returns the whole text as one chunk when within maxChars", async () => {
    assertEquals(await chunk("short text", { maxChars: 100 }), ["short text"]);
  });

  it("returns text under the default maxChars (2000) as a single chunk", async () => {
    const text = "a".repeat(1999);
    assertEquals(await chunk(text), [text]);
  });

  it("handles empty input", async () => {
    assertEquals(await chunk(""), [""]);
  });

  it("prefers the paragraph separator and keeps paragraphs intact", async () => {
    // maxChars large enough for one paragraph but not two → split on "\n\n".
    const chunks = await chunk("para-one\n\npara-two", { maxChars: 10, overlap: 0 });
    assertEquals(chunks, ["para-one", "para-two"]);
  });

  it("splits on lines when there are no paragraph breaks", async () => {
    const chunks = await chunk("line-one\nline-two\nline-three", { maxChars: 10, overlap: 0 });
    assertEquals(
      chunks,
      ["line-one", "line-two", "line-three"],
      "line-level splitting must emit whole lines, never mid-word character splits",
    );
  });

  it("recurses to finer separators so no chunk exceeds maxChars", async () => {
    // A single paragraph far larger than maxChars forces recursion
    // paragraph → line → word → character.
    const text = Array.from({ length: 50 }, (_, i) => `word${i}`).join(" ");
    const maxChars = 12;
    const chunks = await chunk(text, { maxChars, overlap: 0 });
    assertEquals(chunks.length > 1, true);
    for (const c of chunks) assertEquals(c.length <= maxChars, true);
  });

  it("falls back to character splitting when a single token exceeds maxChars", async () => {
    // No separators present and one long token → char-level split (sep = "").
    const text = "x".repeat(25);
    const chunks = await chunk(text, { maxChars: 10, overlap: 0, separators: [""] });
    assertEquals(chunks.length > 1, true);
    for (const c of chunks) assertEquals(c.length <= 10, true);
    // Char-split chunks are substrings that reconstruct the original.
    assertEquals(chunks.join(""), text);
  });

  it("carries an overlap tail from each chunk into the next", async () => {
    const overlap = 3;
    const text = "abcdefghijklmnopqrstuvwxyz";
    const chunks = await chunk(text, { maxChars: 8, overlap, separators: [""] });
    assertEquals(chunks.length > 1, true);
    // Each non-first chunk begins with the trailing `overlap` chars of the prior chunk.
    for (let i = 1; i < chunks.length; i++) {
      const prevTail = chunks[i - 1].slice(-overlap);
      assertEquals(chunks[i].startsWith(prevTail), true, `chunk ${i} should carry overlap`);
    }
  });

  it("overlap: 0 produces clean, non-cascading chunks (regression)", async () => {
    // Regression for the `slice(-0)` bug: with overlap 0 the splitter must NOT
    // carry the whole previous chunk forward (which cascaded into an explosion
    // of ever-growing duplicated chunks).
    const chunks = await chunk("a".repeat(30), { maxChars: 10, overlap: 0, separators: [""] });
    assertEquals(chunks, ["aaaaaaaaaa", "aaaaaaaaaa", "aaaaaaaaaa"]);
  });

  it("respects a custom separators list", async () => {
    // Only split on '|'; spaces are not separators here.
    const chunks = await chunk("aa|bb|cc", { maxChars: 4, overlap: 0, separators: ["|", ""] });
    for (const c of chunks) assertEquals(c.length <= 4, true);
    assertEquals(chunks.includes("aa"), true);
  });

  describe("page markers", () => {
    const pageText = (page: number, words: number) =>
      Array.from({ length: words }, (_, i) => `p${page}w${i}`).join(" ");
    // Same layout as PDF extraction: each page starts with `\n\n<!-- page N -->\n\n`.
    const pdfText = (wordsPerPage: number[]) =>
      wordsPerPage.map((words, i) => `\n\n<!-- page ${i + 1} -->\n\n${pageText(i + 1, words)}`)
        .join("");

    /** Asserts the chunk starts with a page marker and every whole word sits on its marked page. */
    function assertCitesItsPages(content: string, index: number): void {
      const leading = /^<!-- page (\d+) -->/.exec(content);
      assert(leading, `chunk ${index} must start with a page marker: ${content.slice(0, 40)}`);
      assertEquals(
        /^<!-- page \d+ -->\s+<!-- page \d+ -->/.test(content),
        false,
        `chunk ${index} must not stack a prefix on an existing marker`,
      );
      let page = Number(leading[1]);
      for (const match of content.matchAll(/<!-- page (\d+) -->|\bp(\d+)w\d+\b/g)) {
        if (match[1]) page = Number(match[1]);
        else assertEquals(Number(match[2]), page, `chunk ${index} word ${match[0]}`);
      }
    }

    it("marks every chunk of a page longer than the default limit with its page", async () => {
      // Page 2 is about 5,000 characters, so it spans several 2,000-character chunks.
      const text = pdfText([40, 800, 30]);
      const chunks = await chunk(text, { pageMarkers: true });
      assert(chunks.length >= 4, `expected page 2 to split, got ${chunks.length} chunks`);
      chunks.forEach((content, index) => {
        assert(content.length <= 2_000, `chunk ${index} is ${content.length} characters`);
        assertCitesItsPages(content.trimStart(), index);
      });
      const page2Chunks = chunks.filter((content) => content.includes("p2w"));
      assert(page2Chunks.length >= 3);
      for (const content of page2Chunks.slice(1)) {
        assert(content.startsWith("<!-- page 2 -->\n\n"), content.slice(0, 40));
      }
    });

    it("keeps prefixed chunks within a custom maxChars", async () => {
      const text = pdfText([5, 120, 5]);
      const chunks = await chunk(text, { maxChars: 120, overlap: 30, pageMarkers: true });
      assert(chunks.length > 3);
      chunks.forEach((content, index) => {
        assert(content.length <= 120, `chunk ${index} is ${content.length} characters`);
        assertCitesItsPages(content.trimStart(), index);
      });
    });

    it("accepts an overrun only when maxChars cannot hold a prefix", async () => {
      // "<!-- page 1 -->\n\n" is 17 characters, so a 10-character limit cannot hold it.
      const chunks = await chunk("<!-- page 1 -->\n\nabcdefghij", {
        maxChars: 10,
        overlap: 0,
        pageMarkers: true,
      });
      assert(chunks.length > 1);
      for (const content of chunks.slice(1)) {
        assert(content.startsWith("<!-- page 1 -->\n\n"), content);
        assert(content.length <= 17 + 1, `chunk is ${content.length} characters`);
      }
    });

    it("names the page on a chunk that holds only part of its marker", async () => {
      // A 20-character limit leaves a 3-character budget, which splits the 15-character marker.
      const chunks = await chunk("<!-- page 1 -->\n\nabcdefghij", {
        maxChars: 20,
        overlap: 0,
        pageMarkers: true,
      });
      assert(chunks.length > 1);
      for (const content of chunks.filter((part) => part.trim())) {
        assert(content.trimStart().startsWith("<!-- page 1 -->"), JSON.stringify(content));
      }
    });

    it("keeps offsets on the source span, not the prefix", async () => {
      const text = pdfText([5, 300]);
      const parts = await chunkWithPageMarkers(text, { maxChars: 200, overlap: 20 });
      assert(parts.length > 2);
      for (const part of parts) {
        const source = text.slice(part.startOffset, part.endOffset);
        assert(part.content.endsWith(source), "content must end with its source span");
        const prefix = part.content.slice(0, part.content.length - source.length);
        assert(prefix === "" || /^<!-- page \d+ -->\n\n$/.test(prefix), prefix);
      }
    });

    it("chunks text without page markers exactly as before", async () => {
      const text = Array.from({ length: 900 }, (_, i) => `word${i}${i % 7 ? " " : "\n"}`).join("");
      for (const options of [undefined, { maxChars: 50, overlap: 10 }]) {
        const plain = (await chunkWithOffsets(text, options)).map((part) => part.content);
        assertEquals(await chunk(text, options), plain);
        assertEquals(
          await chunkWithPageMarkers(text, options),
          await chunkWithOffsets(text, options),
        );
      }
    });

    it("records each chunk's page while keeping content on its source span", async () => {
      const text = pdfText([40, 800, 30]);
      const parts = await chunkWithPages(text);
      assert(parts.length >= 4);
      for (const [index, part] of parts.entries()) {
        assertEquals(part.content, text.slice(part.startOffset, part.endOffset));
        assert(part.pageText.length <= 2_000, `chunk ${index} is ${part.pageText.length}`);
        assertCitesItsPages(part.pageText.trimStart(), index);
        assertEquals(part.page, Number(/^<!-- page (\d+) -->/.exec(part.pageText.trimStart())![1]));
      }
    });

    it("does not throw on text with a very large number of page markers", async () => {
      // A spread of this many values into Math.max exceeds the engine's argument limit.
      const text = Array.from({ length: 200_000 }, (_, i) => `<!-- page ${i + 1} -->`).join("\n");
      const parts = await chunkWithPages(text);
      assert(parts.length > 1);
      for (const part of parts) assert(part.pageText.length <= 2_000);
    });

    it("treats a page number longer than six digits as plain text", async () => {
      // A marker this long would shrink the chunk budget to one character.
      const huge = `<!-- page ${"9".repeat(2_000)} -->`;
      const text = `${huge}\n\n${pageText(1, 900)}`;
      const parts = await chunkWithPages(text);
      assertEquals(
        parts.map(({ content, startOffset, endOffset }) => ({ content, startOffset, endOffset })),
        await chunkWithOffsets(text),
      );
      assert(parts.length < 20, `expected a handful of chunks, got ${parts.length}`);
      for (const part of parts) assertEquals(part.page, undefined);
    });

    it("reserves at most the longest six-digit prefix next to an oversized marker", async () => {
      const text = `<!-- page ${"9".repeat(2_000)} -->\n\n<!-- page 999999 -->\n\n${
        pageText(1, 900)
      }`;
      const parts = await chunkWithPages(text);
      assert(parts.length < 20, `expected a handful of chunks, got ${parts.length}`);
      // The reservation is at most 22 characters ("<!-- page 999999 -->\n\n"), so the
      // text splits into a handful of chunks rather than one per character.
      for (const part of parts) assert(part.pageText.length <= 2_000);
      assertEquals(parts.at(-1)!.page, 999_999);
    });

    it("ignores marker-shaped text unless page markers are turned on", async () => {
      const text = pdfText([40, 800, 30]);
      const plain = (await chunkWithOffsets(text)).map((part) => part.content);
      assertEquals(await chunk(text), plain);
      assertEquals(await chunk(text, { pageMarkers: false }), plain);
      // Without the option, later chunks of page 2 carry no added marker.
      const page2 = plain.filter((content) => content.includes("p2w"));
      assert(page2.slice(1).every((content) => !content.startsWith("<!-- page")));
    });

    it("does not prefix text before the first page marker", async () => {
      const text = `${"intro ".repeat(30)}\n\n<!-- page 1 -->\n\n${pageText(1, 10)}`;
      const chunks = await chunk(text, { maxChars: 100, overlap: 0, pageMarkers: true });
      assert(chunks[0]!.startsWith("intro"));
    });
  });
});
