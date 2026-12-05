import { assertEquals, assertRejects } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import {
  extractPdfTextWithPdfium,
  MAX_WASM_PDF_BYTES,
  MAX_WASM_PDF_TEXT_CHARS,
  type PdfiumModule,
} from "./pdfium-text-extraction.ts";
import {
  assertThreePageBlankMiddleMarkers,
  buildThreePagePdfWithBlankMiddle,
} from "./test-utils.ts";

interface FakeChar {
  code: number;
  generated?: boolean;
  /** Centre of the character box; the fake page spans 0..100 in both axes. */
  at?: [number, number];
}

/** A PDFium stand-in with one page per entry; `null` text fails FPDFText_LoadPage. */
function fakePdfium(
  pages: (FakeChar[] | null | { count: number })[],
  read: { characters: number } = { characters: 0 },
): () => Promise<PdfiumModule> {
  const heap = new Uint8Array(1 << 16);
  let next = 8;
  const view = () => new DataView(heap.buffer);
  const module: PdfiumModule = {
    HEAPU8: heap,
    _malloc: (size) => {
      const pointer = next;
      next += (size + 7) & ~7;
      return pointer;
    },
    _free: () => {},
    _FPDF_InitLibrary: () => {},
    _FPDF_GetLastError: () => 0,
    _FPDF_LoadMemDocument: () => 1,
    _FPDF_CloseDocument: () => {},
    _FPDF_GetPageCount: () => pages.length,
    _FPDF_LoadPage: (_document, index) => index + 1,
    _FPDF_ClosePage: () => {},
    _FPDFText_LoadPage: (page) => (pages[page - 1] === null ? 0 : page),
    _FPDFText_ClosePage: () => {},
    _FPDFText_CountChars: (textPage) => {
      const page = pages[textPage - 1]!;
      return Array.isArray(page) ? page.length : page.count;
    },
    _FPDFText_GetUnicode: (textPage, index) => {
      read.characters += 1;
      return (pages[textPage - 1] as FakeChar[])[index]!.code;
    },
    _FPDFText_IsGenerated: (textPage, index) =>
      (pages[textPage - 1] as FakeChar[])[index]!.generated ? 1 : 0,
    _FPDFText_GetCharBox: (textPage, index, left, right, bottom, top) => {
      const [x, y] = (pages[textPage - 1] as FakeChar[])[index]!.at ?? [50, 50];
      view().setFloat64(left, x - 1, true);
      view().setFloat64(right, x + 1, true);
      view().setFloat64(bottom, y - 1, true);
      view().setFloat64(top, y + 1, true);
      return 1;
    },
    _FPDF_GetPageBoundingBox: (_page, rect) => {
      view().setFloat32(rect, 0, true);
      view().setFloat32(rect + 4, 100, true);
      view().setFloat32(rect + 8, 100, true);
      view().setFloat32(rect + 12, 0, true);
      return 1;
    },
  };
  return () => Promise.resolve(module);
}

const text = (value: string): FakeChar[] =>
  [...value].map((character) => ({ code: character.codePointAt(0)! }));
const pdf = new TextEncoder().encode("%PDF-1.7");

describe("extractPdfTextWithPdfium", () => {
  it("marks each page, blank pages included", async () => {
    const buffer = await buildThreePagePdfWithBlankMiddle();
    assertThreePageBlankMiddleMarkers(await extractPdfTextWithPdfium(new Uint8Array(buffer)));
  });

  it("refuses a PDF over the size limit before loading PDFium", async () => {
    let loaded = false;
    await assertRejects(
      () =>
        extractPdfTextWithPdfium(new Uint8Array(MAX_WASM_PDF_BYTES + 1), () => {
          loaded = true;
          return Promise.reject(new Error("must not load"));
        }),
      Error,
      "PDF is too large to extract",
    );
    assertEquals(loaded, false);
  });

  it("rejects bytes that are not a PDF", async () => {
    await assertRejects(
      () => extractPdfTextWithPdfium(new TextEncoder().encode("not a pdf")),
      Error,
      "Failed to open PDF",
    );
  });
  it("keeps characters outside the Basic Multilingual Plane", async () => {
    assertEquals(
      await extractPdfTextWithPdfium(pdf, fakePdfium([text("Sum 𝛴 ok 😀")])),
      "<!-- page 1 -->\n\nSum 𝛴 ok 😀",
    );
  });

  it("drops text the CropBox hides and keeps generated spaces and line breaks", async () => {
    const page: FakeChar[] = [
      ...text("Shown"),
      { code: 0x20, generated: true },
      { code: 0x53, at: [150, 50] },
      { code: 0x45, at: [50, -40] },
      ...text("text"),
      { code: 0x0d, generated: true },
      { code: 0x0a, generated: true },
      ...text("next"),
    ];
    assertEquals(
      await extractPdfTextWithPdfium(pdf, fakePdfium([page])),
      "<!-- page 1 -->\n\nShown text\nnext",
    );
  });

  it("fails when PDFium cannot build a page's text layer instead of reading it as blank", async () => {
    await assertRejects(
      () => extractPdfTextWithPdfium(pdf, fakePdfium([text("one"), null])),
      Error,
      "Failed to read the text of PDF page 2",
    );
    await assertRejects(
      () => extractPdfTextWithPdfium(pdf, fakePdfium([{ count: -1 }])),
      Error,
      "Failed to read the text of PDF page 1",
    );
  });

  it("refuses a text layer over the character limit before reading it", async () => {
    const read = { characters: 0 };
    await assertRejects(
      () =>
        extractPdfTextWithPdfium(
          pdf,
          fakePdfium([text("first"), { count: MAX_WASM_PDF_TEXT_CHARS }], read),
        ),
      Error,
      "PDF text is too large to extract",
    );
    assertEquals(read.characters, 5);
  });
});
