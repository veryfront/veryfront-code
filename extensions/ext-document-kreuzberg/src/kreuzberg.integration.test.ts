/**
 * End-to-end integration tests for kreuzberg extraction via the DocumentExtractor
 * contract. Lives inside the extension so `@kreuzberg/wasm` resolves through
 * the extension's own import map, not core's. Exercises the same surface the
 * `loadUpload` worker uses in production (extension installed + registered).
 *
 * @module extensions/ext-document-kreuzberg/test
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { loadUpload } from "veryfront/embedding";
import { ExtensionLoader } from "../../../src/extensions/loader.ts";
import { createBuiltinExtensions } from "../../../src/extensions/builtin-extensions.ts";
import {
  createEvalReportExporterRegistry,
  EvalReportExporterRegistryName,
} from "../../../src/extensions/eval/index.ts";
import {
  createLLMProviderRegistry,
  LLMProviderRegistryName,
} from "../../../src/extensions/llm/index.ts";
import { extractionPlanForMimeType } from "./extraction-config.ts";
import { KreuzbergDocumentExtractor } from "./index.ts";
import { extractNativeDocument } from "./native-extraction.ts";
import { extractPdfTextWithPdfium } from "./pdfium-text-extraction.ts";
import {
  assertThreePageBlankMiddleMarkers,
  buildBlankPdf,
  buildPdfWithPageTexts,
  buildTextDensePdf,
  buildThreePagePdfWithBlankMiddle,
  buildWrappedParagraphPdf,
  WRAPPED_PARAGRAPH_LINES,
} from "./test-utils.ts";

/** Page 2 shows a marker-shaped string as visible text. */
const MARKER_SHAPED_PAGES = ["Alpha first page", "<!-- page 999 -->", "Gamma third page"];

/** Generated markers stay in page order; the visible marker-shaped text is escaped. */
function assertMarkerShapedTextEscaped(content: string): void {
  const generated = [...content.matchAll(/<!-- page (\d+) -->/g)].map((match) => match[1]);
  assertEquals(generated, ["1", "2", "3"]);
  assertStringIncludes(content, "&lt;!-- page 999 -->");
}

/**
 * The wrapped paragraph of `buildWrappedParagraphPdf` is one line; its heading,
 * table rows and footnote keep their own lines; no digit moved.
 */
function assertWrappedParagraphUnwrapped(content: string): void {
  assertStringIncludes(content, `${WRAPPED_PARAGRAPH_LINES.join(" ")}1`);
  const lines = content.split(/\r?\n/);
  for (const line of ["Transport security", "Protocol Version", "TLS 1.3"]) {
    assert(lines.includes(line), `line kept: ${line}`);
  }
  assert(lines.includes("1 Earlier versions are disabled."), "footnote kept");
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s/g, "");
}

function toBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("ext-document-kreuzberg integration", () => {
  // Kreuzberg's WASM init holds resources Deno's sanitizer cannot track, so
  // we disable resource/op sanitization on each test (matches the old
  // upload-loader worker tests).
  const opts = { sanitizeResources: false, sanitizeOps: false };

  it("extracts text from HTML", opts, async () => {
    const impl = new KreuzbergDocumentExtractor();
    const { extractBytes } = await impl.importKreuzberg();
    const html = "<html><body><h1>Hello</h1><p>World paragraph.</p></body></html>";
    const result = await extractBytes(toBytes(html), "text/html");
    assertStringIncludes(result.content, "Hello");
    assertStringIncludes(result.content, "World paragraph");
  });

  it("extracts text from XML", opts, async () => {
    const impl = new KreuzbergDocumentExtractor();
    const { extractBytes } = await impl.importKreuzberg();
    const xml = '<?xml version="1.0"?><root><item>Test content</item></root>';
    const result = await extractBytes(toBytes(xml), "text/xml");
    assertStringIncludes(result.content, "Test content");
  });

  it("extracts text from JSON", opts, async () => {
    const impl = new KreuzbergDocumentExtractor();
    const { extractBytes } = await impl.importKreuzberg();
    const json = JSON.stringify({ title: "Report", summary: "Quarterly results" });
    const result = await extractBytes(toBytes(json), "application/json");
    assertStringIncludes(result.content, "Report");
    assertStringIncludes(result.content, "Quarterly results");
  });

  it("extractInWorker extracts HTML via Deno Worker", opts, async () => {
    const impl = new KreuzbergDocumentExtractor();
    const html = "<html><body><h1>Worker Hello</h1></body></html>";
    const buffer = toBytes(html).buffer.slice(0) as ArrayBuffer;
    const content = await impl.extractInWorker(buffer, "text/html");
    assertStringIncludes(content, "Worker Hello");
  });

  it("extracts uploads through the built-in DocumentExtractor registration", opts, async () => {
    const logs: string[] = [];
    const logger = {
      debug: (...args: unknown[]) => logs.push(args.join(" ")),
      info: (...args: unknown[]) => logs.push(args.join(" ")),
      warn: (...args: unknown[]) => logs.push(args.join(" ")),
      error: (...args: unknown[]) => logs.push(args.join(" ")),
    };
    const loader = new ExtensionLoader(logger);
    loader.primeContracts({
      [LLMProviderRegistryName]: createLLMProviderRegistry(),
      [EvalReportExporterRegistryName]: createEvalReportExporterRegistry(),
    });

    try {
      await loader.setupAll(createBuiltinExtensions(), {});
      const html = "<html><body><h1>Docs Agent</h1><p>Kreuzberg upload path.</p></body></html>";
      const buffer = toBytes(html).buffer.slice(0) as ArrayBuffer;

      const content = await loadUpload(buffer, "text/html");

      assertStringIncludes(logs.join("\n"), "ext-document-kreuzberg");
      assertStringIncludes(content, "Docs Agent");
      assertStringIncludes(content, "Kreuzberg upload path");
    } finally {
      await loader.teardownAll();
    }
  });

  it("marks every PDF page in a whole-file WASM parse", opts, async () => {
    const impl = new KreuzbergDocumentExtractor();
    const { extractBytes } = await impl.importKreuzberg();
    const buffer = await buildThreePagePdfWithBlankMiddle();
    const plan = extractionPlanForMimeType("application/pdf");
    const result = await extractBytes(new Uint8Array(buffer), "application/pdf", plan.config);
    assertThreePageBlankMiddleMarkers(plan.finish(result.content));
  });

  it("escapes marker-shaped PDF text from the WASM worker", opts, async () => {
    // Fail the native process so extraction falls back to the isolated WASM worker.
    const impl = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      logger: { warn: () => {} },
    });
    const buffer = await buildPdfWithPageTexts(MARKER_SHAPED_PAGES);
    assertMarkerShapedTextEscaped(await impl.extractInWorker(buffer, "application/pdf"));
  });

  it("returns an empty string for a PDF without text from the WASM worker", opts, async () => {
    // Fail the native process so extraction falls back to the isolated WASM worker.
    const impl = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      logger: { warn: () => {} },
    });
    assertEquals(await impl.extractInWorker(await buildBlankPdf(3), "application/pdf"), "");
  });

  it("marks every PDF page from the WASM worker", opts, async () => {
    const impl = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      logger: { warn: () => {} },
    });
    const buffer = await buildThreePagePdfWithBlankMiddle();
    assertThreePageBlankMiddleMarkers(await impl.extractInWorker(buffer, "application/pdf"));
  });

  it("extracts a text-dense PDF in the WASM worker without growing the process", opts, async () => {
    // Compiled server binaries always take this path. Kreuzberg's WASM PDF parse
    // leaked about 100 KiB per character: these 4 pages grew the process by
    // about 1 GiB and took about 10 s. Page-by-page PDFium stays far below.
    const impl = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      logger: { warn: () => {} },
    });
    const buffer = await buildTextDensePdf(4, 50);
    const baseline = Deno.memoryUsage().rss;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, Deno.memoryUsage().rss);
    }, 10);
    let content: string;
    try {
      content = await impl.extractInWorker(buffer, "application/pdf");
    } finally {
      clearInterval(sampler);
    }
    peak = Math.max(peak, Deno.memoryUsage().rss);

    for (const page of [1, 2, 3, 4]) {
      assertStringIncludes(content, `<!-- page ${page} -->\n\nPage ${page} line 0 `);
    }
    assertStringIncludes(content, "Page 4 line 49 ");
    const growthMiB = (peak - baseline) / (1024 * 1024);
    assert(growthMiB < 256, `WASM worker grew the process by ${growthMiB.toFixed(0)} MiB`);
  });

  it("unwraps a wrapped PDF paragraph from the PDFium worker", opts, async () => {
    const buffer = await buildWrappedParagraphPdf();
    const raw = await extractPdfTextWithPdfium(new Uint8Array(buffer));
    const content = await new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      logger: { warn: () => {} },
    }).extractInWorker(buffer, "application/pdf");
    assertWrappedParagraphUnwrapped(content);
    assertEquals(withoutWhitespace(content), withoutWhitespace(raw));
  });

  for (const mode of ["whole-file", "progress"] as const) {
    it(`marks every PDF page in a native ${mode} parse`, opts, async () => {
      const buffer = await buildThreePagePdfWithBlankMiddle();
      const content = await extractNativeDocument(buffer, "application/pdf", {
        mode,
        emitProgress: () => {},
      });
      assertThreePageBlankMiddleMarkers(content);
    });

    it(`unwraps a wrapped PDF paragraph from a native ${mode} parse`, opts, async () => {
      const buffer = await buildWrappedParagraphPdf();
      const raw = await extractNativeDocument(buffer.slice(0), "application/pdf", {
        mode,
        emitProgress: () => {},
      });
      const content = await new KreuzbergDocumentExtractor({
        isDenoRuntime: true,
        extractWithNativeProcessDeno: (bytes, mimeType) =>
          extractNativeDocument(bytes, mimeType, { mode, emitProgress: () => {} }),
        extractInWorkerDeno: () => Promise.reject(new Error("worker fallback must not run")),
      }).extractInWorker(buffer, "application/pdf");
      assertWrappedParagraphUnwrapped(content);
      assertEquals(withoutWhitespace(content), withoutWhitespace(raw));
    });

    it(`escapes marker-shaped PDF text in a native ${mode} parse`, opts, async () => {
      const buffer = await buildPdfWithPageTexts(MARKER_SHAPED_PAGES);
      const content = await extractNativeDocument(buffer, "application/pdf", {
        mode,
        emitProgress: () => {},
      });
      assertMarkerShapedTextEscaped(content);
    });

    it(
      `returns an empty string for a PDF without text in a native ${mode} parse`,
      opts,
      async () => {
        const content = await extractNativeDocument(await buildBlankPdf(3), "application/pdf", {
          mode,
          emitProgress: () => {},
        });
        assertEquals(content, "");
      },
    );
  }
});
