import { inspectOkfDocument } from "veryfront/knowledge";
import type { PagedTextChunk } from "veryfront/embedding";
import { MAX_INDEX_BYTES, planKnowledgeDocumentChunks } from "./indexing.ts";
import { readKnowledgeIngestSourceKey } from "./command-helpers.ts";

/** One part document of a source split to fit the atomic index chunk and byte caps. */
export interface KnowledgeSourcePart {
  /** Position in the split, counted from 1. */
  part: number;
  partCount: number;
  title: string;
  /** The OKF resource the part document carries and is looked up by. */
  resource: string;
  /** The source key the part document carries and claims its path with. */
  sourceKey: string;
  /** The complete part document, frontmatter included. */
  content: string;
}

/**
 * Bounds the number of canonical documents one source can produce.
 */
export const MAX_SOURCE_PARTS = 100;

/**
 * Names the resource one part covers, as a fragment of the source's resource.
 *
 * A canonical document is owned by one `[kind, resource]` identity, so each part
 * needs a resource of its own: without one, a later ingest of the same source
 * finds every part as a candidate for each part's own document.
 */
export function buildPartResource(resource: string, part: number): string {
  // Part 1 keeps the source's own resource, so a source that grew past the cap
  // updates its existing document instead of leaving it behind.
  return part === 1 ? resource : `${resource}#part-${part}`;
}

/** Keys a part document by its own resource, in the one canonical key shape. */
export function buildPartSourceKey(
  sourceKey: string,
  partResource: string,
  part: number,
): string {
  if (part === 1) return sourceKey;
  let kind: unknown;
  try {
    const decoded: unknown = JSON.parse(sourceKey);
    kind = Array.isArray(decoded) && decoded.length === 2 ? decoded[0] : undefined;
  } catch {
    kind = undefined;
  }
  if (typeof kind !== "string" || !kind) {
    throw new Error("Splitting a knowledge source requires a canonical source key.");
  }
  return JSON.stringify([kind, partResource]);
}

/** Names a part document after its source, as `<slug>-part-2`. */
export function buildPartSlug(slug: string, part: number): string {
  return part === 1 ? slug : `${slug}-part-${part}`;
}

function buildPartTitle(title: string, part: number, partCount: number): string {
  return `${title} (part ${part} of ${partCount})`;
}

/**
 * Marks the start of a page in extracted document text. The page number has at
 * most six digits, the bound {@link chunkWithPages} recognizes.
 */
const PAGE_MARKER = /<!-- page \d{1,6} -->/g;

/** The marker of the page the text ends on, or `undefined` before the first. */
function activePageMarker(text: string): string | undefined {
  let active: string | undefined;
  for (const match of text.matchAll(PAGE_MARKER)) active = match[0];
  return active;
}

/**
 * The furthest prefix of a body that still indexes within the atomic index limits,
 * or `undefined` when no chunk boundary does.
 *
 * Counting chunk offsets cannot answer this. Chunks overlap, and the splitter
 * emits one degenerate chunk per separator level at the head of a body whose
 * first line is shorter than the overlap, because the overlap then carries that
 * whole line forward: a body opening with a page marker begins with chunks
 * spanning 15 and 16 characters, so the first `maxChunks` chunk ends can cover
 * 16 characters of a 20,000-character body. Each candidate here is instead a
 * chunk end, which is a boundary the splitter flushes a chunk at, and is
 * measured by planning the prefix it cuts. So a part's span is always counted
 * with the plan its own index request is built from, and a cut is never
 * accepted on the assumption that chunk ends partition the body.
 */
async function selectFittingPrefix(
  body: string,
  sourceType: unknown,
  chunks: PagedTextChunk[],
  fits: (chunks: PagedTextChunk[]) => boolean,
): Promise<number | undefined> {
  const ends = [...new Set(chunks.map((part) => part.endOffset))]
    .filter((end) => end > 0 && end < body.length)
    .sort((left, right) => left - right);
  let low = 0;
  let high = ends.length - 1;
  let fitting: number | undefined;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const end = ends[middle]!;
    const planned = await planKnowledgeDocumentChunks(body.slice(0, end), sourceType);
    if (fits(planned)) {
      fitting = end;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return fitting;
}

/**
 * Where a part ends, and the page marker its continuation must carry.
 *
 * Extraction marks each page with `<!-- page N -->`. Cutting at the last marker
 * the part's span reaches leaves that marker with the next part, so both parts
 * keep the page of every chunk they index true. A page whose marker precedes
 * the end of the part's first chunk cannot be cut at: that cut would hand the
 * whole span to the continuation and, for a marker at the head of the body,
 * would return the source unchanged. Such a part ends at the fitting prefix
 * instead, and the continuation repeats the marker to keep indexing that page.
 */
async function selectBodyCut(
  body: string,
  sourceType: unknown,
  chunks: PagedTextChunk[],
  fits: (chunks: PagedTextChunk[]) => boolean,
): Promise<{ cut: number; carriedMarker?: string } | undefined> {
  const cut = await selectFittingPrefix(body, sourceType, chunks, fits);
  if (cut === undefined) return undefined;
  if (typeof sourceType !== "string" || sourceType.trim().toLowerCase() !== "pdf") return { cut };
  const head = body.slice(0, cut);
  const marker = activePageMarker(head);
  if (marker === undefined) return { cut };
  // A prefix of a fitting prefix fits, so cutting the span short at the marker
  // keeps the part within the cap. The part keeps its first chunk, which is what
  // makes the cut shorten the remainder.
  const offset = head.lastIndexOf(marker);
  if (offset >= chunks[0]!.endOffset) return { cut: offset };
  return { cut, carriedMarker: marker };
}

/** Splits a body into spans that each index within the atomic index limits. */
async function splitBody(
  body: string,
  sourceType: unknown,
  fits: (chunks: PagedTextChunk[]) => boolean,
): Promise<string[]> {
  const spans: string[] = [];
  let remainder = body;
  while (spans.length < MAX_SOURCE_PARTS) {
    const chunks = await planKnowledgeDocumentChunks(remainder, sourceType);
    if (fits(chunks)) {
      spans.push(remainder);
      return spans;
    }
    const selected = await selectBodyCut(remainder, sourceType, chunks, fits);
    if (!selected) throw new Error("Knowledge source has no chunk boundary to split on.");
    const next = selected.carriedMarker === undefined
      ? remainder.slice(selected.cut)
      : `${selected.carriedMarker}\n\n${remainder.slice(selected.cut).replace(/^\s*\n/, "")}`;
    // Repeating a carried marker costs the continuation the characters the cut
    // won, so a cut that leaves the remainder no shorter has to fail loudly
    // rather than emit parts that never reach the end of the source.
    if (next.length >= remainder.length) {
      throw new Error("Knowledge source has no chunk boundary to split on.");
    }
    spans.push(remainder.slice(0, selected.cut));
    remainder = next;
  }
  throw new Error(
    `Knowledge source needs more than ${MAX_SOURCE_PARTS} part documents. Split the source by hand and retry.`,
  );
}

/**
 * Rewrites generated frontmatter for one part, keeping every other field.
 *
 * The frontmatter the knowledge parser generates is a flat line-oriented
 * mapping with the source key in its `generated` block, so the part's title,
 * key and position replace or extend exact lines.
 * {@link planKnowledgeSourceParts} verifies the result by reading it back.
 */
function buildPartFrontmatter(input: {
  frontmatter: string;
  title: string;
  resource: string;
  sourceKey: string;
  part: number;
  partCount: number;
}): string {
  const lines = input.frontmatter.split("\n");
  const closing = lines.lastIndexOf("---");
  if (closing < 1) throw new Error("Knowledge document frontmatter is not delimited.");
  const titleLine = `title: ${JSON.stringify(input.title)}`;
  const resourceLine = `resource: ${JSON.stringify(input.resource)}`;
  let titled = false;
  let resourced = false;
  const rewritten = lines.slice(0, closing).map((line) => {
    if (line.startsWith("title:")) {
      titled = true;
      return titleLine;
    }
    if (line.startsWith("resource:")) {
      resourced = true;
      return resourceLine;
    }
    if (line.startsWith("  source_key:")) {
      return `  source_key: ${JSON.stringify(input.sourceKey)}`;
    }
    return line;
  });
  return [
    ...rewritten,
    ...(titled ? [] : [titleLine]),
    ...(resourced ? [] : [resourceLine]),
    `part: ${input.part}`,
    `part_count: ${input.partCount}`,
    ...lines.slice(closing),
  ].join("\n");
}

/**
 * Plans the part documents a knowledge source needs to index within the atomic
 * chunk and byte caps, or `undefined` when the source indexes as one document.
 *
 * Each part is an ordinary canonical document that holds one span of the
 * source's body and carries the generated page markers of that span unchanged,
 * so answers keep citing the page the text came from. Part 1 keeps the source's
 * own slug, resource and key; later parts take a `-part-N` slug and an identity
 * of their own, so a second ingest of the same source updates the same part
 * documents instead of finding several candidates for each one.
 */
export async function planKnowledgeSourceParts(input: {
  path: string;
  source: string;
  resource: string;
  sourceKey: string;
  maxChunks: number;
}): Promise<KnowledgeSourcePart[] | undefined> {
  const inspected = inspectOkfDocument(input.path, input.source);
  const sourceType = inspected.metadata.source_type;
  const chunks = await planKnowledgeDocumentChunks(inspected.body, sourceType);
  // Reserve the largest supported embedding (4096 dimensions). A JSON number
  // plus its comma fits in 32 bytes, including full-precision finite doubles.
  // Planning with zero-vector stubs underestimates real provider payloads.
  const vectorBytes = 4096 * 32;
  const encoder = new TextEncoder();
  // Every indexed chunk repeats the OKF metadata. Doubling also reserves the
  // rewritten part identity/title/key; 4 KiB covers IDs, offsets and field names.
  const metadataBytes = 2 * encoder.encode(JSON.stringify({
        metadata: inspected.metadata,
        path: input.path,
        resource: input.resource,
        sourceKey: input.sourceKey,
      })).byteLength + 4096;
  const fits = (planned: PagedTextChunk[]): boolean => {
    if (planned.length > input.maxChunks) return false;
    let bytes = 4096; // Request envelope and model identity.
    for (const chunk of planned) {
      bytes += vectorBytes + metadataBytes +
        encoder.encode(JSON.stringify(chunk.content)).byteLength;
      if (bytes > MAX_INDEX_BYTES) return false;
    }
    return bytes <= MAX_INDEX_BYTES;
  };
  if (fits(chunks)) return undefined;

  const frontmatter = input.source.slice(0, input.source.length - inspected.body.length);
  const title = typeof inspected.metadata.title === "string"
    ? inspected.metadata.title
    : input.path;
  const spans = await splitBody(inspected.body, sourceType, fits);
  const partCount = spans.length;
  return spans.map((span, index) => {
    const part = index + 1;
    const partTitle = buildPartTitle(title, part, partCount);
    const resource = buildPartResource(input.resource, part);
    const sourceKey = buildPartSourceKey(input.sourceKey, resource, part);
    const content = `${
      buildPartFrontmatter({ frontmatter, title: partTitle, resource, sourceKey, part, partCount })
    }\n${span.replace(/^\n+/, "")}`;
    const metadata = inspectOkfDocument(input.path, content).metadata;
    if (
      metadata.title !== partTitle || metadata.resource !== resource ||
      metadata.part !== part || metadata.part_count !== partCount ||
      readKnowledgeIngestSourceKey(metadata) !== sourceKey
    ) {
      throw new Error("Splitting a knowledge source requires generated frontmatter.");
    }
    return { part, partCount, title: partTitle, resource, sourceKey, content };
  });
}
