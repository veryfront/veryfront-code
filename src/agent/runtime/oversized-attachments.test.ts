import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert";
import { afterEach, describe, it } from "#veryfront/testing/bdd";
import { ProviderRequestTooLargeError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import type { ProviderModelMessage } from "../../chat/types.ts";
import type { Message } from "../types.ts";
import { convertToTextGenerationRuntimeRequestMessages } from "./text-generation-runtime-message-converter.ts";
import {
  convertAgentRuntimeMessagesToProviderMessages,
  convertProviderMessagesToAgentRuntimeMessages,
} from "./message-adapter.ts";
import {
  isOversizedAttachment,
  recordOversizedAttachments,
  recordOversizedAttachmentsOnRefusal,
  resetOversizedAttachmentsForTesting,
} from "./oversized-attachments.ts";

const UPLOADED_PDF = {
  type: "file" as const,
  url: "https://files.example.test/uploads/report.pdf?signature=abc",
  mediaType: "application/pdf",
  filename: "report.pdf",
  uploadId: "upload-report-1",
  uploadPath: "uploads/report.pdf",
};

const INLINE_IMAGE = {
  type: "image" as const,
  url: "data:image/png;base64,iVBORw0KGgo=",
  mediaType: "image/png",
  filename: "inline.png",
};

function userTurn(
  ...files: Array<typeof UPLOADED_PDF | typeof INLINE_IMAGE>
): ProviderModelMessage[] {
  return [{
    role: "user",
    content: [{ type: "text", text: "Summarise the attachment" }, ...files],
  } as ProviderModelMessage];
}

function tooLarge(): ProviderRequestTooLargeError {
  return new ProviderRequestTooLargeError({
    provider: "openai",
    status: 429,
    message: "Provider request failed with status 429",
    retryable: false,
  });
}

function partTypes(messages: ReturnType<typeof convertProviderMessagesToAgentRuntimeMessages>) {
  return messages.flatMap((message) => message.parts.map((part) => part.type));
}

function runtimeText(messages: ReturnType<typeof convertProviderMessagesToAgentRuntimeMessages>) {
  return messages.flatMap((message) =>
    message.parts.flatMap((part) => part.type === "text" && "text" in part ? [part.text] : [])
  ).join("\n");
}

describe("an attachment the provider refused as too large", () => {
  afterEach(() => resetOversizedAttachmentsForTesting());

  it("is sent natively until a request carrying it is refused as too large", () => {
    const before = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    assertEquals(partTypes(before).includes("file"), true);

    recordOversizedAttachmentsOnRefusal(tooLarge(), before);

    const after = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    assertEquals(partTypes(after).includes("file"), false);
    const text = runtimeText(after);
    assertEquals(text.includes("<uploaded_files>"), true);
    assertEquals(text.includes('upload_id="upload-report-1"'), true);
    assertEquals(text.includes('path="uploads/report.pdf"'), true);
  });

  it("is matched by upload id even when its signed URL changes on a later turn", () => {
    recordOversizedAttachments(
      convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF)),
    );
    assertEquals(
      isOversizedAttachment({
        ...UPLOADED_PDF,
        url: "https://files.example.test/other?signature=new",
      }),
      true,
    );
  });

  it("is replayed to the provider as its reference, not as a native part", () => {
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    recordOversizedAttachments(runtimeMessages);

    // Runtime messages built before the refusal still carry the native part.
    const [replayed] = convertAgentRuntimeMessagesToProviderMessages(runtimeMessages);
    const content = replayed!.content;
    const parts = typeof content === "string" ? [] : content;
    assertEquals(parts.some((part) => part.type === "file"), false);
    const text = typeof content === "string"
      ? content
      : parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    assertEquals(text.includes('upload_id="upload-report-1"'), true);
  });

  it("adds the reference when runtime parts built elsewhere carry no annotation", () => {
    recordOversizedAttachments([{ role: "user", parts: [UPLOADED_PDF] }]);
    const [replayed] = convertAgentRuntimeMessagesToProviderMessages([{
      role: "user",
      parts: [{ type: "text", text: "Read this" }, UPLOADED_PDF],
    }]);
    assertEquals(typeof replayed!.content, "string");
    assertEquals(String(replayed!.content).includes('upload_id="upload-report-1"'), true);
  });

  it("never turns an inline data URL into a reference only", () => {
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(userTurn(INLINE_IMAGE));
    assertEquals(recordOversizedAttachments(runtimeMessages), 0);
    assertEquals(isOversizedAttachment(INLINE_IMAGE), false);

    const after = convertProviderMessagesToAgentRuntimeMessages(userTurn(INLINE_IMAGE));
    assertEquals(partTypes(after).includes("image"), true);
  });

  it("is sent as its reference when the runtime replays retained history", () => {
    const retained = [{
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Summarise the attachment" }, UPLOADED_PDF],
    }] as unknown as Message[];
    const before = convertToTextGenerationRuntimeRequestMessages(retained, {
      requireInternetReachableAttachments: false,
    });
    assertEquals(JSON.stringify(before).includes('"type":"file"'), true);

    recordOversizedAttachmentsOnRefusal(tooLarge(), retained);

    const after = convertToTextGenerationRuntimeRequestMessages(retained, {
      requireInternetReachableAttachments: false,
    });
    const serialized = JSON.stringify(after);
    assertEquals(serialized.includes('"type":"file"'), false);
    assertEquals(serialized.includes('upload_id=\\"upload-report-1\\"'), true);
  });

  it("is never recorded by URL alone, which another conversation may share", () => {
    const shared = {
      type: "file" as const,
      url: "https://files.example.test/public/handbook.pdf",
      mediaType: "application/pdf",
      filename: "handbook.pdf",
    };
    assertEquals(recordOversizedAttachments([{ role: "user", parts: [shared] }]), 0);
    assertEquals(isOversizedAttachment(shared), false);
  });

  it("never records an inline data URL that also carries an upload id", () => {
    const inlineUploaded = {
      ...INLINE_IMAGE,
      uploadId: "upload-inline-1",
      upload_id: "upload-inline-1",
    };
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(
      userTurn(inlineUploaded as typeof INLINE_IMAGE),
    );
    recordOversizedAttachmentsOnRefusal(tooLarge(), runtimeMessages);
    assertEquals(isOversizedAttachment(inlineUploaded), false);
    // Recorded once under its upload id, the inline copy still keeps its bytes.
    recordOversizedAttachments([{ role: "user", parts: [UPLOADED_PDF] }]);
    assertEquals(
      isOversizedAttachment({ ...UPLOADED_PDF, url: "data:application/pdf;base64,JVBERi0=" }),
      false,
    );
    const after = convertProviderMessagesToAgentRuntimeMessages(
      userTurn(inlineUploaded as typeof INLINE_IMAGE),
    );
    assertEquals(partTypes(after).includes("image"), true);
  });

  it("adds the refused file's reference beside an annotation that names only other files", () => {
    const csvAnnotation =
      '<uploaded_files>\n<file name="data.csv" upload_id="upload-data-csv" type="text/csv" />\n</uploaded_files>';
    const turn = [{
      role: "user",
      content: [
        { type: "text", text: `Compare these\n\n${csvAnnotation}` },
        UPLOADED_PDF,
      ],
    } as ProviderModelMessage];
    recordOversizedAttachments([{ role: "user", parts: [UPLOADED_PDF] }]);

    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(turn);
    assertEquals(partTypes(runtimeMessages).includes("file"), false);
    assertEquals(runtimeText(runtimeMessages).includes('upload_id="upload-report-1"'), true);

    const [replayed] = convertAgentRuntimeMessagesToProviderMessages([{
      role: "user",
      parts: [{ type: "text", text: `Compare these\n\n${csvAnnotation}` }, UPLOADED_PDF],
    }]);
    assertEquals(String(replayed!.content).includes('upload_id="upload-report-1"'), true);

    const requested = JSON.stringify(convertToTextGenerationRuntimeRequestMessages(
      [{
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: `Compare these\n\n${csvAnnotation}` }, UPLOADED_PDF],
      }] as unknown as Message[],
      { requireInternetReachableAttachments: false },
    ));
    assertEquals(requested.includes('"type":"file"'), false);
    assertEquals(requested.includes('upload_id=\\"upload-report-1\\"'), true);
  });

  it("does not repeat a reference the annotation already names", () => {
    const pdfAnnotation =
      '<uploaded_files>\n<file name="report.pdf" upload_id="upload-report-1" type="application/pdf" />\n</uploaded_files>';
    recordOversizedAttachments([{ role: "user", parts: [UPLOADED_PDF] }]);
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages([{
      role: "user",
      content: [{ type: "text", text: `Read it\n\n${pdfAnnotation}` }, UPLOADED_PDF],
    } as ProviderModelMessage]);
    assertEquals(runtimeText(runtimeMessages).split('upload_id="upload-report-1"').length - 1, 1);
  });

  it("records nothing for a rate limit or any other failure", () => {
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    recordOversizedAttachmentsOnRefusal(
      new Error("Rate limit reached, please try again"),
      runtimeMessages,
    );
    recordOversizedAttachmentsOnRefusal(new Error("Internal server error"), runtimeMessages);
    assertEquals(isOversizedAttachment(UPLOADED_PDF), false);
  });

  it("records only the user's attachments", () => {
    assertEquals(
      recordOversizedAttachments([{ role: "assistant", parts: [UPLOADED_PDF] }]),
      0,
    );
    assertEquals(isOversizedAttachment(UPLOADED_PDF), false);
  });
});
