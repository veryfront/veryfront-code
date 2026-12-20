import { inspectOkfDocument } from "veryfront/knowledge";
import type { PagedTextChunk } from "veryfront/embedding";
import { planKnowledgeDocumentChunks } from "./indexing.ts";
import { readKnowledgeIngestSourceKey } from "./command-helpers.ts";

/** One part document of a source split to fit the atomic index chunk cap. */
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
 * A split beyond this many parts indexes a source no reader asked for. At the
 * API chunk cap it covers a document of about 20,000 pages of prose.
 */
const MAX_SOURCE_PARTS = 100;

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
function buildPartSourceKey(sourceKey: string, partResource: string, part: number): string {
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
 * Where a part ends, and the page marker its continuation must carry.
 *
 * Extraction marks each page with `<!-- page N -->`, and a chunk records the
 * page it starts on. Cutting at the marker of that page leaves the marker with
 * the next part, so both parts keep the page of every chunk they index true.
 * A page that alone needs more chunks than the cap has its marker before the
 * part even starts: the cut falls back to the chunk boundary at the cap, and
 * the continuation repeats the marker so its chunks keep that page.
 */
function selectBodyCut(
  body: string,
  chunks: PagedTextChunk[],
  maxChunks: number,
): { cut: number; carriedMarker?: string } {
  const boundary = chunks[maxChunks]!.startOffset;
  const page = chunks[maxChunks]!.page;
  if (page !== undefined) {
    const marker = `<!-- page ${page} -->`;
    const offset = body.lastIndexOf(marker, boundary);
    // Cutting at a marker inside the first chunk would leave the part with the
    // text before it alone, so a page this long keeps its marker repeated.
    if (offset >= chunks[1]!.startOffset) return { cut: offset };
    if (offset >= 0) return { cut: boundary, carriedMarker: marker };
  }
  return { cut: boundary };
}

/** Splits a body into spans that each index within `maxChunks` chunks. */
async function splitBody(
  body: string,
  sourceType: unknown,
  maxChunks: number,
): Promise<string[]> {
  const spans: string[] = [];
  let remainder = body;
  while (spans.length < MAX_SOURCE_PARTS) {
    const chunks = await planKnowledgeDocumentChunks(remainder, sourceType);
    if (chunks.length <= maxChunks) {
      spans.push(remainder);
      return spans;
    }
    const { cut, carriedMarker } = selectBodyCut(remainder, chunks, maxChunks);
    if (cut <= 0 || cut >= remainder.length) {
      throw new Error("Knowledge source has no chunk boundary to split on.");
    }
    spans.push(remainder.slice(0, cut));
    const tail = remainder.slice(cut);
    remainder = carriedMarker === undefined
      ? tail
      : `${carriedMarker}\n\n${tail.replace(/^\s*\n/, "")}`;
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
 * chunk cap, or `undefined` when the source indexes as one document.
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
  if (chunks.length <= input.maxChunks) return undefined;

  const frontmatter = input.source.slice(0, input.source.length - inspected.body.length);
  const title = typeof inspected.metadata.title === "string"
    ? inspected.metadata.title
    : input.path;
  const spans = await splitBody(inspected.body, sourceType, input.maxChunks);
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
