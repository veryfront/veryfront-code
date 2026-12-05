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
  _FPDFText_GetText(textPage: number, start: number, count: number, buffer: number): number;
}

/**
 * Largest PDF the WASM path accepts. PDFium holds the whole file in its heap,
 * and a wasm32 heap cannot pass 4 GiB, so a larger file fails up front instead
 * of growing the server process. Chat uploads default to 25 MiB.
 */
export const MAX_WASM_PDF_BYTES = 128 * 1024 * 1024;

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

function readPageText(pdfium: PdfiumModule, document: number, index: number): string {
  const page = pdfium._FPDF_LoadPage(document, index);
  if (!page) throw new Error(`Failed to load PDF page ${index + 1}`);
  try {
    const textPage = pdfium._FPDFText_LoadPage(page);
    if (!textPage) return "";
    try {
      const count = pdfium._FPDFText_CountChars(textPage);
      if (count <= 0) return "";
      // UTF-16 code units plus the terminating NUL.
      const buffer = pdfium._malloc((count + 1) * 2);
      if (!buffer) throw new Error(`Out of memory reading PDF page ${index + 1}`);
      try {
        const written = pdfium._FPDFText_GetText(textPage, 0, count, buffer);
        if (written <= 1) return "";
        // Read HEAPU8 after _malloc: growing the heap replaces the view.
        const bytes = pdfium.HEAPU8.subarray(buffer, buffer + (written - 1) * 2);
        return normalizePageText(new TextDecoder("utf-16le").decode(bytes));
      } finally {
        pdfium._free(buffer);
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
      for (let index = 0; index < total; index += 1) {
        const content = escapePageMarkerLookalikes(readPageText(pdfium, document, index));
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
