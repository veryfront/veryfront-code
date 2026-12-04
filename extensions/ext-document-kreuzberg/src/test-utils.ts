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

/** Asserts each page marker appears once, in page order, before that page's text. */
export function assertPageMarkers(content: string): void {
  for (const page of [1, 2, 3]) {
    assertEquals(content.split(`<!-- page ${page} -->`).length, 2, `page ${page} marker count`);
  }
  assertMatch(
    content,
    /^\s*<!-- page 1 -->\s+Alpha first page\s+<!-- page 2 -->\s+<!-- page 3 -->\s+Gamma third page\s*$/,
  );
}
