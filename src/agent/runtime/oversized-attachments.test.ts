import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert";
import { afterEach, describe, it } from "#veryfront/testing/bdd";
import {
  ProviderOverloadedError,
  ProviderRequestTooLargeError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import type { ProviderModelMessage } from "../../chat/types.ts";
import type { Message } from "../types.ts";
import { convertToTextGenerationRuntimeRequestMessages } from "./text-generation-runtime-message-converter.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import { prepareAgentRuntimeMessagesFromUiMessages } from "./message-preparation.ts";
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

  it("preserves the API token estimate when refreshing and preparing a signed upload", async () => {
    const file = { ...UPLOADED_PDF, estimatedTokens: 100_001 };
    const [message] = await prepareAgentRuntimeMessagesFromUiMessages({
      messages: [{ id: "request", role: "user", parts: [file] }],
      resolveFileUrl: () => Promise.resolve(UPLOADED_PDF.url),
    });
    const part = message?.parts.find((part) => part.type === "file");
    assertEquals(part && "estimatedTokens" in part && part.estimatedTokens, 100_001);
  });

  function runtimeFor(model: ReturnType<typeof scriptedModel>, active = false) {
    return new AgentRuntime("attachment-refusal", {
      model: model.modelId,
      system: "Read the upload",
      maxSteps: 1,
      skills: false,
      tools: {},
      resolveModelTransport: () => Promise.resolve({ model }),
    }, { streamLifecycleMode: active ? "active" : "legacy" });
  }

  for (const mode of ["generate", "stream", "active stream"] as const) {
    it(`recovers the refused ${mode} turn and the next turn with the upload reference`, async () => {
      const model = scriptedModel([
        () => {
          throw tooLarge();
        },
        { text: "Recovered" },
        { text: "Continued" },
      ], { only: mode === "generate" ? "generate" : "stream" });
      const runtime = runtimeFor(model, mode === "active stream");
      const history: Message[] = [{
        id: "request",
        role: "user",
        parts: [{ type: "text", text: "Read the file" }, UPLOADED_PDF],
      }];
      const run = async () =>
        mode === "generate"
          ? (await runtime.generate(history)).text
          : await new Response(await runtime.stream(history)).text();
      assertEquals((await run()).includes("Recovered"), true);
      history.push({ id: "next", role: "user", parts: [{ type: "text", text: "What next?" }] });
      assertEquals((await run()).includes("Continued"), true);
      assertEquals(model.callCount, 3);
      assertEquals(JSON.stringify(model.calls[0]?.prompt).includes('"type":"file"'), true);
      for (const call of model.calls.slice(1)) {
        const prompt = JSON.stringify(call.prompt);
        assertEquals(prompt.includes('"type":"file"'), false);
        assertEquals(prompt.includes("content was omitted"), true);
        assertEquals(prompt.includes(String.raw`upload_id=\"upload-report-1\"`), true);
      }
    });
  }

  it("surfaces the second refusal without looping or resending the native file", async () => {
    const refuse = () => {
      throw tooLarge();
    };
    const model = scriptedModel([refuse, refuse]);
    const runtime = runtimeFor(model);
    await assertRejects(() =>
      runtime.generate([{
        id: "request",
        role: "user",
        parts: [UPLOADED_PDF],
      }]), ProviderRequestTooLargeError);
    assertEquals(model.callCount, 2);
    assertEquals(JSON.stringify(model.calls[1]?.prompt).includes('"type":"file"'), false);
  });

  it("shares the stream retry limit between overload and an upload refusal", async () => {
    const model = scriptedModel([
      () => {
        throw new ProviderOverloadedError({
          provider: "openai",
          status: 503,
          message: "Temporarily overloaded",
          retryable: true,
        });
      },
      () => {
        throw tooLarge();
      },
    ], { only: "stream" });
    const stream = await runtimeFor(model).stream([{
      id: "request",
      role: "user",
      parts: [UPLOADED_PDF],
    }]);
    const body = await new Response(stream).text();
    assertEquals(body.includes("REQUEST_TOO_LARGE"), true);
    assertEquals(model.callCount, 2);
    assertEquals(isOversizedAttachment(UPLOADED_PDF), true);
  });

  it("does not reopen a stream after delivering text", async () => {
    const model = scriptedModel([{
      parts: [
        { type: "text-delta", text: "Already sent" },
        { type: "error", error: tooLarge() },
      ],
    }]);
    const stream = await runtimeFor(model).stream([{
      id: "request",
      role: "user",
      parts: [UPLOADED_PDF],
    }]);
    assertEquals((await new Response(stream).text()).includes("Already sent"), true);
    assertEquals(model.callCount, 1);
  });

  it("is sent natively until a request carrying it is refused as too large", () => {
    const before = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    assertEquals(partTypes(before).includes("file"), true);

    recordOversizedAttachmentsOnRefusal(tooLarge(), before);

    const after = convertProviderMessagesToAgentRuntimeMessages(userTurn(UPLOADED_PDF));
    assertEquals(partTypes(after).includes("file"), false);
    const text = runtimeText(after);
    assertEquals(text.includes("<uploaded_files>"), true);
    assertEquals(text.includes("content was omitted"), true);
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
    assertEquals(text.includes("content was omitted"), true);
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
    assertEquals(serialized.includes("content was omitted"), true);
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
