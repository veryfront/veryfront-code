import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  deriveKnowledgeSourceDocumentChunk,
  knowledgeDocumentSourceId,
} from "./knowledge-source-document.ts";

const KNOWLEDGE_PATH =
  "knowledge/knowledge-ingest-20260723131451088-6d16440c-veryfront-equity-story-13july26.md";

describe("chat/knowledge-source-document", () => {
  it("cites a get_file knowledge read by title and an opaque id, never by its path", () => {
    const source = deriveKnowledgeSourceDocumentChunk({
      toolName: "get_file",
      output: { path: KNOWLEDGE_PATH, content: "# Equity story" },
    });
    assertEquals(source, {
      type: "source-document",
      sourceId: knowledgeDocumentSourceId(KNOWLEDGE_PATH),
      mediaType: "text/markdown",
      title: "Equity story",
    });
    assertEquals(JSON.stringify(source).includes("knowledge/"), false);
    assertEquals(knowledgeDocumentSourceId(KNOWLEDGE_PATH).startsWith("kd_"), true);
  });

  it("cites the hosted veryfront__get_file read with the frontmatter title", () => {
    const path = "knowledge/source-01JF8Q2M7Z4K9X3V5N6B8C0D1E.md";
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "veryfront__get_file",
        output: {
          path,
          content:
            '---\ntitle: "Moby-Dick"\nsource_upload_id: 01JF8Q2M7Z4K9X3V5N6B8C0D1E\n---\n# Chapter 1',
        },
      }),
      {
        type: "source-document",
        sourceId: knowledgeDocumentSourceId(path),
        mediaType: "text/markdown",
        title: "Moby-Dick",
      },
    );
  });

  it("does not cite a document without a title", () => {
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "get_file",
        output: { path: KNOWLEDGE_PATH, content: "plain text" },
      }),
      null,
    );
  });

  it("supports wrapped MCP structured output", () => {
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "get_file",
        output: { structuredContent: { path: KNOWLEDGE_PATH, content: "# Equity story" } },
      })?.sourceId,
      knowledgeDocumentSourceId(KNOWLEDGE_PATH),
    );
  });

  it("does not cite search results, source files, or malformed outputs", () => {
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "search_knowledge",
        output: { path: KNOWLEDGE_PATH },
      }),
      null,
    );
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "get_file",
        output: { path: "agents/support.ts" },
      }),
      null,
    );
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({ toolName: "get_file", output: {} }),
      null,
    );
    assertEquals(
      deriveKnowledgeSourceDocumentChunk({
        toolName: "get_file",
        output: { path: KNOWLEDGE_PATH },
      }),
      null,
    );
    for (
      const path of [
        "knowledge/../secret.md",
        "knowledge/./secret.md",
        "knowledge/%2e%2e/secret.md",
        "knowledge/%2Fsecret.md",
        "knowledge//secret.md",
        "knowledge\\secret.md",
        "knowledge/",
        " knowledge/secret.md",
      ]
    ) {
      assertEquals(
        deriveKnowledgeSourceDocumentChunk({
          toolName: "get_file",
          output: { path, content: "secret" },
        }),
        null,
      );
    }
  });
});

it("keeps upload metadata out of a citation from a bounded read too", () => {
  const title = "1797525008760-ef935a_moby-dick-100";
  const source = deriveKnowledgeSourceDocumentChunk({
    toolName: "veryfront__get_file",
    output: {
      path: KNOWLEDGE_PATH,
      content: "---\ntitle: " + title + "\nsource: " + title + ".pdf\n---\n# Chapter 1",
    },
  });
  assertEquals(source?.title, "moby-dick-100.pdf");
});
