/**
 * PDF text extraction straight from the PDFium WASM module that
 * `@kreuzberg/wasm` ships, one page at a time.
 *
 * The isolated WASM worker uses this for PDFs instead of Kreuzberg's own
 * `extractBytes`. Kreuzberg's WASM PDF path leaks in its Rust linear memory:
 * about 100 KiB per extracted character, never freed, and several seconds per
 * text page. A 17-page contract grew the worker to 3 GiB and ran past the 10-minute
 * timeout. Compiled server binaries cannot run the native subprocess, so every
 * PDF they extract takes this path. Reading each page's text layer directly
 * from PDFium and closing the page before the next one keeps memory at the
 * size of the document plus one page.
 *
 * Output matches the native per-page path: each page starts with
 * `<!-- page N -->`, marker-shaped page text is escaped, and a PDF with no text
 * layer returns "".
 *
 * @module extensions/ext-document-kreuzberg/pdfium-text-extraction
 */

import {
  emptyIfOnlyPageMarkers,
  escapePageMarkerLookalikes,
  pdfPageMarker,
} from "./extraction-config.ts";

/** The PDFium exports this module calls. */
export interface PdfiumModule {
  HEAPU8: Uint8Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _FPDF_InitLibrary(): void;
  _FPDF_GetLastError(): number;
  _FPDF_LoadMemDocument(dataPointer: number, size: number, password: number): number;
  _FPDF_CloseDocument(document: number): void;
  _FPDF_GetPageCount(document: number): number;
  _FPDF_LoadPage(document: number, index: number): number;
  _FPDF_ClosePage(page: number): void;
  _FPDFText_LoadPage(page: number): number;
  _FPDFText_ClosePage(textPage: number): void;
  _FPDFText_CountChars(textPage: number): number;
  _FPDFText_GetUnicode(textPage: number, index: number): number;
  _FPDFText_IsGenerated(textPage: number, index: number): number;
  _FPDFText_GetCharBox(
    textPage: number,
    index: number,
    left: number,
    right: number,
    bottom: number,
    top: number,
  ): number;
  _FPDF_GetPageBoundingBox(page: number, rect: number): number;
}

/**
 * Largest PDF the WASM path accepts. PDFium holds the whole file in its heap,
 * and a wasm32 heap cannot pass 4 GiB, so a larger file fails up front instead
 * of growing the server process. Chat uploads default to 25 MiB.
 */
export const MAX_WASM_PDF_BYTES = 128 * 1024 * 1024;

/**
 * Most text characters the WASM path returns for one PDF. A small compressed
 * page stream can expand into a huge text layer, so the count PDFium reports
 * is checked before any page's characters are read.
 */
export const MAX_WASM_PDF_TEXT_CHARS = 16 * 1024 * 1024;

const FPDF_ERR_PASSWORD = 4;

/** Loads a fresh PDFium instance from the `@kreuzberg/wasm` package. */
export async function loadPdfium(): Promise<PdfiumModule> {
  // pdfium.js is not in the package's export map, so resolve it next to the
  // package entry, as ./kreuzberg.ts does for compiled binaries.
  const pdfiumUrl = new URL("./pdfium.js", import.meta.resolve("@kreuzberg/wasm"));
  const imported = await import(pdfiumUrl.href) as { default?: unknown };
  if (typeof imported.default !== "function") {
    throw new Error("PDF extraction unavailable: PDFium module has no factory export");
  }
  const pdfium = await (imported.default as () => Promise<PdfiumModule>)();
  pdfium._FPDF_InitLibrary();
  return pdfium;
}

function pdfiumLoadError(pdfium: PdfiumModule): Error {
  const code = pdfium._FPDF_GetLastError();
  if (code === FPDF_ERR_PASSWORD) return new Error("PDF is password-protected");
  return new Error(`Failed to open PDF (PDFium error ${code})`);
}

/**
 * PDFium marks a hyphen it found at a line end with U+0002; other C0 controls
 * carry no text. Line breaks come back as CRLF.
 */
function normalizePageText(text: string): string {
  return text
    .replaceAll("\u0002", "-")
    .replace(/\r\n?/g, "\n")
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim();
}

/** A page's visible area (CropBox within MediaBox), in page coordinates. */
interface PageBounds {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

// Characters whose box only grazes the visible area by rounding still count as visible.
const BOUNDS_TOLERANCE = 0.5;

function readPageBounds(pdfium: PdfiumModule, page: number, index: number): PageBounds {
  // FS_RECTF: float left, top, right, bottom.
  const rect = pdfium._malloc(16);
  if (!rect) throw new Error(`Out of memory reading PDF page ${index + 1}`);
  try {
    if (!pdfium._FPDF_GetPageBoundingBox(page, rect)) {
      throw new Error(`Failed to read the bounds of PDF page ${index + 1}`);
    }
    // Read HEAPU8 after _malloc: growing the heap replaces the view.
    const view = new DataView(pdfium.HEAPU8.buffer, rect, 16);
    return {
      left: view.getFloat32(0, true),
      top: view.getFloat32(4, true),
      right: view.getFloat32(8, true),
      bottom: view.getFloat32(12, true),
    };
  } finally {
    pdfium._free(rect);
  }
}

/** Reads one character as text, or "" for one outside the visible page or without a code point. */
function readCharacter(
  pdfium: PdfiumModule,
  textPage: number,
  index: number,
  bounds: PageBounds,
  box: number,
): string {
  const code = pdfium._FPDFText_GetUnicode(textPage, index);
  // Spaces and line breaks PDFium generates have no box of their own.
  if (!pdfium._FPDFText_IsGenerated(textPage, index)) {
    // CropBox-hidden text is not part of the visible page; FPDFText_GetText would return it.
    if (!pdfium._FPDFText_GetCharBox(textPage, index, box, box + 8, box + 16, box + 24)) return "";
    const view = new DataView(pdfium.HEAPU8.buffer, box, 32);
    const left = view.getFloat64(0, true), right = view.getFloat64(8, true);
    const bottom = view.getFloat64(16, true), top = view.getFloat64(24, true);
    const x = (left + right) / 2, y = (bottom + top) / 2;
    if (
      x < bounds.left - BOUNDS_TOLERANCE || x > bounds.right + BOUNDS_TOLERANCE ||
      y < bounds.bottom - BOUNDS_TOLERANCE || y > bounds.top + BOUNDS_TOLERANCE
    ) return "";
  }
  // GetUnicode returns the full code point, so text outside the BMP survives.
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function readPageText(
  pdfium: PdfiumModule,
  document: number,
  index: number,
  budget: { remaining: number },
): string {
  const page = pdfium._FPDF_LoadPage(document, index);
  if (!page) throw new Error(`Failed to load PDF page ${index + 1}`);
  try {
    const textPage = pdfium._FPDFText_LoadPage(page);
    if (!textPage) throw new Error(`Failed to read the text of PDF page ${index + 1}`);
    try {
      const count = pdfium._FPDFText_CountChars(textPage);
      if (count < 0) throw new Error(`Failed to read the text of PDF page ${index + 1}`);
      if (count === 0) return "";
      if (count > budget.remaining) {
        throw new Error(
          `PDF text is too large to extract (more than ${MAX_WASM_PDF_TEXT_CHARS} characters)`,
        );
      }
      budget.remaining -= count;
      const bounds = readPageBounds(pdfium, page, index);
      // FPDFText_GetCharBox writes four doubles: left, right, bottom, top.
      const box = pdfium._malloc(32);
      if (!box) throw new Error(`Out of memory reading PDF page ${index + 1}`);
      try {
        const parts: string[] = [];
        for (let character = 0; character < count; character += 1) {
          parts.push(readCharacter(pdfium, textPage, character, bounds, box));
        }
        return normalizePageText(parts.join(""));
      } finally {
        pdfium._free(box);
      }
    } finally {
      pdfium._FPDFText_ClosePage(textPage);
    }
  } finally {
    pdfium._FPDF_ClosePage(page);
  }
}

/**
 * Extracts a PDF's text layer page by page with PDFium. Each page's text is
 * escaped, then prefixed with its `<!-- page N -->` marker; blank pages keep
 * their marker so N is always the page's position in the file.
 */
export async function extractPdfTextWithPdfium(
  bytes: Uint8Array,
  load: () => Promise<PdfiumModule> = loadPdfium,
): Promise<string> {
  if (bytes.byteLength > MAX_WASM_PDF_BYTES) {
    throw new Error(
      `PDF is too large to extract (${bytes.byteLength} bytes; limit ${MAX_WASM_PDF_BYTES})`,
    );
  }
  const pdfium = await load();
  const data = pdfium._malloc(bytes.byteLength);
  if (!data) throw new Error("Out of memory loading PDF");
  try {
    pdfium.HEAPU8.set(bytes, data);
    const document = pdfium._FPDF_LoadMemDocument(data, bytes.byteLength, 0);
    if (!document) throw pdfiumLoadError(pdfium);
    try {
      const total = pdfium._FPDF_GetPageCount(document);
      const pages: string[] = [];
      const budget = { remaining: MAX_WASM_PDF_TEXT_CHARS };
      for (let index = 0; index < total; index += 1) {
        const content = escapePageMarkerLookalikes(readPageText(pdfium, document, index, budget));
        pages.push(
          content ? `${pdfPageMarker(index + 1)}\n\n${content}` : pdfPageMarker(index + 1),
        );
      }
      return emptyIfOnlyPageMarkers(pages.join("\n\n"));
    } finally {
      pdfium._FPDF_CloseDocument(document);
    }
  } finally {
    // PDFium reads the document lazily, so the bytes stay until it is closed.
    pdfium._free(data);
  }
}
