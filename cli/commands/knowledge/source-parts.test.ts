import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { inspectOkfDocument } from "veryfront/knowledge";
import { buildPartResource, buildPartSlug, planKnowledgeSourceParts } from "./source-parts.ts";
import { planKnowledgeDocumentChunks } from "./indexing.ts";

const RESOURCE = "books/moby-dick.pdf";
const SOURCE_KEY = JSON.stringify(["local", RESOURCE]);
const PATH = "knowledge/moby-dick.md";

function buildFrontmatter(sourceType: string, sourceKey = SOURCE_KEY): string {
  return [
    "---",
    'type: "Document"',
    'title: "Moby-Dick"',
    'description: "Parsed from moby-dick.pdf"',
    `resource: ${JSON.stringify(RESOURCE)}`,
    `tags: ["${sourceType}"]`,
    'timestamp: "2026-12-20T00:00:00.000Z"',
    'source: "moby-dick.pdf"',
    `source_type: "${sourceType}"`,
    'added: "2026-12-20T00:00:00.000Z"',
    "generated:",
    '  by: "veryfront/0.0.0-test"',
    `  source_key: ${JSON.stringify(sourceKey)}`,
    "---",
    "",
  ].join("\n");
}

/** A page of prose long enough to need two chunks at the default chunk size. */
function buildPage(page: number): string {
  const paragraph = `Call me Ishmael on page ${page}. `.repeat(40);
  return [`<!-- page ${page} -->`, "", paragraph.trim(), "", paragraph.trim(), ""].join("\n");
}

function buildPagedSource(pages: number, sourceType = "pdf"): string {
  const body = ["# Moby-Dick", ""];
  for (let page = 1; page <= pages; page++) body.push(buildPage(page));
  return `${buildFrontmatter(sourceType)}\n${body.join("\n")}`;
}

function readPageMarkers(text: string): string[] {
  return text.match(/<!-- page \d+ -->/g) ?? [];
}

async function readPartChunkCount(content: string): Promise<number> {
  const inspected = inspectOkfDocument(PATH, content);
  return (await planKnowledgeDocumentChunks(inspected.body, inspected.metadata.source_type)).length;
}

describe("knowledge/source-parts", () => {
  it("splits below the chunk cap when full-precision vectors exceed the byte cap", async () => {
    const source = buildPagedSource(250);
    const count = await readPartChunkCount(source);
    assert(count <= 750, `chunk count ${count}`);
    // Real providers return full-precision numbers, unlike zero-vector stubs.
    const vector = Array(4096).fill(-0.12345678901234567);
    assert(
      new TextEncoder().encode(JSON.stringify(Array(count).fill({ vector }))).length >
        32 * 1024 * 1024,
    );
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 750,
    });
    assert(parts, "expected byte-aware parts below the chunk cap");
    for (const part of parts) {
      const inspected = inspectOkfDocument(PATH, part.content);
      const chunks = await planKnowledgeDocumentChunks(inspected.body, "pdf");
      const payload = {
        chunks: chunks.map((chunk, chunk_index) => ({
          chunk_index,
          content: chunk.content,
          vector,
          start_offset: part.content.length - inspected.body.length + chunk.startOffset,
          end_offset: part.content.length - inspected.body.length + chunk.endOffset,
          token_count: Math.max(1, Math.ceil(chunk.content.length / 4)),
          metadata: {
            source: PATH,
            document_id: "a".repeat(36),
            file_version_id: "b".repeat(36),
            title: inspected.metadata.title,
            okf_metadata: inspected.metadata,
            page: chunk.page,
          },
        })),
        expected_version_id: "b".repeat(36),
        model: { provider: "google", name: "gemini-embedding-001", dimension: 4096 },
      };
      assert(new TextEncoder().encode(JSON.stringify(payload)).length <= 32 * 1024 * 1024);
    }
    assertEquals(
      parts.flatMap((part) => readPageMarkers(inspectOkfDocument(PATH, part.content).body)),
      readPageMarkers(inspectOkfDocument(PATH, source).body),
    );
  });

  it("leaves a source that indexes within the cap unsplit", async () => {
    const source = buildPagedSource(4);
    assert(await readPartChunkCount(source) <= 20);
    assertEquals(
      await planKnowledgeSourceParts({
        path: PATH,
        source,
        resource: RESOURCE,
        sourceKey: SOURCE_KEY,
        maxChunks: 20,
      }),
      undefined,
    );
  });

  it("splits an oversized source into parts that each index within the cap", async () => {
    const source = buildPagedSource(12);
    const total = await readPartChunkCount(source);
    assert(total > 6, `expected more than 6 chunks, got ${total}`);

    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts, "expected a split");
    assert(parts.length >= 2, `expected at least two parts, got ${parts.length}`);
    for (const part of parts) {
      const count = await readPartChunkCount(part.content);
      assert(count <= 6, `part ${part.part} needs ${count} chunks`);
      assert(count > 0, `part ${part.part} is empty`);
      assertEquals(part.partCount, parts.length);
      assertEquals(part.title, `Moby-Dick (part ${part.part} of ${parts.length})`);
      assertEquals(inspectOkfDocument(PATH, part.content).metadata.part, part.part);
    }
    assertEquals(parts.map((part) => part.part), parts.map((_, index) => index + 1));
  });

  it("keeps every page marker of the source, in order", async () => {
    const source = buildPagedSource(12);
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts);
    assertEquals(
      parts.flatMap((part) => readPageMarkers(part.content)),
      readPageMarkers(source),
    );
  });

  it("starts every part after the first on a page boundary", async () => {
    const source = buildPagedSource(12);
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts);
    for (const part of parts.slice(1)) {
      const body = inspectOkfDocument(PATH, part.content).body;
      assert(
        /^\s*<!-- page \d+ -->/.test(body),
        `part ${part.part} does not start on a page: ${body.slice(0, 40)}`,
      );
    }
  });

  it("covers the whole source body across its parts", async () => {
    const source = buildPagedSource(12);
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts);
    const joined = parts
      .map((part) => inspectOkfDocument(PATH, part.content).body.trim())
      .join("\n\n");
    const expected = inspectOkfDocument(PATH, source).body.trim();
    assertEquals(joined.replace(/\s+/g, " "), expected.replace(/\s+/g, " "));
  });

  it("gives part 1 the source key and later parts their own", async () => {
    const source = buildPagedSource(12);
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts);
    assertEquals(parts[0]?.resource, RESOURCE);
    assertEquals(parts[0]?.sourceKey, SOURCE_KEY);
    for (const part of parts.slice(1)) {
      const resource = `${RESOURCE}#part-${part.part}`;
      assertEquals(part.resource, resource);
      assertEquals(part.sourceKey, JSON.stringify(["local", resource]));
      // The API owns a canonical document by one [kind, resource] pair and
      // requires the key's resource to be the document's own.
      assertEquals(
        inspectOkfDocument(PATH, part.content).metadata.resource,
        resource,
      );
    }
    assertEquals(new Set(parts.map((part) => part.sourceKey)).size, parts.length);
    assertEquals(new Set(parts.map((part) => part.resource)).size, parts.length);
  });

  it("carries the active page into a part that continues one long page", async () => {
    // One page that alone needs more chunks than the cap: its marker sits before
    // the continuation starts, so the continuation must repeat it.
    const paragraph = "Call me Ishmael on page 1. ".repeat(40).trim();
    const page = ["<!-- page 1 -->", "", ...Array.from({ length: 8 }, () => `${paragraph}\n`)];
    const source = `${buildFrontmatter("pdf")}\n${["# Moby-Dick", "", ...page].join("\n")}`;
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 2,
    });
    assert(parts);
    assert(parts.length >= 2, `expected at least two parts, got ${parts.length}`);
    for (const part of parts) {
      const body = inspectOkfDocument(PATH, part.content).body;
      const chunks = await planKnowledgeDocumentChunks(body, "pdf");
      assert(chunks.length <= 2, `part ${part.part} needs ${chunks.length} chunks`);
      // Part 1 opens with the source's heading, which precedes the first marker.
      const paged = part.part === 1 ? chunks.slice(1) : chunks;
      assert(paged.length > 0, `part ${part.part} indexes no page`);
      for (const chunk of paged) {
        assertEquals(chunk.page, 1, `part ${part.part} lost its page attribution`);
      }
    }
  });

  it("splits one page that starts at the body's first offset", async () => {
    // The page marker opens the body, so no cut can precede it: every part must
    // repeat it instead of cutting there and leaving nothing before it.
    const body = `<!-- page 1 -->\n\n${"word ".repeat(4000).trim()}`;
    const source = `${buildFrontmatter("pdf")}\n${body}`;
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 2,
    });
    assert(parts);
    assert(parts.length >= 2, `expected at least two parts, got ${parts.length}`);
    for (const part of parts) {
      const chunks = await planKnowledgeDocumentChunks(
        inspectOkfDocument(PATH, part.content).body,
        "pdf",
      );
      assert(chunks.length > 0 && chunks.length <= 2, `part ${part.part} holds ${chunks.length}`);
      for (const chunk of chunks) assertEquals(chunk.page, 1);
    }
  });

  it("splits a source without page markers at chunk boundaries", async () => {
    const source = buildPagedSource(12, "txt");
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts);
    assert(parts.length >= 2);
    for (const part of parts) {
      assert(await readPartChunkCount(part.content) <= 6);
    }
  });

  it("preserves literal page markers in non-PDF source content", async () => {
    const body = `<!-- page 1 -->\n\n${"plain text ".repeat(4000).trim()}`;
    const parts = await planKnowledgeSourceParts({
      path: PATH,
      source: `${buildFrontmatter("txt")}\n${body}`,
      resource: RESOURCE,
      sourceKey: SOURCE_KEY,
      maxChunks: 6,
    });
    assert(parts && parts.length > 1);
    const bodies = parts.map((part) => inspectOkfDocument(PATH, part.content).body);
    assertEquals(readPageMarkers(bodies.join("")), ["<!-- page 1 -->"]);
    assertEquals(bodies.join("").replace(/\s+/g, " ").trim(), body.replace(/\s+/g, " ").trim());
  });

  it("rejects a document whose frontmatter is not generated", async () => {
    const source = `# Moby-Dick\n\n${buildPage(1)}`;
    await assertRejects(
      () =>
        planKnowledgeSourceParts({
          path: PATH,
          source,
          resource: RESOURCE,
          sourceKey: SOURCE_KEY,
          maxChunks: 1,
        }),
      Error,
      "frontmatter is not delimited",
    );
  });

  it("names later parts after the source", () => {
    assertEquals(buildPartSlug("moby-dick", 1), "moby-dick");
    assertEquals(buildPartSlug("moby-dick", 3), "moby-dick-part-3");
    assertEquals(buildPartResource(RESOURCE, 1), RESOURCE);
    assertEquals(buildPartResource(RESOURCE, 3), `${RESOURCE}#part-3`);
  });

  it("rejects a source key that is not a canonical [kind, resource] pair", async () => {
    const source = buildPagedSource(12);
    await assertRejects(
      () =>
        planKnowledgeSourceParts({
          path: PATH,
          source,
          resource: RESOURCE,
          sourceKey: "not-a-key",
          maxChunks: 6,
        }),
      Error,
      "canonical source key",
    );
  });
});
