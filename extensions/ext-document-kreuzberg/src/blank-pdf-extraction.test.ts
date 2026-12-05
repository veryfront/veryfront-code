/**
 * A PDF with no text layer (scanned or image-only) must extract to "", not to
 * page markers alone, so callers can still detect that nothing was extracted.
 *
 * @module extensions/ext-document-kreuzberg/blank-pdf-extraction.test
 */

import { assertEquals } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import type { KreuzbergExtractor } from "veryfront/extensions/compat";
import { KreuzbergDocumentExtractor } from "./index.ts";
import { extractNativeDocument } from "./native-extraction.ts";
import { buildBlankPdf } from "./test-utils.ts";

const PAGE_COUNT = 3;

/** What kreuzberg returns for a whole-file parse of a PDF with no text layer. */
const MARKERS_ONLY_CONTENT = Array.from(
  { length: PAGE_COUNT },
  (_, index) => `\n\n<!-- page ${index + 1} -->\n\n`,
).join("");

function stubExtractor(content: string): () => Promise<KreuzbergExtractor> {
  return () =>
    Promise.resolve({
      extractBytes: () => Promise.resolve({ content }),
    } as unknown as KreuzbergExtractor);
}

describe("blank PDF extraction", () => {
  it("returns an empty string from native progress extraction", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);
    let pages = 0;

    const content = await extractNativeDocument(buffer, "application/pdf", {
      mode: "progress",
      emitProgress: () => {
        pages += 1;
      },
      loadNative: stubExtractor(""),
    });

    assertEquals(pages, PAGE_COUNT);
    assertEquals(content, "");
  });

  it("returns an empty string from native whole-file extraction", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);

    const content = await extractNativeDocument(buffer, "application/pdf", {
      mode: "whole-file",
      emitProgress: () => {},
      loadNative: stubExtractor(MARKERS_ONLY_CONTENT),
    });

    assertEquals(content, "");
  });

  it("returns an empty string from the whole-file native loader seam", async () => {
    const buffer = await buildBlankPdf(PAGE_COUNT);
    const extractor = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      loadNativeKreuzberg: stubExtractor(MARKERS_ONLY_CONTENT),
      extractInWorkerDeno: () => Promise.reject(new Error("worker fallback must not run")),
    });

    assertEquals(await extractor.extractInWorker(buffer, "application/pdf"), "");
  });

  it(
    "returns an empty string from the isolated WASM worker",
    { sanitizeResources: false, sanitizeOps: false },
    async () => {
      const buffer = await buildBlankPdf(PAGE_COUNT);
      const extractor = new KreuzbergDocumentExtractor({
        isDenoRuntime: true,
        extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
        logger: { warn: () => {} },
      });

      assertEquals(await extractor.extractInWorker(buffer, "application/pdf"), "");
    },
  );
});
