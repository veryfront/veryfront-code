import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildDataFileAnnotation,
  getChatRequestContextSchema,
  getChatUiMessageSchema,
  getMessageMetadataSchema,
  imageFileTypes,
  normalizeInlineAttachmentMediaType,
  textFileExtensions,
} from "veryfront/chat/types";

const chatRequestContextSchema = getChatRequestContextSchema();
const chatUiMessageSchema = getChatUiMessageSchema();
const messageMetadataSchema = getMessageMetadataSchema();

describe("chat/types", () => {
  it("builds escaped attachment annotations without consulting an array map override", () => {
    const refs = [{
      name: 'report"<&>.pdf',
      mediaType: "application/pdf",
      url: "https://example.test/a?x=1&y=2",
    }];
    let observations = 0;
    Object.defineProperty(refs, "map", {
      get() {
        observations++;
        return Array.prototype.map;
      },
    });
    assertEquals(
      buildDataFileAnnotation(refs),
      '\n\n<uploaded_files>\n<file name="report&quot;&lt;&amp;&gt;.pdf" url="https://example.test/a?x=1&amp;y=2" type="application/pdf" />\n</uploaded_files>',
    );
    assertEquals(observations, 0);
  });
  it("exports hosted chat schema factories through veryfront/chat/types", () => {
    assertEquals(
      chatRequestContextSchema.parse({
        conversationId: "conversation-1",
        projectId: "project-1",
        branchId: null,
      }),
      {
        conversationId: "conversation-1",
        projectId: "project-1",
        branchId: null,
      },
    );

    assertEquals(
      chatUiMessageSchema.parse({
        id: "message-1",
        role: "assistant",
        parts: [{ type: "text", text: "Hello" }],
        metadata: {
          agentName: "Veryfront",
          usage: { inputTokens: 1, outputTokens: 2 },
          costCredits: 0.25,
          costSource: "gateway",
        },
      }),
      {
        id: "message-1",
        role: "assistant",
        parts: [{ type: "text", text: "Hello" }],
        metadata: {
          agentName: "Veryfront",
          usage: { inputTokens: 1, outputTokens: 2 },
          costCredits: 0.25,
          costSource: "gateway",
        },
      },
    );
  });

  it("keeps a cited document's page and passage on a stored message", () => {
    const citation = {
      type: "source-document" as const,
      sourceId: "cite-1",
      mediaType: "application/pdf",
      title: "moby-dick-100.pdf",
      page: 52,
      passage: "finished the pulpit without a stairs, substituting a perpendicular side ladder",
    };
    assertEquals(
      chatUiMessageSchema.parse({ id: "message-1", role: "assistant", parts: [citation] }).parts,
      [citation],
    );
  });

  it("keeps message metadata and attachment helpers available outside agent runtime", () => {
    assertEquals(
      messageMetadataSchema.parse({
        childRunAudit: {
          status: "completed",
          toolCalls: [{ toolName: "read_file", toolCallId: "tool-1" }],
        },
        costCredits: 0.25,
      }),
      {
        childRunAudit: {
          status: "completed",
          toolCalls: [{ toolName: "read_file", toolCallId: "tool-1" }],
        },
        costCredits: 0.25,
      },
    );
    assertEquals(
      messageMetadataSchema.safeParse({
        usage: { inputTokens: -1 },
      }).success,
      false,
    );
    assertEquals(
      messageMetadataSchema.safeParse({
        childRunAudit: { status: "completed", steps: 1.5 },
      }).success,
      false,
    );

    assertEquals(normalizeInlineAttachmentMediaType("notes.md", undefined), "text/plain");
    assertEquals(
      normalizeInlineAttachmentMediaType("archive.zip", undefined),
      "application/octet-stream",
    );
    assertEquals(imageFileTypes.includes("image/png"), true);
    assertEquals(textFileExtensions.includes(".csv"), true);

    const annotation = buildDataFileAnnotation([
      {
        name: 'report"<>&.pdf',
        mediaType: "application/pdf",
        uploadId: "upload-1",
        path: "/uploads/report.pdf",
        size: 10,
      },
    ]);

    assertEquals(
      annotation,
      '\n\n<uploaded_files>\n<file name="report&quot;&lt;&gt;&amp;.pdf" upload_id="upload-1" path="/uploads/report.pdf" size="10" type="application/pdf" />\n</uploaded_files>',
    );
  });
});
