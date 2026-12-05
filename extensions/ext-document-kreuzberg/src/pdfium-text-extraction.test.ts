import { assertEquals, assertRejects } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { extractPdfTextWithPdfium, MAX_WASM_PDF_BYTES } from "./pdfium-text-extraction.ts";
import {
  assertThreePageBlankMiddleMarkers,
  buildThreePagePdfWithBlankMiddle,
} from "./test-utils.ts";

describe("extractPdfTextWithPdfium", () => {
  // PDFium's WASM instance stays alive for the test process.
  const opts = { sanitizeResources: false, sanitizeOps: false };

  it("marks each page, blank pages included", opts, async () => {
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

  it("rejects bytes that are not a PDF", opts, async () => {
    await assertRejects(
      () => extractPdfTextWithPdfium(new TextEncoder().encode("not a pdf")),
      Error,
      "Failed to open PDF",
    );
  });
});
