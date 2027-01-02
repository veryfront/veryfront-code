import { summarizeErrorCausesForLog } from "#veryfront/observability/telemetry-error.ts";
import { createRuntimeProviderStreamFailure } from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { assert, assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseProviderError } from "#veryfront/chat/provider-errors.ts";
import {
  ProviderError,
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderStreamProtocolError,
} from "veryfront/internal/provider/shared";
import {
  extractOpenAIResponsesUsage,
  MAX_OPENAI_RESPONSES_STREAM_CONTENT_PARTS,
  MAX_OPENAI_RESPONSES_STREAM_OUTPUT_ITEMS,
  MAX_OPENAI_STREAM_MESSAGE_SNAPSHOT_BYTES,
  normalizeOpenAIResponsesFinishReason,
  streamOpenAIResponsesParts,
} from "./openai-responses-stream.ts";
import {
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES,
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS,
} from "./openai-tool-input.ts";
import {
  MAX_OPENAI_STREAM_IDENTIFIER_BYTES,
  MAX_OPENAI_STREAM_TOOL_NAME_BYTES,
} from "./openai-stream-metadata.ts";

function streamFromText(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function streamFromTexts(texts: Iterable<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = texts[Symbol.iterator]();
  return new ReadableStream({
    pull(controller) {
      const next = iterator.next();
      if (next.done) {
        controller.close();
      } else {
        controller.enqueue(encoder.encode(next.value));
      }
    },
  });
}

async function collectParts(
  stream: ReadableStream<Uint8Array>,
  context?: {
    providerKind?: "openai" | "mistral" | "moonshotai";
    providerLabel?: string;
    webSearchToolName?: string;
    preserveRawOutputItems?: boolean;
    recoverTruncatedToolInputs?: boolean;
  },
): Promise<unknown[]> {
  const parts: unknown[] = [];
  for await (const part of streamOpenAIResponsesParts(stream, context)) {
    parts.push(part);
  }
  return parts;
}

function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\r\n\r\n`;
}

describe("ext-llm-openai/openai-responses-stream", () => {
  it("accepts message content on output_item.added without losing or duplicating text", async () => {
    const cases = (["output_text", "refusal"] as const).flatMap((kind) =>
      ["none", "full", "done-only"].flatMap((lifecycle) =>
        ["", "Hello"].map((initial) => ({ kind, lifecycle, initial }))
      )
    );
    for (const { kind, lifecycle, initial } of cases) {
      const part = (value: string) =>
        kind === "output_text"
          ? { type: kind, text: value, annotations: [] }
          : { type: kind, refusal: value };
      const item = { id: "msg_snapshot", type: "message", role: "assistant" };
      const parts = await collectParts(streamFromText([
        data({
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, status: "in_progress", content: [part(initial)] },
        }),
        ...(lifecycle === "full"
          ? [
            data({
              type: "response.content_part.added",
              item_id: item.id,
              content_index: 0,
              part: part(""),
            }),
          ]
          : []),
        data({
          type: `response.${kind}.delta`,
          item_id: item.id,
          content_index: 0,
          delta: " world",
        }),
        ...(lifecycle !== "none"
          ? [
            data({
              type: `response.${kind}.done`,
              item_id: item.id,
              content_index: 0,
              ...(kind === "output_text"
                ? { text: initial + " world" }
                : { refusal: initial + " world" }),
            }),
            data({
              type: "response.content_part.done",
              item_id: item.id,
              content_index: 0,
              part: part(initial + " world"),
            }),
          ]
          : []),
        data({
          type: "response.output_item.done",
          output_index: 0,
          item: { ...item, status: "completed", content: [part(initial + " world")] },
        }),
        data({ type: "response.completed", response: { status: "completed" } }),
      ].join("")));
      assertEquals(
        parts.filter((p) => (p as { type: string }).type === "text-delta")
          .map((p) => (p as { delta: string }).delta).join(""),
        initial + " world",
      );
      assertEquals((parts.at(-1) as { type: string }).type, "finish");
    }
  });

  it("reconciles an initial message snapshot with its final snapshot", async () => {
    const item = { id: "msg_initial", type: "message", role: "assistant" };
    const content = [{ type: "output_text", text: "Done", annotations: [] }];
    const parts = await collectParts(streamFromText([
      data({ type: "response.output_item.added", item: { ...item, content } }),
      data({ type: "response.output_item.done", item: { ...item, content } }),
      data({ type: "response.completed", response: { status: "completed" } }),
    ].join("")));
    assertEquals(parts.filter((p) => (p as { type: string }).type === "text-delta"), [
      { type: "text-delta", delta: "Done" },
    ]);
  });

  it("accepts an output item introduced in a settled state", async () => {
    // veryfront-issue-inbox#7751: a Responses stream introduced a message that
    // already carried a settled status, the parser refused the stream as
    // `added message was not in its initial state`, and the run failed with
    // PROVIDER_STREAM_PROTOCOL_ERROR instead of answering. The terminal event
    // still rejects an item that never completes, so the status at the item
    // boundary is a snapshot, not the lifecycle.
    for (const status of ["completed", "incomplete"] as const) {
      const message = { id: "msg_settled", type: "message", role: "assistant" };
      const content = [{ type: "output_text", text: "Done", annotations: [] }];
      const parts = await collectParts(streamFromText([
        data({
          type: "response.output_item.added",
          output_index: 0,
          item: { ...message, status, content },
        }),
        data({
          type: "response.output_item.done",
          output_index: 0,
          item: { ...message, status, content },
        }),
        data({ type: "response.completed", response: { status: "completed" } }),
      ].join("")));
      assertEquals(parts.filter((p) => (p as { type: string }).type === "text-delta"), [
        { type: "text-delta", delta: "Done" },
      ]);
      assertEquals((parts.at(-1) as { type: string }).type, "finish");
    }
    const reasoning = { id: "rs_settled", type: "reasoning", summary: [], content: [] };
    const call = { id: "fc_settled", type: "function_call", call_id: "call_1", name: "lookup" };
    const settled = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        output_index: 0,
        item: { ...reasoning, status: "completed" },
      }),
      data({
        type: "response.output_item.done",
        output_index: 0,
        item: { ...reasoning, status: "completed" },
      }),
      data({
        type: "response.output_item.added",
        output_index: 1,
        item: { ...call, status: "completed", arguments: "" },
      }),
      data({
        type: "response.output_item.done",
        output_index: 1,
        item: { ...call, status: "completed", arguments: "{}" },
      }),
      data({ type: "response.completed", response: { status: "completed" } }),
    ].join("")));
    assertEquals(
      settled.filter((p) => (p as { type: string }).type === "tool-call"),
      [{ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: "{}" }],
    );
  });

  it("rejects an unsupported status on an added output item", async () => {
    const message = { id: "msg_status", type: "message", role: "assistant" };
    for (const status of ["queued", "failed", "", 1]) {
      const error = await assertRejects(
        () =>
          collectParts(streamFromText(data({
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, status },
          }))),
        ProviderStreamProtocolError,
        "added output item status was malformed",
      );
      const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
      assertEquals(
        causes?.find((cause) => cause.streamIssue)?.streamIssue,
        "added output item status was malformed",
      );
    }
    // A settled web-search call reports `failed`, exactly as its completion
    // does, so the stream below is refused for ending early and not for its
    // status.
    const search = { id: "ws_failed", type: "web_search_call" };
    await assertRejects(
      () =>
        collectParts(
          streamFromText(data({
            type: "response.output_item.added",
            output_index: 0,
            item: { ...search, status: "failed" },
          })),
          { webSearchToolName: "web_search" },
        ),
      ProviderStreamProtocolError,
      "stream ended before a terminal response event",
    );
  });

  it("keeps rejecting added items whose payload is already populated", async () => {
    const populated = [
      {
        item: {
          id: "fc_populated",
          type: "function_call",
          call_id: "call_2",
          name: "lookup",
          arguments: "{}",
        },
        issue: "added function call was not in its initial state",
      },
      {
        item: {
          id: "rs_populated",
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Thought" }],
        },
        issue: "added reasoning item was not in its initial state",
      },
      {
        item: { id: "ws_populated", type: "web_search_call", action: { type: "search" } },
        issue: "added web-search call was not in its initial state",
      },
    ];
    for (const { item, issue } of populated) {
      await assertRejects(
        () =>
          collectParts(
            streamFromText(data({
              type: "response.output_item.added",
              output_index: 0,
              item: { ...item, status: "completed" },
            })),
            { webSearchToolName: "web_search" },
          ),
        ProviderStreamProtocolError,
        issue,
      );
    }
  });

  it("keeps validation and bounds for content supplied on added messages", async () => {
    const item = { id: "msg_invalid", type: "message", role: "assistant" };
    for (
      const content of [
        [null],
        [{ type: "output_text", text: 1 }],
        [{ type: "unknown", text: "Done" }],
        [{
          type: "output_text",
          text: "Done",
          annotations: [{
            type: "url_citation",
            start_index: 0,
            end_index: 9,
            url: "https://example.test",
            title: "Source",
          }],
        }],
        [{
          type: "output_text",
          text: "é".repeat(MAX_OPENAI_STREAM_MESSAGE_SNAPSHOT_BYTES / 2 + 1),
        }],
        Array.from(
          { length: MAX_OPENAI_RESPONSES_STREAM_CONTENT_PARTS + 1 },
          () => ({ type: "output_text", text: "" }),
        ),
      ]
    ) {
      await assertRejects(() =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          item: { ...item, content },
        }))), ProviderStreamProtocolError);
    }
    for (const content of [[], [{ type: "output_text", text: "Changed" }]]) {
      await assertRejects(() =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { ...item, content: [{ type: "output_text", text: "Done" }] },
          }),
          data({ type: "response.output_item.done", item: { ...item, content } }),
        ].join(""))), ProviderStreamProtocolError);
    }
  });

  it("rejects repeated or late content-part additions after an item snapshot", async () => {
    const item = { id: "msg_late", type: "message", role: "assistant" };
    const part = { type: "output_text", text: "", annotations: [] };
    const added = { type: "response.content_part.added", item_id: item.id, content_index: 0, part };
    for (
      const prior of [
        added,
        { type: "response.output_text.done", item_id: item.id, content_index: 0, text: "" },
        { type: "response.content_part.done", item_id: item.id, content_index: 0, part },
      ]
    ) {
      await assertRejects(
        () =>
          collectParts(streamFromText([
            data({ type: "response.output_item.added", item: { ...item, content: [part] } }),
            data(prior),
            data(added),
          ].join(""))),
        ProviderStreamProtocolError,
        "message content part was added twice",
      );
    }
  });

  it("retains fixed diagnostics for malformed initial message content", async () => {
    const error = await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          item: { id: "msg_invalid", type: "message", role: "assistant", content: [null] },
        }))),
      ProviderStreamProtocolError,
    );
    const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
    assertEquals(
      causes?.find((cause) => cause.streamIssue)?.streamIssue,
      "added message content part was not an object",
    );
  });

  it("rejects populated content-part additions even when they repeat an item snapshot", async () => {
    const part = { type: "output_text", text: "Hello", annotations: [] };
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_repeat", type: "message", role: "assistant", content: [part] },
          }),
          data({
            type: "response.content_part.added",
            item_id: "msg_repeat",
            content_index: 0,
            part,
          }),
        ].join(""))),
      ProviderStreamProtocolError,
      "added message content part was not empty",
    );
  });

  it("retains only allowlisted streamed rejection diagnostics through nested telemetry", async () => {
    for (const known of [true, false]) {
      const fields = {
        type: known ? "invalid_request_error" : "private-provider-type",
        code: known ? "invalid_tool_schema" : "private-provider-code",
        param: known ? "tools[0].function.parameters" : "private-provider-param",
        message: "private provider payload <TOKEN>",
        extra: "private extra payload",
      };
      for (const event of [{ type: "error", error: fields }, { ...fields, type: "error" }]) {
        const error = await assertRejects(
          () => collectParts(streamFromText(data(event))),
          ProviderRequestError,
        );
        const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
        assert(causes !== undefined);
        const providerCause = causes.find((cause) => cause.name === "ProviderRequestError");
        assert(providerCause !== undefined);
        assertEquals(
          providerCause.providerErrorType,
          known && Object.hasOwn(event, "error") ? fields.type : undefined,
        );
        assertEquals(providerCause.providerErrorCode, known ? fields.code : undefined);
        assertEquals(providerCause.providerErrorParam, known ? fields.param : undefined);
        const serialized = JSON.stringify({ causes, error });
        for (
          const forbidden of ["private-provider", "private provider", "<TOKEN>", "private extra"]
        ) {
          assertEquals(serialized.includes(forbidden), false);
        }
        assert(error instanceof ProviderRequestError);
        assertEquals(Object.hasOwn(error, "cause"), false);
        assertEquals(parseProviderError(error).code, "EXTERNAL_SERVICE_ERROR");
      }
    }
  });

  it("ignores keepalive events a quiet reasoning span interleaves", async () => {
    // Azure OpenAI sends these mid-stream while a reasoning model is quiet for long spans.
    const keepalive = (sequence: number) =>
      `event: keepalive\r\n${data({ type: "keepalive", sequence_number: sequence })}`;
    const parts = await collectParts(
      streamFromText([
        data({ type: "response.created", response: { status: "in_progress" } }),
        keepalive(3),
        keepalive(4),
        data({
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        }),
        "data: [DONE]\r\n\r\n",
      ].join("")),
    );
    const finish = parts.at(-1) as { type?: string; finishReason?: unknown } | undefined;
    assertEquals(finish?.type, "finish");
    assertEquals(finish?.finishReason, { unified: "stop", raw: "completed" });
  });

  it("ignores a keepalive that trails the terminal event", async () => {
    // veryfront-issue-inbox#4681: the terminal check ran before the keepalive
    // skip, so the same no-output event failed the run once the response had
    // completed. It is still refused after the done marker.
    const keepalive = `event: keepalive\r\n${data({ type: "keepalive", sequence_number: 9 })}`;
    const completed = data({
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    const created = data({ type: "response.created", response: { status: "in_progress" } });
    for (const tail of [keepalive, `${keepalive}data: [DONE]\r\n\r\n`, keepalive + keepalive]) {
      const parts = await collectParts(streamFromTexts([created, completed, tail]));
      const finish = parts.at(-1) as { type?: string; finishReason?: unknown } | undefined;
      assertEquals(finish?.type, "finish");
      assertEquals(finish?.finishReason, { unified: "stop", raw: "completed" });
    }
    const error = await assertRejects(
      () => collectParts(streamFromText(`${created}${completed}data: [DONE]\r\n\r\n${keepalive}`)),
      ProviderStreamProtocolError,
    );
    assert(error instanceof ProviderStreamProtocolError);
    assert(error.message.includes("(stream contained data after its done marker)"));
  });

  it("names what followed the terminal event: a second terminal, or other data", async () => {
    // A replayed terminal and a trailing provider event have different owners,
    // so they must not share one classification (veryfront-issue-inbox#4681).
    const created = data({ type: "response.created", response: { status: "in_progress" } });
    const terminal = (status: "completed" | "failed" | "incomplete") =>
      data({ type: `response.${status}`, response: { status } });
    for (
      const [tail, issue] of [
        [terminal("completed"), "stream contained multiple terminal events"],
        [terminal("incomplete"), "stream contained multiple terminal events"],
        [terminal("failed"), "stream contained multiple terminal events"],
        [created, "stream contained data after its terminal event"],
        [
          data({ type: "response.output_text.delta", delta: "late" }),
          "stream contained data after its terminal event",
        ],
        [data({ type: "response.unheard_of" }), "stream contained data after its terminal event"],
        [
          data({ type: "error", message: "late" }),
          "stream contained data after its terminal event",
        ],
        [data({ sequence_number: 4 }), "stream contained data after its terminal event"],
        [data(["keepalive"]), "stream contained data after its terminal event"],
      ] as const
    ) {
      const error = await assertRejects(
        () =>
          collectParts(streamFromTexts([created, terminal("completed"), tail]), {
            providerLabel: "veryfront-cloud",
          }),
        ProviderStreamProtocolError,
      );
      assert(error instanceof ProviderStreamProtocolError);
      assertEquals(
        error.message,
        `veryfront-cloud request failed: invalid successful stream (${issue})`,
      );
    }
  });

  it("preserves typed Azure errors following a failed terminal response", async () => {
    for (
      const [code, ErrorClass, retryable] of [
        ["rate_limit_exceeded", ProviderRateLimitError, true],
        ["server_error", ProviderOverloadedError, true],
        ["insufficient_quota", ProviderQuotaError, false],
        ["invalid_request_error", ProviderRequestError, false],
      ] as const
    ) {
      const providerError = {
        type: "provider_error",
        code,
        message: "private provider diagnostic <TOKEN>",
        param: null,
        headers: { "private-provider-header": "private header value" },
      };
      const events = [
        data({
          type: "response.created",
          sequence_number: 0,
          response: { status: "in_progress" },
        }),
        data({
          type: "response.failed",
          sequence_number: 1,
          response: { status: "failed", error: providerError },
        }),
        data({ type: "error", sequence_number: 2, error: providerError }),
      ];
      for (const chunks of [events, [events.join("")]]) {
        const stream = streamFromTexts(chunks);
        const parts: unknown[] = [];
        const error = await assertRejects(async () => {
          for await (const part of streamOpenAIResponsesParts(stream)) parts.push(part);
        }, ErrorClass);
        assert(error instanceof ProviderError);
        assert(!(error instanceof ProviderStreamProtocolError));
        assertEquals(error.retryable, retryable);
        assertEquals(error.status, 200);
        assertEquals(parts, []);
        assertEquals(stream.locked, false);
        assert(!error.message.includes("private"));
        const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
        assertExists(causes);
        assert(!JSON.stringify(causes).includes("private"));
      }
    }
  });

  it("preserves a provider error carried only by response.failed", async () => {
    for (
      const [code, ErrorClass, publicCode] of [
        ["insufficient_quota", ProviderQuotaError, "AI_PROVIDER_BILLING_ERROR"],
        ["invalid_request_error", ProviderRequestError, "EXTERNAL_SERVICE_ERROR"],
      ] as const
    ) {
      const stream = streamFromText(data({
        type: "response.failed",
        response: {
          status: "failed",
          error: { code, message: "private provider diagnostic <TOKEN>", param: null },
        },
      }));
      const error = await assertRejects(() => collectParts(stream), ErrorClass);
      assert(error instanceof ProviderError);
      assertEquals(error.retryable, false);
      assertEquals(parseProviderError(error).code, publicCode);
      assert(!error.message.includes("private"));
      assertEquals(stream.locked, false);
    }
  });

  it("keeps terminal ordering guards around failed-response error handling", async () => {
    const declaredError = data({
      type: "error",
      error: { code: "rate_limit_exceeded", message: "private provider diagnostic" },
    });
    for (
      const [status, tail, issue] of [
        ["completed", declaredError, "stream contained data after its terminal event"],
        ["incomplete", declaredError, "stream contained data after its terminal event"],
        [
          "failed",
          data({ type: "response.output_text.delta", delta: "late" }),
          "stream contained data after its terminal event",
        ],
        [
          "failed",
          `data: [DONE]\r\n\r\n${declaredError}`,
          "stream contained data after its done marker",
        ],
        [
          "failed",
          data({ type: "error", error: { code: 77, message: "private diagnostic" } }),
          "provider error event was malformed",
        ],
        [
          "failed",
          data({ type: "response.failed", response: { status: "failed" } }),
          "stream contained multiple terminal events",
        ],
      ] as const
    ) {
      const error = await assertRejects(
        () =>
          collectParts(streamFromTexts([
            data({ type: `response.${status}`, response: { status } }),
            tail,
          ])),
        ProviderStreamProtocolError,
      );
      assert(error instanceof ProviderStreamProtocolError);
      assert(error.message.includes(`(${issue})`));
    }
  });

  it("still rejects an unknown event type", async () => {
    await assertRejects(
      () => collectParts(streamFromText(data({ type: "response.unheard_of" }))),
      ProviderStreamProtocolError,
    );
  });

  it("classifies declared error events without exposing provider text or inventing HTTP status", async () => {
    for (
      const [code, ErrorClass, retryable, publicCode] of [
        ["server_error", ProviderOverloadedError, true, "OVERLOADED_ERROR"],
        ["rate_limit_exceeded", ProviderRateLimitError, true, "RATE_LIMITED"],
        ["insufficient_quota", ProviderQuotaError, false, "AI_PROVIDER_BILLING_ERROR"],
        ["invalid_request_error", ProviderRequestError, false, "EXTERNAL_SERVICE_ERROR"],
        ["private-unknown-code", ProviderRequestError, false, "EXTERNAL_SERVICE_ERROR"],
        [null, ProviderRequestError, false, "EXTERNAL_SERVICE_ERROR"],
      ] as const
    ) {
      for (
        const fields of [
          { code, message: "private provider text <TOKEN>", param: null },
          {
            error: {
              type: "provider_error",
              code,
              message: "private provider text <TOKEN>",
              param: null,
            },
          },
        ]
      ) {
        const error = await assertRejects(() =>
          collectParts(streamFromText(data({
            type: "error",
            ...fields,
            sequence_number: 0,
          }))), ErrorClass);
        assert(error instanceof ProviderError);
        assert(!(error instanceof ProviderStreamProtocolError));
        assertEquals(error.retryable, retryable);
        assertEquals(error.status, 200);
        assertEquals(error.message, "Provider declared a response stream failure");
        assertEquals(parseProviderError(error).code, publicCode);
        const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
        assertEquals(JSON.stringify(causes).includes("<TOKEN>"), false);
        assertEquals(JSON.stringify(causes).includes("private-unknown-code"), false);
      }
    }
  });

  it("rejects malformed provider error envelopes as protocol failures", async () => {
    for (
      const event of [
        { type: "error", code: {}, message: "private text" },
        { type: "error", code: "server_error", message: {} },
        { type: "error", message: "missing code" },
        { type: "error", error: null, code: "server_error", message: "invalid nested envelope" },
        { type: "error", error: [] },
        { type: "error", error: {} },
        { type: "error", error: { code: {}, message: "private text" } },
        { type: "error", error: { code: "server_error", message: {} } },
        { type: "error", error: { message: "missing code" } },
      ]
    ) {
      const error = await assertRejects(
        () => collectParts(streamFromText(data(event))),
        ProviderStreamProtocolError,
      );
      assert(error instanceof ProviderStreamProtocolError);
      assertEquals(error.retryable, false);
    }
  });

  it("logs fixed contextual parser issues and withholds provider-controlled classifications", async () => {
    const cases = [
      {
        events: [{ type: "response.output_text.delta", item_id: "missing", delta: "private text" }],
        issue: "message delta referenced an unknown message item",
      },
      {
        events: [{ type: "response.output_text.delta", item_id: "missing", delta: "private text" }],
        providerLabel: "veryfront-cloud",
        issue: "message delta referenced an unknown message item",
      },
      {
        events: [{ type: "response.output_text.delta", item_id: "missing", delta: "private text" }],
        providerLabel: "private-provider-label",
        privateIssue: "message delta referenced an unknown message item",
        issue: undefined,
      },
      {
        events: [{ type: "response.output_text.delta", delta: { private: "provider text" } }],
        issue: "output-text delta was malformed",
      },
      {
        events: [{ type: "response.output_item.added", item: null }],
        issue: "added output item was not an object",
      },
      {
        events: [
          { type: "response.output_item.added", item: { type: "reasoning", id: "r1" } },
          { type: "response.output_item.done", item: { type: "reasoning", id: "r1", summary: {} } },
        ],
        issue: "completed reasoning summary was not an array",
      },
      {
        events: [
          {
            type: "response.output_item.added",
            item: { type: "message", id: "m1", role: "assistant", content: [] },
          },
          {
            type: "response.output_text.annotation.added",
            item_id: "m1",
            content_index: 0,
            annotation_index: 0,
            annotation: { type: "url_citation", url: "private-url" },
          },
        ],
        issue: undefined,
        privateIssue: "output-text annotation 0: URL citation annotation was malformed",
      },
      {
        events: [{ type: "private-provider-event" }],
        issue: undefined,
        privateIssue: "event type private-provider-event was unsupported",
      },
    ];
    for (const { events, issue, privateIssue, providerLabel } of cases) {
      const error = await assertRejects(
        () => collectParts(streamFromText(events.map(data).join("")), { providerLabel }),
        ProviderRequestError,
      );
      assert(error instanceof ProviderStreamProtocolError);
      assertEquals(error.retryable, false);
      assertEquals(parseProviderError(error).code, "PROVIDER_STREAM_PROTOCOL_ERROR");
      assertEquals(
        error.message,
        `${providerLabel ?? "openai"} request failed: invalid successful stream (${
          issue ?? privateIssue
        })`,
      );
      const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
      assertExists(causes);
      assertEquals(causes[0]?.streamIssue, issue);
      assertEquals(causes[0]?.messageRedacted, true);
      assertEquals(JSON.stringify(causes).includes("private"), false);
    }
  });

  it("reads gateway amounts sent as decimal strings from Responses usage", () => {
    assertEquals(
      extractOpenAIResponsesUsage({
        response: {
          usage: {
            input_tokens: 8,
            output_tokens: 2,
            total_tokens: 10,
            veryfront: {
              provider_cost_usd: "0.0010000000",
              veryfront_billed_usd: "0.1000000000",
              cost_credits: "1.0000000000",
              cost_source: "gateway",
            },
          },
        },
      }),
      {
        inputTokens: 8,
        outputTokens: 2,
        totalTokens: 10,
        costCredits: 1,
        costSource: "gateway",
      },
    );
  });

  // Retention is bounded by bytes, not by how finely the provider chunks the
  // stream: a per-delta count is a wall-clock limit for long generations.
  it("accepts reasoning, tool arguments, and text streamed as 20,000 small deltas each", async () => {
    const LONG_STREAM_DELTAS = 20_000;
    const argumentFragments = Array.from(
      { length: LONG_STREAM_DELTAS },
      (_, index) => index === 0 ? '{"content":"' : index === LONG_STREAM_DELTAS - 1 ? '"}' : "x",
    );
    const argumentsText = argumentFragments.join("");
    const repeated = (delta: string) => Array.from({ length: LONG_STREAM_DELTAS }, () => delta);
    const parts = await collectParts(
      streamFromText([
        data({ type: "response.output_item.added", item: { id: "rs_1", type: "reasoning" } }),
        ...repeated("t").map((delta) =>
          data({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta })
        ),
        data({
          type: "response.output_item.done",
          item: {
            id: "rs_1",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "t".repeat(LONG_STREAM_DELTAS) }],
          },
        }),
        data({
          type: "response.output_item.added",
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "save" },
        }),
        ...argumentFragments.map((delta) =>
          data({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta })
        ),
        data({
          type: "response.function_call_arguments.done",
          item_id: "fc_1",
          arguments: argumentsText,
        }),
        data({
          type: "response.output_item.done",
          item: {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "save",
            arguments: argumentsText,
          },
        }),
        data({
          type: "response.output_item.added",
          item: { id: "msg_1", type: "message", role: "assistant", content: [] },
        }),
        ...repeated("x").map((delta) =>
          data({ type: "response.output_text.delta", item_id: "msg_1", delta })
        ),
        data({
          type: "response.output_item.done",
          item: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "x".repeat(LONG_STREAM_DELTAS) }],
          },
        }),
        data({ type: "response.completed", response: { status: "completed" } }),
        "data: [DONE]\r\n\r\n",
      ].join("")),
      { preserveRawOutputItems: true },
    );

    const ofType = (type: string) =>
      parts.filter((part) => (part as { type?: string }).type === type);
    assertEquals(ofType("reasoning-delta").length, LONG_STREAM_DELTAS);
    assertEquals(ofType("tool-input-delta").length, LONG_STREAM_DELTAS);
    assertEquals(ofType("text-delta").length, LONG_STREAM_DELTAS);
    assertEquals((ofType("tool-call")[0] as { input?: string }).input, argumentsText);
    assertEquals(ofType("finish").length, 1);
  });

  it("preserves reasoning, text, tool-call assembly, usage, and finish events", async () => {
    const parts = await collectParts(
      streamFromText([
        data({ type: "response.output_item.added", item: { id: "rs_1", type: "reasoning" } }),
        data({
          type: "response.reasoning_summary_text.delta",
          item_id: "rs_1",
          delta: "Thinking",
        }),
        data({
          type: "response.output_item.done",
          item: {
            id: "rs_1",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Thinking" }],
          },
        }),
        data({
          type: "response.output_item.added",
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" },
        }),
        data({
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          delta: '{"id":',
        }),
        data({
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          delta: '"abc"}',
        }),
        data({
          type: "response.function_call_arguments.done",
          item_id: "fc_1",
          arguments: '{"id":"abc"}',
        }),
        data({
          type: "response.output_item.done",
          item: {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "lookup",
            arguments: '{"id":"abc"}',
          },
        }),
        data({
          type: "response.output_item.added",
          item: { id: "msg_1", type: "message", role: "assistant", content: [] },
        }),
        data({
          type: "response.output_text.delta",
          item_id: "msg_1",
          delta: "Done.",
        }),
        data({
          type: "response.output_item.done",
          item: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        }),
        data({
          type: "response.completed",
          response: {
            status: "completed",
            usage: {
              input_tokens: 5,
              output_tokens: 7,
              total_tokens: 12,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 2 },
            },
          },
        }),
        "data: [DONE]\r\n\r\n",
      ].join("")),
      { preserveRawOutputItems: true },
    );

    assertEquals(parts, [
      { type: "reasoning-start", id: "reasoning-0" },
      { type: "reasoning-delta", id: "reasoning-0", delta: "Thinking" },
      { type: "reasoning-end", id: "reasoning-0" },
      { type: "tool-input-start", id: "call_1", toolName: "lookup" },
      { type: "tool-input-delta", id: "call_1", delta: '{"id":' },
      { type: "tool-input-delta", id: "call_1", delta: '"abc"}' },
      {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "lookup",
        input: '{"id":"abc"}',
      },
      { type: "text-delta", delta: "Done." },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
        usage: {
          inputTokens: 5,
          outputTokens: 7,
          totalTokens: 12,
          cacheReadInputTokens: 3,
          cachedInputTokens: 3,
          reasoningTokens: 2,
        },
        providerMetadata: {
          openai: {
            rawResponseOutputItems: [
              {
                id: "rs_1",
                type: "reasoning",
                summary: [{ type: "summary_text", text: "Thinking" }],
              },
              {
                id: "fc_1",
                type: "function_call",
                call_id: "call_1",
                name: "lookup",
                arguments: '{"id":"abc"}',
              },
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Done." }],
              },
            ],
          },
        },
      },
    ]);
  });

  it("preserves hosted web-search lifecycle, citations, and replay metadata", async () => {
    const webSearchItem = {
      id: "ws_1",
      type: "web_search_call",
      status: "completed",
      action: {
        type: "search",
        queries: ["Veryfront production hardening"],
        sources: [{ type: "url", url: "https://example.test/source" }],
      },
    };
    const citation = {
      type: "url_citation",
      start_index: 0,
      end_index: 7,
      url: "https://example.test/source",
      title: "Source",
    };
    const messageItem = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{
        type: "output_text",
        text: "Sources",
        annotations: [citation],
      }],
    };
    const parts = await collectParts(
      streamFromText([
        data({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "ws_1",
            type: "web_search_call",
            status: "in_progress",
          },
        }),
        data({
          type: "response.web_search_call.in_progress",
          output_index: 0,
          item_id: "ws_1",
        }),
        data({
          type: "response.web_search_call.searching",
          output_index: 0,
          item_id: "ws_1",
        }),
        data({
          type: "response.web_search_call.completed",
          output_index: 0,
          item_id: "ws_1",
        }),
        data({
          type: "response.output_item.done",
          output_index: 0,
          item: webSearchItem,
        }),
        data({
          type: "response.output_item.added",
          output_index: 1,
          item: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        }),
        data({
          type: "response.content_part.added",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
        data({
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          delta: "Sources",
        }),
        data({
          type: "response.output_text.annotation.added",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          annotation_index: 0,
          annotation: citation,
        }),
        data({
          type: "response.output_text.done",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          text: "Sources",
        }),
        data({
          type: "response.content_part.done",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          part: {
            type: "output_text",
            text: "Sources",
            annotations: [citation],
          },
        }),
        data({
          type: "response.output_item.done",
          output_index: 1,
          item: messageItem,
        }),
        data({
          type: "response.completed",
          response: { status: "completed" },
        }),
        "data: [DONE]\r\n\r\n",
      ].join("")),
      { webSearchToolName: "web" },
    );

    const input = '{"type":"search","queries":["Veryfront production hardening"]}';
    assertEquals(parts, [
      {
        type: "tool-input-start",
        id: "ws_1",
        toolName: "web",
        providerExecuted: true,
      },
      {
        type: "tool-input-delta",
        id: "ws_1",
        delta: input,
      },
      {
        type: "tool-call",
        toolCallId: "ws_1",
        toolName: "web",
        input,
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "ws_1",
        toolName: "web",
        result: {
          status: "completed",
          sources: [{ type: "url", url: "https://example.test/source" }],
        },
        providerExecuted: true,
      },
      { type: "text-delta", delta: "Sources" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
        providerMetadata: {
          openai: {
            rawResponseOutputItems: [webSearchItem, messageItem],
          },
        },
      },
    ]);
  });

  it("retains every completed output item in exact order when web search is used", async () => {
    const reasoningItem = {
      id: "rs_before",
      type: "reasoning",
      status: "completed",
      summary: [],
    };
    const webSearchItem = {
      id: "ws_middle",
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "Veryfront" },
    };
    const messageItem = {
      id: "msg_after",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done", annotations: [] }],
    };
    const parts = await collectParts(
      streamFromText([
        data({
          type: "response.output_item.added",
          output_index: 1,
          item: {
            id: "ws_middle",
            type: "web_search_call",
            status: "in_progress",
          },
        }),
        data({
          type: "response.output_item.done",
          output_index: 1,
          item: webSearchItem,
        }),
        data({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "rs_before",
            type: "reasoning",
            status: "in_progress",
            summary: [],
          },
        }),
        data({
          type: "response.output_item.done",
          output_index: 0,
          item: reasoningItem,
        }),
        data({
          type: "response.output_item.added",
          output_index: 2,
          item: {
            id: "msg_after",
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        }),
        data({
          type: "response.output_item.done",
          output_index: 2,
          item: messageItem,
        }),
        data({
          type: "response.completed",
          response: { status: "completed" },
        }),
      ].join("")),
      { webSearchToolName: "web" },
    );

    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "stop", raw: "completed" },
      providerMetadata: {
        openai: {
          rawResponseOutputItems: [
            reasoningItem,
            webSearchItem,
            messageItem,
          ],
        },
      },
    });
  });

  it("surfaces a failed hosted web-search item as an error result", async () => {
    const failedItem = {
      id: "ws_failed",
      type: "web_search_call",
      status: "failed",
      action: { type: "open_page", url: null },
    };
    const parts = await collectParts(
      streamFromText([
        data({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "ws_failed",
            type: "web_search_call",
            status: "in_progress",
          },
        }),
        data({
          type: "response.web_search_call.in_progress",
          output_index: 0,
          item_id: "ws_failed",
        }),
        data({
          type: "response.web_search_call.searching",
          output_index: 0,
          item_id: "ws_failed",
        }),
        data({
          type: "response.web_search_call.completed",
          output_index: 0,
          item_id: "ws_failed",
        }),
        data({
          type: "response.output_item.done",
          output_index: 0,
          item: failedItem,
        }),
        data({
          type: "response.completed",
          response: { status: "completed" },
        }),
      ].join("")),
      { webSearchToolName: "web" },
    );

    assertEquals(parts, [
      {
        type: "tool-input-start",
        id: "ws_failed",
        toolName: "web",
        providerExecuted: true,
      },
      {
        type: "tool-input-delta",
        id: "ws_failed",
        delta: '{"type":"open_page","url":null}',
      },
      {
        type: "tool-call",
        toolCallId: "ws_failed",
        toolName: "web",
        input: '{"type":"open_page","url":null}',
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "ws_failed",
        toolName: "web",
        result: {
          status: "failed",
          action: { type: "open_page", url: null },
        },
        isError: true,
        providerExecuted: true,
      },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
        providerMetadata: {
          openai: { rawResponseOutputItems: [failedItem] },
        },
      },
    ]);
  });

  it("rejects partially indexed or noncontiguous raw output order", async () => {
    const completed = data({
      type: "response.completed",
      response: { status: "completed" },
    });
    const messageEvents = (id: string, outputIndex?: number) => [
      data({
        type: "response.output_item.added",
        ...(outputIndex !== undefined ? { output_index: outputIndex } : {}),
        item: {
          id,
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      }),
      data({
        type: "response.output_item.done",
        ...(outputIndex !== undefined ? { output_index: outputIndex } : {}),
        item: {
          id,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [],
        },
      }),
    ];

    await assertRejects(
      () =>
        collectParts(
          streamFromText([
            ...messageEvents("msg_unindexed"),
            ...messageEvents("msg_indexed", 1),
            completed,
          ].join("")),
          { preserveRawOutputItems: true },
        ),
      ProviderRequestError,
      "raw response output order was only partially indexed",
    );

    await assertRejects(
      () =>
        collectParts(
          streamFromText([
            ...messageEvents("msg_gap", 1),
            completed,
          ].join("")),
          { preserveRawOutputItems: true },
        ),
      ProviderRequestError,
      "raw response output indexes were not contiguous",
    );
  });

  it("rejects unconfigured, miscorrelated, or non-monotonic web-search lifecycle", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "ws_unconfigured",
            type: "web_search_call",
            status: "in_progress",
          },
        }))),
      ProviderRequestError,
      "without a configured web-search tool",
    );

    await assertRejects(
      () =>
        collectParts(
          streamFromText([
            data({
              type: "response.output_item.added",
              output_index: 0,
              item: {
                id: "ws_repeat",
                type: "web_search_call",
                status: "in_progress",
              },
            }),
            data({
              type: "response.web_search_call.searching",
              output_index: 0,
              item_id: "ws_repeat",
            }),
            data({
              type: "response.web_search_call.in_progress",
              output_index: 0,
              item_id: "ws_repeat",
            }),
          ].join("")),
          { webSearchToolName: "web" },
        ),
      ProviderRequestError,
      "moved backward or repeated a phase",
    );

    await assertRejects(
      () =>
        collectParts(
          streamFromText([
            data({
              type: "response.output_item.added",
              output_index: 0,
              item: {
                id: "ws_index",
                type: "web_search_call",
                status: "in_progress",
              },
            }),
            data({
              type: "response.web_search_call.searching",
              output_index: 1,
              item_id: "ws_index",
            }),
          ].join("")),
          { webSearchToolName: "web" },
        ),
      ProviderRequestError,
      "output index changed",
    );
  });

  it("rejects citations that disagree with streamed annotations or exceed final text", async () => {
    const citation = {
      type: "url_citation",
      start_index: 0,
      end_index: 4,
      url: "https://example.test/source",
      title: "Source",
    };
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: {
              id: "msg_annotation",
              type: "message",
              role: "assistant",
              content: [],
            },
          }),
          data({
            type: "response.output_text.annotation.added",
            item_id: "msg_annotation",
            content_index: 0,
            annotation_index: 0,
            annotation: citation,
          }),
          data({
            type: "response.output_item.done",
            item: {
              id: "msg_annotation",
              type: "message",
              role: "assistant",
              content: [{
                type: "output_text",
                text: "Done",
                annotations: [{
                  ...citation,
                  url: "https://example.test/changed",
                }],
              }],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "disagreed with streamed annotations",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: {
              id: "msg_range",
              type: "message",
              role: "assistant",
              content: [],
            },
          }),
          data({
            type: "response.output_item.done",
            item: {
              id: "msg_range",
              type: "message",
              role: "assistant",
              content: [{
                type: "output_text",
                text: "Done",
                annotations: [{
                  ...citation,
                  end_index: 5,
                }],
              }],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "annotation range exceeded its text",
    );
  });

  it("normalizes incomplete and failed terminal events", async () => {
    const incomplete = await collectParts(streamFromText(data({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        usage: { input_tokens: 2, output_tokens: 3 },
      },
    })));
    const failed = await collectParts(streamFromText(data({
      type: "response.failed",
      response: { status: "failed" },
    })));

    assertEquals(incomplete, [{
      type: "finish",
      finishReason: { unified: "length", raw: "incomplete" },
      usage: {
        inputTokens: 2,
        outputTokens: 3,
        totalTokens: 5,
      },
    }]);
    assertEquals(failed, [{
      type: "finish",
      finishReason: { unified: "error", raw: "failed" },
    }]);
  });

  it("reports a response the provider's content filter stopped as content-filter", async () => {
    const parts = await collectParts(streamFromText(data({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })));

    assertEquals(parts, [{
      type: "finish",
      finishReason: { unified: "content-filter", raw: "incomplete" },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }]);
  });

  it("fully processes a trailing terminal response without a final delimiter", async () => {
    const parts = await collectParts(streamFromText(
      `data: ${
        JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
          },
        })
      }`,
    ));

    assertEquals(parts, [{
      type: "finish",
      finishReason: { unified: "stop", raw: "completed" },
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    }]);
  });

  it("preserves streamed refusal text", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        item: { id: "msg_refusal", type: "message", role: "assistant", content: [] },
      }),
      data({
        type: "response.refusal.delta",
        item_id: "msg_refusal",
        delta: "I cannot help with that.",
      }),
      data({
        type: "response.output_item.done",
        item: {
          id: "msg_refusal",
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "I cannot help with that." }],
        },
      }),
      data({
        type: "response.completed",
        response: { status: "completed" },
      }),
    ].join("")));

    assertEquals(parts, [
      { type: "text-delta", delta: "I cannot help with that." },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
      },
    ]);
  });

  it("accepts the complete Responses message content-part lifecycle", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        item: { id: "msg_1", type: "message", role: "assistant", content: [] },
      }),
      data({
        type: "response.content_part.added",
        item_id: "msg_1",
        content_index: 0,
        part: { type: "output_text", text: "" },
      }),
      data({
        type: "response.output_text.delta",
        item_id: "msg_1",
        content_index: 0,
        delta: "Done.",
      }),
      data({
        type: "response.output_text.done",
        item_id: "msg_1",
        content_index: 0,
        text: "Done.",
      }),
      data({
        type: "response.content_part.done",
        item_id: "msg_1",
        content_index: 0,
        part: { type: "output_text", text: "Done." },
      }),
      data({
        type: "response.output_item.done",
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done." }],
        },
      }),
      data({
        type: "response.completed",
        response: { status: "completed" },
      }),
    ].join("")));

    assertEquals(parts, [
      { type: "text-delta", delta: "Done." },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
      },
    ]);
  });

  it("preserves and reconciles the complete reasoning-summary lifecycle", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "rs_final",
          type: "reasoning",
          status: "in_progress",
          summary: [],
        },
      }),
      data({
        type: "response.reasoning_summary_part.added",
        item_id: "rs_final",
        output_index: 0,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      }),
      data({
        type: "response.reasoning_summary_text.done",
        item_id: "rs_final",
        output_index: 0,
        summary_index: 0,
        text: "Final summary",
      }),
      data({
        type: "response.reasoning_summary_part.done",
        item_id: "rs_final",
        output_index: 0,
        summary_index: 0,
        part: { type: "summary_text", text: "Final summary" },
      }),
      data({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "rs_final",
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: "Final summary" }],
        },
      }),
      data({ type: "response.completed", response: { status: "completed" } }),
    ].join("")));

    assertEquals(parts, [
      { type: "reasoning-start", id: "reasoning-0" },
      { type: "reasoning-delta", id: "reasoning-0", delta: "Final summary" },
      { type: "reasoning-end", id: "reasoning-0" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
      },
    ]);
  });

  it("tracks message and future output-item lifecycles fail closed", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_text.delta",
          item_id: "unknown_message",
          delta: "partial",
        }))),
      ProviderRequestError,
      "referenced an unknown message item",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_1", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_1",
            delta: "partial",
          }),
          data({
            type: "response.completed",
            response: { status: "completed" },
          }),
        ].join(""))),
      ProviderRequestError,
      "terminal response arrived with unfinished output items",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "future_1", type: "future_output_item" },
          }),
          data({
            type: "response.completed",
            response: { status: "completed" },
          }),
        ].join(""))),
      ProviderRequestError,
      "terminal response arrived with unfinished output items",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "future_1", type: "future_output_item" },
          }),
          data({
            type: "response.output_item.done",
            item: { id: "future_1", type: "future_output_item", status: "completed" },
          }),
        ].join(""))),
      ProviderRequestError,
      "completed output item type was unsupported",
    );
  });

  it("reconciles final message snapshots without loss or mutation", async () => {
    const finalOnly = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        item: { id: "msg_final", type: "message", role: "assistant", content: [] },
      }),
      data({
        type: "response.output_item.done",
        item: {
          id: "msg_final",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Only final." }],
        },
      }),
      data({ type: "response.completed", response: { status: "completed" } }),
    ].join("")));
    assertEquals(finalOnly, [
      { type: "text-delta", delta: "Only final." },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "completed" },
      },
    ]);

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_changed", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_changed",
            delta: "partial",
          }),
          data({
            type: "response.output_item.done",
            item: {
              id: "msg_changed",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "different" }],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "disagreed with streamed deltas",
    );
  });

  it("rejects truncated content parts and invalid terminal ordering", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "rs_open", type: "reasoning" },
          }),
          data({
            type: "response.content_part.added",
            item_id: "rs_open",
            content_index: 0,
            part: { type: "reasoning_text", text: "" },
          }),
          data({
            type: "response.output_item.done",
            item: {
              id: "rs_open",
              type: "reasoning",
              status: "completed",
              content: [{ type: "reasoning_text", text: "" }],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "completed reasoning had an unfinished content part",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_open", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.content_part.added",
            item_id: "msg_open",
            content_index: 0,
            part: { type: "output_text", text: "" },
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_open",
            content_index: 0,
            delta: "partial",
          }),
          data({
            type: "response.output_item.done",
            item: {
              id: "msg_open",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "partial" }],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "completed message had an unfinished content part",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          "data: [DONE]\r\n\r\n",
          data({ type: "response.completed", response: { status: "completed" } }),
        ].join(""))),
      ProviderRequestError,
      "done marker arrived before a terminal response event",
    );
  });

  it("isolates invalid completed arguments from valid sibling calls and replay", async () => {
    const bad = { id: "fc_bad", type: "function_call", call_id: "bad", name: "lookup" };
    const good = { ...bad, id: "fc_good", call_id: "good" };
    const valid = { ...good, arguments: '{"id":1}' };
    for (const args of ["", "null", '{"id":']) {
      const parts = await collectParts(
        streamFromText([
          data({ type: "response.output_item.added", item: bad }),
          data({
            type: "response.output_item.done",
            item: { ...bad, status: "completed", arguments: args },
          }),
          data({ type: "response.output_item.added", item: good }),
          data({ type: "response.output_item.done", item: valid }),
          data({ type: "response.completed", response: { status: "completed" } }),
        ].join("")),
        { preserveRawOutputItems: true },
      );
      assertEquals(parts.filter((p) => (p as { type: string }).type === "tool-call"), [
        { type: "tool-call", toolCallId: "good", toolName: "lookup", input: valid.arguments },
      ]);
      assertEquals(parts.at(-1), {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "completed" },
        providerMetadata: {
          openai: {
            rawResponseOutputItems: [{ ...bad, status: "completed", arguments: "{}" }, valid],
          },
        },
      });
    }
  });

  it("handles invalid arguments consistently when the done item omits status", async () => {
    const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
    for (const args of ["", "{"]) {
      const parts = await collectParts(streamFromText([
        data({ type: "response.output_item.added", item: call }),
        data({ type: "response.output_item.done", item: { ...call, arguments: args } }),
        data({ type: "response.completed", response: { status: "completed" } }),
      ].join("")));
      assertEquals(parts.filter((p) => (p as { type: string }).type === "tool-result").length, 1);
    }
  });

  it("only recovers unfinished local calls for an opted-in max output terminal", async () => {
    const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
    const stream = (reason: string) =>
      streamFromText([
        data({ type: "response.output_item.added", item: call }),
        data({ type: "response.function_call_arguments.delta", item_id: call.id, delta: "{" }),
        data({
          type: "response.incomplete",
          response: { status: "incomplete", incomplete_details: { reason } },
        }),
      ].join(""));
    const context = { recoverTruncatedToolInputs: true, preserveRawOutputItems: true };
    await assertRejects(
      () => collectParts(stream("content_filter"), context),
      ProviderStreamProtocolError,
    );
    await assertRejects(
      () => collectParts(stream("max_output_tokens")),
      ProviderStreamProtocolError,
    );
    const parts = await collectParts(stream("max_output_tokens"), context);
    assertEquals(parts.map((p) => (p as { type: string }).type), [
      "tool-input-start",
      "tool-input-delta",
      "tool-result",
      "finish",
    ]);
    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "incomplete" },
      providerMetadata: {
        openai: { rawResponseOutputItems: [{ ...call, status: "incomplete", arguments: "{}" }] },
      },
    });
  });

  it("rejects conflicting deltas and incomplete calls even with malformed JSON", async () => {
    const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
    for (
      const [status, delta, issue] of [
        ["completed", "{}", "completed function call arguments disagreed with streamed deltas"],
        ["incomplete", "{", "function call arguments were not valid JSON object text"],
      ] as const
    ) {
      await assertRejects(
        () =>
          collectParts(streamFromText([
            data({ type: "response.output_item.added", item: call }),
            data({ type: "response.function_call_arguments.delta", item_id: call.id, delta }),
            data({ type: "response.output_item.done", item: { ...call, status, arguments: "{" } }),
            data({ type: "response.completed", response: { status: "completed" } }),
          ].join(""))),
        ProviderStreamProtocolError,
        issue,
      );
    }
  });

  it("rejects ambiguous function-call and output-index identities", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: {
              id: "fc_1",
              type: "function_call",
              call_id: "call_dup",
              name: "first",
            },
          }),
          data({
            type: "response.output_item.added",
            item: {
              id: "fc_2",
              type: "function_call",
              call_id: "call_dup",
              name: "second",
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "function call id was reused",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_1", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.output_item.added",
            item: { id: "msg_2", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            delta: "one",
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_2",
            output_index: 0,
            delta: "two",
          }),
        ].join(""))),
      ProviderRequestError,
      "output index was owned by another item",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: {
              id: "fc_name",
              type: "function_call",
              call_id: "call_name",
              name: "lookup",
            },
          }),
          data({
            type: "response.function_call_arguments.done",
            item_id: "fc_name",
            name: "changed",
            arguments: "{}",
          }),
        ].join(""))),
      ProviderRequestError,
      "name changed",
    );
  });

  it("bounds retained message snapshots and lifecycle metadata", async () => {
    const delta = "x".repeat(8_192);
    const deltaCount = Math.floor(MAX_OPENAI_STREAM_MESSAGE_SNAPSHOT_BYTES / 8_192) + 1;
    await assertRejects(
      () =>
        collectParts(streamFromTexts([
          data({
            type: "response.output_item.added",
            item: { id: "msg_large", type: "message", role: "assistant", content: [] },
          }),
          ...Array.from(
            { length: deltaCount },
            () =>
              data({
                type: "response.output_text.delta",
                item_id: "msg_large",
                delta,
              }),
          ),
        ])),
      ProviderRequestError,
      `message snapshot exceeded ${MAX_OPENAI_STREAM_MESSAGE_SNAPSHOT_BYTES} UTF-8 bytes`,
    );

    const outputItemEvents = Array.from(
      { length: MAX_OPENAI_RESPONSES_STREAM_OUTPUT_ITEMS + 1 },
      (_, index) =>
        data({
          type: "response.output_item.added",
          item: { id: `rs_${index}`, type: "reasoning" },
        }),
    );
    await assertRejects(
      () => collectParts(streamFromTexts(outputItemEvents)),
      ProviderRequestError,
      `stream exceeded ${MAX_OPENAI_RESPONSES_STREAM_OUTPUT_ITEMS} output items`,
    );

    const contentPartEvents = [
      data({
        type: "response.output_item.added",
        item: { id: "msg_parts", type: "message", role: "assistant", content: [] },
      }),
      ...Array.from(
        { length: MAX_OPENAI_RESPONSES_STREAM_CONTENT_PARTS + 1 },
        (_, contentIndex) =>
          data({
            type: "response.output_text.delta",
            item_id: "msg_parts",
            content_index: contentIndex,
            delta: "x",
          }),
      ),
    ];
    await assertRejects(
      () => collectParts(streamFromTexts(contentPartEvents)),
      ProviderRequestError,
      `stream exceeded ${MAX_OPENAI_RESPONSES_STREAM_CONTENT_PARTS} content parts`,
    );
  });

  it("bounds retained Responses identifiers and names by UTF-8 bytes", async () => {
    const exactId = "é".repeat(MAX_OPENAI_STREAM_IDENTIFIER_BYTES / 2);
    const exactName = "é".repeat(MAX_OPENAI_STREAM_TOOL_NAME_BYTES / 2);
    const exact = await collectParts(streamFromText([
      data({
        type: "response.output_item.added",
        item: {
          id: exactId,
          type: "function_call",
          call_id: exactId,
          name: exactName,
        },
      }),
      data({
        type: "response.output_item.done",
        item: {
          id: exactId,
          type: "function_call",
          call_id: exactId,
          name: exactName,
          arguments: "{}",
        },
      }),
      data({ type: "response.completed", response: { status: "completed" } }),
    ].join("")));
    assertEquals(
      exact.find((part) => (part as { type?: string }).type === "tool-call"),
      {
        type: "tool-call",
        toolCallId: exactId,
        toolName: exactName,
        input: "{}",
      },
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          item: { id: `${exactId}é`, type: "reasoning" },
        }))),
      ProviderRequestError,
      "item type or id was missing",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          item: {
            id: "fc_id",
            type: "function_call",
            call_id: `${exactId}é`,
            name: "lookup",
          },
        }))),
      ProviderRequestError,
      "function call id or name was missing",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          type: "response.output_item.added",
          item: {
            id: "fc_name",
            type: "function_call",
            call_id: "call_name",
            name: `${exactName}é`,
          },
        }))),
      ProviderRequestError,
      "function call id or name was missing",
    );
  });

  it("bounds aggregate streamed function argument bytes and fragment counts", async () => {
    const oversizedArguments = `{"value":"${
      "é".repeat(Math.floor(MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES / 2))
    }"}`;
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: {
              id: "fc_bytes",
              type: "function_call",
              call_id: "call_bytes",
              name: "lookup",
            },
          }),
          data({
            type: "response.function_call_arguments.delta",
            item_id: "fc_bytes",
            delta: oversizedArguments,
          }),
        ].join(""))),
      ProviderRequestError,
      `exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES} UTF-8 bytes`,
    );

    const fragmentEvents = [
      data({
        type: "response.output_item.added",
        item: {
          id: "fc_fragments",
          type: "function_call",
          call_id: "call_fragments",
          name: "lookup",
        },
      }),
      ...Array.from(
        { length: MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS + 1 },
        () =>
          data({
            type: "response.function_call_arguments.delta",
            item_id: "fc_fragments",
            delta: "",
          }),
      ),
    ].join("");
    await assertRejects(
      () => collectParts(streamFromText(fragmentEvents)),
      ProviderRequestError,
      `exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS} fragments`,
    );
  });

  it("rejects structurally empty and unterminated successful streams", async () => {
    await assertRejects(
      () => collectParts(streamFromText(data({}))),
      ProviderRequestError,
      "event type was missing",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            type: "response.output_item.added",
            item: { id: "msg_1", type: "message", role: "assistant", content: [] },
          }),
          data({
            type: "response.output_text.delta",
            item_id: "msg_1",
            delta: "partial",
          }),
        ].join(""))),
      ProviderRequestError,
      "stream ended before a terminal response event",
    );
  });

  it("passes unknown non-streaming finish statuses through unchanged", () => {
    assertEquals(normalizeOpenAIResponsesFinishReason("cancelled"), "cancelled");
    assertEquals(normalizeOpenAIResponsesFinishReason("completed"), {
      unified: "stop",
      raw: "completed",
    });
    assertEquals(normalizeOpenAIResponsesFinishReason("in_progress"), null);
    assertEquals(
      normalizeOpenAIResponsesFinishReason("incomplete", { reason: "max_output_tokens" }),
      { unified: "length", raw: "incomplete" },
    );
    assertEquals(
      normalizeOpenAIResponsesFinishReason("incomplete", { reason: "content_filter" }),
      { unified: "content-filter", raw: "incomplete" },
    );
    assertEquals(normalizeOpenAIResponsesFinishReason("incomplete", null), {
      unified: "length",
      raw: "incomplete",
    });
    assertEquals(normalizeOpenAIResponsesFinishReason(undefined), null);
  });
});
