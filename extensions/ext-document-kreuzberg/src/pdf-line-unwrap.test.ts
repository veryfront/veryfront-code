/**
 * Soft-wrap unwrap for extracted PDF text: joins wrapped paragraph lines and
 * changes no character other than whitespace.
 *
 * @module extensions/ext-document-kreuzberg/pdf-line-unwrap.test
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { KreuzbergDocumentExtractor } from "./index.ts";
import { unwrapPdfSoftLineBreaks } from "./pdf-line-unwrap.ts";

/**
 * The PDFium path's output for the test-utils `buildWrappedParagraphPdf`
 * fixture: a heading, a paragraph wrapped over three lines ending in footnote
 * marker "1", a 2x2 table, and the footnote.
 */
const PDFIUM_OUTPUT = [
  "<!-- page 1 -->",
  "",
  "Transport security",
  "Servers negotiate TLS 1.3 for every",
  "connection and reject older protocol",
  "versions before any data is sent.1",
  "Protocol Version",
  "TLS 1.3",
  "1 Earlier versions are disabled.",
].join("\n");

/** The native Kreuzberg path's output for the same fixture: CRLF line ends. */
const NATIVE_OUTPUT = "\n\n" + PDFIUM_OUTPUT.replace(/(?<=[^\n])\n(?=[^\n])/g, "\r\n");

const JOINED_PARAGRAPH =
  "Servers negotiate TLS 1.3 for every connection and reject older protocol versions before any data is sent.1";

function withoutWhitespace(text: string): string {
  return text.replace(/\s/g, "");
}

function assertFixtureUnwrapped(output: string, input: string): void {
  assertStringIncludes(output, JOINED_PARAGRAPH);
  assertStringIncludes(output, "<!-- page 1 -->");
  // Heading, table rows and footnote stay on their own lines, digits unmoved.
  for (const line of ["Transport security", "Protocol Version", "TLS 1.3"]) {
    assertEquals(output.split(/\r?\n/).includes(line), true, `line kept: ${line}`);
  }
  assertStringIncludes(output, "sent.1");
  assertStringIncludes(output, "\n1 Earlier versions are disabled.");
  assertEquals(withoutWhitespace(output), withoutWhitespace(input));
}

describe("unwrapPdfSoftLineBreaks", () => {
  it("joins the wrapped paragraph in PDFium output", () => {
    assertEquals(
      unwrapPdfSoftLineBreaks(PDFIUM_OUTPUT),
      [
        "<!-- page 1 -->",
        "",
        "Transport security",
        JOINED_PARAGRAPH,
        "Protocol Version",
        "TLS 1.3",
        "1 Earlier versions are disabled.",
      ].join("\n"),
    );
  });

  it("joins the wrapped paragraph in native output with CRLF line ends", () => {
    const output = unwrapPdfSoftLineBreaks(NATIVE_OUTPUT);
    assertFixtureUnwrapped(output, NATIVE_OUTPUT);
    assertEquals(output.startsWith("\n\n<!-- page 1 -->\n\n"), true);
  });

  it("keeps blank lines, page markers, headings, list items and hyphenated line ends", () => {
    const input = [
      "<!-- page 1 -->",
      "",
      "# Heading",
      "lowercase after heading",
      "",
      "- first item",
      "a) lettered item",
      "iv. roman item",
      "| a | b |",
      "| c | d |",
      "exam-",
      "ple",
      "",
      "<!-- page 2 -->",
      "",
      "next page",
    ].join("\n");
    assertEquals(unwrapPdfSoftLineBreaks(input), input);
  });

  it("keeps plain-text table rows that start with lowercase text", () => {
    const input = [
      "Servers negotiate TLS 1.3 for every connection and",
      "reject older protocol versions before any data is sent.",
      "Protocol Version",
      "http 1.1",
      "https 1.3",
    ].join("\n");
    assertEquals(
      unwrapPdfSoftLineBreaks(input),
      [
        "Servers negotiate TLS 1.3 for every connection and reject older protocol versions before any data is sent.",
        "Protocol Version",
        "http 1.1",
        "https 1.3",
      ].join("\n"),
    );
  });

  it("keeps long roman-numeral list markers on their own lines", () => {
    const input = [
      "xvii. Seventeenth requirement of the long numbered list",
      "xviii. Eighteenth requirement of the long numbered list",
      "xix. Nineteenth requirement of the long numbered list",
    ].join("\n");
    assertEquals(unwrapPdfSoftLineBreaks(input), input);
  });

  it("collapses only the spaces around a joined line break", () => {
    assertEquals(unwrapPdfSoftLineBreaks("one two  \n\t three"), "one two three");
  });

  it("returns text without line breaks unchanged", () => {
    assertEquals(unwrapPdfSoftLineBreaks(""), "");
    assertEquals(unwrapPdfSoftLineBreaks("TLS 1.3 only"), "TLS 1.3 only");
  });
});

describe("KreuzbergDocumentExtractor PDF unwrap", () => {
  const buffer = new ArrayBuffer(8);

  it("unwraps PDF text from the native extraction path", async () => {
    const extractor = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.resolve(NATIVE_OUTPUT),
      extractInWorkerDeno: () => Promise.reject(new Error("worker fallback must not run")),
    });
    const output = await extractor.extractInWorker(buffer, "application/pdf");
    assertFixtureUnwrapped(output, NATIVE_OUTPUT);
  });

  it("unwraps PDF text from the PDFium worker path", async () => {
    const extractor = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractWithNativeProcessDeno: () => Promise.reject(new Error("native unavailable")),
      extractInWorkerDeno: () => Promise.resolve(PDFIUM_OUTPUT),
      logger: { warn: () => {} },
    });
    const output = await extractor.extractInWorker(buffer, "application/pdf");
    assertFixtureUnwrapped(output, PDFIUM_OUTPUT);
  });

  it("leaves text from other document types unchanged", async () => {
    const extractor = new KreuzbergDocumentExtractor({
      isDenoRuntime: true,
      extractInWorkerDeno: () => Promise.resolve("first line\nsecond line"),
    });
    assertEquals(
      await extractor.extractInWorker(buffer, "text/html"),
      "first line\nsecond line",
    );
  });
});
