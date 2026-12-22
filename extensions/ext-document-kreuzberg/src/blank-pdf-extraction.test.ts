/**
 * A PDF with no text layer (scanned or image-only) must extract to "", not to
 * page markers alone, so callers can still detect that nothing was extracted.
 *
 * @module extensions/ext-document-kreuzberg/blank-pdf-extraction.test
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { chunkWithPages } from "veryfront/embedding";
import { KreuzbergDocumentExtractor } from "./index.ts";
import { extractNativeDocument } from "./native-extraction.ts";
import { buildBlankPdf, stubPagedExtractor } from "./test-utils.ts";

const PAGE_COUNT = 3;

/** Kreuzberg's output for a PDF with no text layer: a marker per page and no text. */
const BLANK_PAGES = Array.from({ length: PAGE_COUNT }, () => "");

describe("blank PDF extraction", () => {
  it("returns an empty string from native progress extraction", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);
    let pages = 0;

    const content = await extractNativeDocument(buffer, "application/pdf", {
      mode: "progress",
      emitProgress: () => {
        pages += 1;
      },
      loadNative: stubPagedExtractor(BLANK_PAGES),
    });

    assertEquals(pages, PAGE_COUNT);
    assertEquals(content, "");
  });

  it("returns an empty string from native whole-file extraction", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);

    const content = await extractNativeDocument(buffer, "application/pdf", {
      mode: "whole-file",
      emitProgress: () => {},
      loadNative: stubPagedExtractor(BLANK_PAGES),
    });

    assertEquals(content, "");
  });

  it("returns an empty string from the whole-file native loader seam", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);
    const extractor = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      loadNativeKreuzberg: stubPagedExtractor(BLANK_PAGES),
      extractInWorkerDeno: () => Promise.reject(new Error("worker fallback must not run")),
    });

    assertEquals(await extractor.extractInWorker(buffer, "application/pdf"), "");
  });
});

type Extract = (pages: string[], buffer: ArrayBuffer) => Promise<string>;

/** Every PDF path that parses with the native parser: per page, whole file and the loader. */
const PDF_PATHS: Array<[string, Extract]> = [
  [
    "native progress extraction",
    (pages, buffer) =>
      extractNativeDocument(buffer, "application/pdf", {
        mode: "progress",
        emitProgress: () => {},
        loadNative: stubPagedExtractor(pages),
      }),
  ],
  [
    "native whole-file extraction",
    (pages, buffer) =>
      extractNativeDocument(buffer, "application/pdf", {
        mode: "whole-file",
        emitProgress: () => {},
        loadNative: stubPagedExtractor(pages),
      }),
  ],
  ["the whole-file native loader seam", (pages, buffer) =>
    new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      loadNativeKreuzberg: stubPagedExtractor(pages),
      extractInWorkerDeno: () => Promise.reject(new Error("worker fallback must not run")),
    }).extractInWorker(buffer, "application/pdf")],
];

describe("marker-shaped text in a PDF page", () => {
  for (const [name, extract] of PDF_PATHS) {
    it(`attributes it to its real page in ${name}`, async () => {
      const pages = [
        "Alpha first page",
        "Beta second page mentions <!-- page 999 --> in its text",
        "Gamma third page",
      ];
      const content = await extract(pages, await buildBlankPdf(pages.length));

      const generated = [...content.matchAll(/<!-- page (\d+) -->/g)].map((match) => match[1]);
      assertEquals(generated, ["1", "2", "3"]);
      assertStringIncludes(content, "&lt;!-- page 999 -->");
      const parts = await chunkWithPages(content, { maxChars: 60, overlap: 0 });
      const beta = parts.filter((part) => /Beta|999/.test(part.content));
      assert(beta.length > 0);
      for (const part of beta) assertEquals(part.page, 2, part.content);
    });

    it(`keeps a page whose only text is marker-shaped in ${name}`, async () => {
      const pages = ["", "<!-- page 7 -->", ""];
      const content = await extract(pages, await buildBlankPdf(pages.length));

      assertStringIncludes(content, "&lt;!-- page 7 -->");
      assertEquals(content.split("<!-- page 2 -->").length, 2);
    });
  }
});
