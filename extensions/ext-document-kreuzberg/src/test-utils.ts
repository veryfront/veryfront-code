/**
 * Shared fixtures for the ext-document-kreuzberg tests.
 *
 * @module extensions/ext-document-kreuzberg/test-utils
 */

import { assertEquals, assertMatch } from "@std/assert";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { KreuzbergExtractor } from "veryfront/internal/extensions/compat";

/** Three pages: text on pages 1 and 3, page 2 blank. */
export async function buildThreePagePdfWithBlankMiddle(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage().drawText("Alpha first page", { x: 50, y: 700, size: 18, font });
  doc.addPage();
  doc.addPage().drawText("Gamma third page", { x: 50, y: 700, size: 18, font });
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** One page per entry, each drawing its text; an empty entry is a blank page. */
export async function buildPdfWithPageTexts(texts: string[]): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) {
    const page = doc.addPage();
    if (text) page.drawText(text, { x: 50, y: 700, size: 18, font });
  }
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** `pageCount` pages of `lineCount` text lines each, starting "Page P line L ". */
export async function buildTextDensePdf(
  pageCount: number,
  lineCount: number,
): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let page = 1; page <= pageCount; page += 1) {
    const pdfPage = doc.addPage();
    for (let line = 0; line < lineCount; line += 1) {
      pdfPage.drawText(`Page ${page} line ${line} lorem ipsum dolor sit amet consectetur`, {
        x: 40,
        y: 780 - line * 14,
        size: 9,
        font,
      });
    }
  }
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** The wrapped paragraph lines {@link buildWrappedParagraphPdf} draws, top to bottom. */
export const WRAPPED_PARAGRAPH_LINES = [
  "Servers negotiate TLS 1.3 for every",
  "connection and reject older protocol",
  "versions before any data is sent.",
];

/**
 * One page: a heading, a paragraph wrapped over three lines with a raised
 * footnote marker "1" after its last word, a 2x2 table, and the footnote.
 */
export async function buildWrappedParagraphPdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const draw = (text: string, x: number, y: number, size = 12) =>
    page.drawText(text, { x, y, size, font });
  draw("Transport security", 72, 720, 16);
  WRAPPED_PARAGRAPH_LINES.forEach((line, index) => draw(line, 72, 690 - index * 15));
  const last = WRAPPED_PARAGRAPH_LINES.at(-1)!;
  draw("1", 72 + font.widthOfTextAtSize(last, 12) + 1, 665, 7);
  draw("Protocol", 72, 600);
  draw("Version", 220, 600);
  draw("TLS", 72, 580);
  draw("1.3", 220, 580);
  draw("1 Earlier versions are disabled.", 72, 100, 9);
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** `pageCount` pages with no text layer, like a scanned or image-only PDF. */
export async function buildBlankPdf(pageCount: number): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  for (let page = 0; page < pageCount; page += 1) doc.addPage();
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Asserts the markers for `buildThreePagePdfWithBlankMiddle`: each page marker
 * appears once, in page order, before that page's text. Fits only that fixture.
 */
export function assertThreePageBlankMiddleMarkers(content: string): void {
  for (const page of [1, 2, 3]) {
    assertEquals(content.split(`<!-- page ${page} -->`).length, 2, `page ${page} marker count`);
  }
  assertMatch(
    content,
    /^\s*<!-- page 1 -->\s+Alpha first page\s+<!-- page 2 -->\s+<!-- page 3 -->\s+Gamma third page\s*$/,
  );
}

/**
 * A stub parser that returns `pages` as Kreuzberg would. A whole-file parse whose
 * config asks for page markers gets every page behind a marker in the requested
 * format. A parse without markers returns the next page, as one-page parses do.
 */
export function stubPagedExtractor(pages: string[]): () => Promise<KreuzbergExtractor> {
  let next = 0;
  const extractor: KreuzbergExtractor = {
    extractBytes: (_bytes, _mimeType, config) => {
      const format = markerFormatOf(config);
      const content = format
        ? pages.map((text, index) => format.replace("{page_num}", String(index + 1)) + text)
          .join("")
        : pages[next++] ?? "";
      return Promise.resolve({ content });
    },
  };
  return () => Promise.resolve(extractor);
}

function markerFormatOf(config: Record<string, unknown> | null | undefined): string | undefined {
  const pages = config?.pages;
  if (typeof pages !== "object" || pages === null || !("markerFormat" in pages)) return undefined;
  const { markerFormat } = pages;
  return typeof markerFormat === "string" ? markerFormat : undefined;
}
