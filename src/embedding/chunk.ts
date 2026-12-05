import type { ChunkOptions } from "./types.ts";

/** Default maximum characters per chunk (~512 tokens). */
const DEFAULT_CHUNK_MAX_CHARS = 2_000;

/** Default character overlap between consecutive chunks. */
const DEFAULT_CHUNK_OVERLAP = 200;

/**
 * Splits text into overlapping chunks for embedding.
 *
 * Uses a recursive character splitting strategy: tries each separator in
 * order (paragraphs → lines → words → characters) to produce semantically
 * coherent chunks within the size limit.
 *
 * Default chunk size is 2000 characters (~512 tokens), aligned with
 * common embedding model context limits (e.g. OpenAI's 8191-token max).
 *
 * @example
 * ```ts
 * const chunks = await chunk("long document...", { maxChars: 2000, overlap: 200 });
 * ```
 */
export async function chunk(text: string, options?: ChunkOptions): Promise<string[]> {
  return (await chunkWithPageMarkers(text, options)).map((part) => part.content);
}

/**
 * Marks the start of a page in extracted document text, for example `<!-- page 3 -->`.
 * Page numbers longer than {@link MAX_PAGE_NUMBER_DIGITS} digits are plain text, which
 * bounds the prefix a chunk can carry.
 */
const MAX_PAGE_NUMBER_DIGITS = 6;
const PAGE_MARKER_PATTERN = new RegExp(`<!-- page (\\d{1,${MAX_PAGE_NUMBER_DIGITS}}) -->`, "g");
const PAGE_MARKER_PREFIX_SEPARATOR = "\n\n";

interface PageMarker {
  marker: string;
  page: number;
  offset: number;
}

/** A text chunk with UTF-16 offsets into the original source string. */
export interface PositionedTextChunk {
  content: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Splits text into overlapping chunks and preserves each chunk's UTF-16 source offsets.
 *
 * Use this when downstream indexing must point back to exact positions in the original document.
 */
export async function chunkWithOffsets(
  text: string,
  options?: ChunkOptions,
): Promise<PositionedTextChunk[]> {
  return splitRecursive(
    text,
    options?.separators ?? ["\n\n", "\n", " ", ""],
    options?.maxChars ?? DEFAULT_CHUNK_MAX_CHARS,
    options?.overlap ?? DEFAULT_CHUNK_OVERLAP,
    0,
  );
}

/** A source chunk with the page it starts on, from `<!-- page N -->` markers. */
export interface PagedTextChunk extends PositionedTextChunk {
  /** The page of the chunk's first non-whitespace character. Undefined before the first marker. */
  page?: number;
  /**
   * The chunk content, prefixed with `<!-- page N -->\n\n` when the chunk starts mid-page.
   * Equal to `content` when the chunk starts with its marker or has no page.
   */
  pageText: string;
}

/**
 * Splits text like {@link chunkWithOffsets} and records the page each chunk starts on.
 *
 * Extracted documents mark each page with `<!-- page N -->`. A page longer than
 * `maxChars` is split into several chunks, and only the first of them contains
 * the marker. For every chunk, `content` stays the exact source span between
 * `startOffset` and `endOffset`, `page` names the page the chunk starts on, and
 * `pageText` adds the active marker in front of a chunk that starts mid-page.
 *
 * The prefix counts against `maxChars`: when the text has markers it is split
 * with the limit reduced by the longest prefix, so `pageText` stays within
 * `maxChars`. Page numbers have at most 6 digits, so the reduction is at most 22
 * characters. Only a `maxChars` too small to hold a prefix plus one character
 * lets `pageText` overrun the limit.
 *
 * Text without page markers is chunked exactly as {@link chunkWithOffsets} does.
 */
export async function chunkWithPages(
  text: string,
  options?: ChunkOptions,
): Promise<PagedTextChunk[]> {
  const markers = findPageMarkers(text);
  if (markers.length === 0) {
    return (await chunkWithOffsets(text, options)).map((part) => ({
      ...part,
      pageText: part.content,
    }));
  }

  const maxChars = options?.maxChars ?? DEFAULT_CHUNK_MAX_CHARS;
  const overlap = options?.overlap ?? DEFAULT_CHUNK_OVERLAP;
  let longestMarker = 0;
  for (const marker of markers) longestMarker = Math.max(longestMarker, marker.marker.length);
  const budget = Math.max(1, maxChars - longestMarker - PAGE_MARKER_PREFIX_SEPARATOR.length);
  // An overlap as long as the chunk would carry whole chunks forward and grow them.
  const budgetOverlap = Math.max(0, Math.min(overlap, budget - 1));
  const parts = splitRecursive(
    text,
    options?.separators ?? ["\n\n", "\n", " ", ""],
    budget,
    budgetOverlap,
    0,
  );

  return parts.map((part) => {
    const firstText = part.startOffset + part.content.length - part.content.trimStart().length;
    const active = activePageMarker(markers, firstText);
    if (!active) return { ...part, pageText: part.content };
    const pageText = active.offset === firstText
      ? part.content
      : active.marker + PAGE_MARKER_PREFIX_SEPARATOR + part.content;
    return { ...part, page: active.page, pageText };
  });
}

/**
 * Splits text like {@link chunkWithPages} and returns `pageText` as each chunk's content.
 *
 * Offsets point at the chunk's span in the source text and never cover the
 * prefix, so a prefixed chunk's content is longer than its source span.
 */
export async function chunkWithPageMarkers(
  text: string,
  options?: ChunkOptions,
): Promise<PositionedTextChunk[]> {
  return (await chunkWithPages(text, options)).map(({ pageText, startOffset, endOffset }) => ({
    content: pageText,
    startOffset,
    endOffset,
  }));
}

function findPageMarkers(text: string): PageMarker[] {
  const markers: PageMarker[] = [];
  for (const match of text.matchAll(PAGE_MARKER_PATTERN)) {
    markers.push({ marker: match[0], page: Number(match[1]), offset: match.index });
  }
  return markers;
}

/** Returns the last marker that starts at or before `offset`, or undefined before the first page. */
function activePageMarker(markers: PageMarker[], offset: number): PageMarker | undefined {
  let low = 0;
  let high = markers.length - 1;
  let found: PageMarker | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = markers[mid]!;
    if (candidate.offset <= offset) {
      found = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

function splitRecursive(
  text: string,
  separators: string[],
  maxChars: number,
  overlap: number,
  sourceOffset: number,
): PositionedTextChunk[] {
  if (text.length <= maxChars) {
    return [{ content: text, startOffset: sourceOffset, endOffset: sourceOffset + text.length }];
  }
  const sep = separators.find((s) => text.includes(s)) ?? "";
  const parts = sep ? text.split(sep) : [...text];
  const chunks: PositionedTextChunk[] = [];
  let current = "";
  let currentStart = sourceOffset;
  let partOffset = sourceOffset;
  for (const part of parts) {
    const candidate = current ? current + sep + part : part;
    if (candidate.length > maxChars && current) {
      chunks.push({
        content: current,
        startOffset: currentStart,
        endOffset: currentStart + current.length,
      });
      const tail = overlap > 0 ? current.slice(-overlap) : "";
      currentStart = tail ? currentStart + current.length - tail.length : partOffset;
      current = tail ? tail + sep + part : part;
    } else {
      if (!current) currentStart = partOffset;
      current = candidate;
    }
    partOffset += part.length + sep.length;
  }
  if (current) {
    chunks.push({
      content: current,
      startOffset: currentStart,
      endOffset: currentStart + current.length,
    });
  }
  const remaining = separators.slice(separators.indexOf(sep) + 1);
  if (remaining.length === 0) return chunks;
  return chunks.flatMap((part) =>
    part.content.length > maxChars
      ? splitRecursive(part.content, remaining, maxChars, overlap, part.startOffset)
      : [part]
  );
}
