/**
 * Shared fixtures for the ext-document-kreuzberg tests.
 *
 * @module extensions/ext-document-kreuzberg/test-utils
 */

import { assertEquals, assertMatch } from "@std/assert";
import { PDFDocument, StandardFonts } from "pdf-lib";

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
