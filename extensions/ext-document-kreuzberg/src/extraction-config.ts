const MARKDOWN_EXTRACTION_CONFIG = {
  outputFormat: "markdown",
} as const;

/** Invisible marker that starts each PDF page. N is the page's position in the file. */
export function pdfPageMarker(page: number | string): string {
  return `<!-- page ${page} -->`;
}

const PDF_PAGE_MARKER_PATTERN = /<!-- page \d+ -->/g;

/**
 * Escapes text in a page that has the shape of a page marker, so only markers
 * added by extraction remain. The leading `<` becomes `&lt;`, which Markdown
 * renders as the same visible text.
 */
export function escapePageMarkerLookalikes(text: string): string {
  return text.replace(PDF_PAGE_MARKER_PATTERN, (marker) => `&lt;${marker.slice(1)}`);
}

/**
 * Returns "" when nothing but page markers and whitespace was extracted, as for
 * a scanned or image-only PDF with no text layer. Callers detect "no text" by
 * an empty result, so markers alone must not count as content. Content with
 * any text keeps all its markers, blank pages included.
 *
 * Only call this on content whose marker-shaped page text was escaped with
 * {@link escapePageMarkerLookalikes}, so every remaining marker is generated.
 */
export function emptyIfOnlyPageMarkers(content: string): string {
  return content.replace(PDF_PAGE_MARKER_PATTERN, "").trim() ? content : "";
}

/** PDF config without page markers, for parsing one page at a time. */
export const PDF_SINGLE_PAGE_EXTRACTION_CONFIG = {
  images: { extractImages: false },
  pdfOptions: {
    extractImages: false,
    extractMetadata: false,
    extractAnnotations: false,
    hierarchy: { enabled: false, includeBbox: false },
  },
} as const;

/** A parser config and the step that turns the parser's raw output into final content. */
export interface DocumentExtractionPlan {
  config: Record<string, unknown>;
  finish(content: string): string;
}

function normalizeMimeType(mimeType: string): string {
  return mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
}

/** True for `application/pdf`, ignoring case and parameters. */
export function isPdfMimeType(mimeType: string): boolean {
  return normalizeMimeType(mimeType) === "application/pdf";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Plans a whole-file parse.
 *
 * Kreuzberg inserts PDF page markers itself, after the page text is extracted,
 * so the text cannot be escaped before insertion. Each PDF parse therefore asks
 * for markers that carry a random token, `<!-- veryfront-page-<token> N -->`,
 * which page text cannot guess. `finish` escapes marker-shaped page text, then
 * rewrites the token markers to `<!-- page N -->`, so every `<!-- page N -->`
 * in the result was generated. Non-PDF output is returned unchanged.
 */
export function extractionPlanForMimeType(mimeType: string): DocumentExtractionPlan {
  if (normalizeMimeType(mimeType) !== "application/pdf") {
    return { config: MARKDOWN_EXTRACTION_CONFIG, finish: (content) => content };
  }
  const token = crypto.randomUUID().replaceAll("-", "");
  const tokenMarker = `<!-- veryfront-page-${token} `;
  const tokenMarkerPattern = new RegExp(`${escapeRegExp(tokenMarker)}(\\d+) -->`, "g");
  return {
    config: {
      ...PDF_SINGLE_PAGE_EXTRACTION_CONFIG,
      pages: { insertPageMarkers: true, markerFormat: `\n\n${tokenMarker}{page_num} -->\n\n` },
    },
    finish: (content) =>
      emptyIfOnlyPageMarkers(
        escapePageMarkerLookalikes(content).replace(
          tokenMarkerPattern,
          (_marker, page: string) => pdfPageMarker(page),
        ),
      ),
  };
}

/** The parser config alone. PDF output needs {@link extractionPlanForMimeType}'s `finish`. */
export function extractionConfigForMimeType(mimeType: string): Record<string, unknown> {
  return extractionPlanForMimeType(mimeType).config;
}
