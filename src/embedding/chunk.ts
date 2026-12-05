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

/** Marks the start of a page in extracted document text, for example `<!-- page 3 -->`. */
const PAGE_MARKER_PATTERN = /<!-- page \d+ -->/g;
const LEADING_PAGE_MARKER_PATTERN = /^\s*<!-- page \d+ -->/;
const PAGE_MARKER_PREFIX_SEPARATOR = "\n\n";

interface PageMarker {
  marker: string;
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

/**
 * Splits text like {@link chunkWithOffsets}, keeping page citations on every chunk.
 *
 * Extracted documents mark each page with `<!-- page N -->`. A page longer than
 * `maxChars` is split into several chunks, and only the first of them would
 * contain the marker. Every chunk that starts mid-page therefore gets the active
 * marker prepended as `<!-- page N -->\n\n`, unless it already starts with one.
 *
 * The prefix counts against `maxChars`: the text is split with the limit reduced
 * by the longest prefix, so prefixed chunks stay within `maxChars`. When
 * `maxChars` is too small to hold a prefix plus one character, each chunk keeps
 * at least one character and the prefix may overrun the limit.
 *
 * Offsets always point at the chunk's span in the source text; they never cover
 * the prefix, so a prefixed chunk's content is longer than its source span.
 * Text without page markers is chunked exactly as {@link chunkWithOffsets} does.
 */
export async function chunkWithPageMarkers(
  text: string,
  options?: ChunkOptions,
): Promise<PositionedTextChunk[]> {
  const markers = findPageMarkers(text);
  if (markers.length === 0) return chunkWithOffsets(text, options);

  const maxChars = options?.maxChars ?? DEFAULT_CHUNK_MAX_CHARS;
  const overlap = options?.overlap ?? DEFAULT_CHUNK_OVERLAP;
  const prefixReserve = Math.max(...markers.map((m) => m.marker.length)) +
    PAGE_MARKER_PREFIX_SEPARATOR.length;
  const budget = Math.max(1, maxChars - prefixReserve);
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
    if (LEADING_PAGE_MARKER_PATTERN.test(part.content)) return part;
    const active = activePageMarker(markers, part.startOffset);
    if (!active) return part;
    return { ...part, content: active.marker + PAGE_MARKER_PREFIX_SEPARATOR + part.content };
  });
}

function findPageMarkers(text: string): PageMarker[] {
  return [...text.matchAll(PAGE_MARKER_PATTERN)].map((match) => ({
    marker: match[0],
    offset: match.index,
  }));
}

/** Returns the last marker that starts before `offset`, or undefined before the first page. */
function activePageMarker(markers: PageMarker[], offset: number): PageMarker | undefined {
  let low = 0;
  let high = markers.length - 1;
  let found: PageMarker | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = markers[mid]!;
    if (candidate.offset < offset) {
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
