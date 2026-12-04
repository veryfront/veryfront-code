const MARKDOWN_EXTRACTION_CONFIG = {
  outputFormat: "markdown",
} as const;

/** Invisible marker that starts each PDF page. N is the page's position in the file. */
export function pdfPageMarker(page: number | string): string {
  return `<!-- page ${page} -->`;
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

const PDF_TEXT_EXTRACTION_CONFIG = {
  ...PDF_SINGLE_PAGE_EXTRACTION_CONFIG,
  pages: {
    insertPageMarkers: true,
    markerFormat: `\n\n${pdfPageMarker("{page_num}")}\n\n`,
  },
} as const;

function normalizeMimeType(mimeType: string): string {
  return mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
}

export function extractionConfigForMimeType(mimeType: string): Record<string, unknown> {
  return normalizeMimeType(mimeType) === "application/pdf"
    ? PDF_TEXT_EXTRACTION_CONFIG
    : MARKDOWN_EXTRACTION_CONFIG;
}
