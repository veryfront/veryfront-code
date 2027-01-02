import { summarizeErrorCausesForLog } from "#veryfront/observability/telemetry-error.ts";
import { createRuntimeProviderStreamFailure } from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseProviderError } from "#veryfront/chat/provider-errors.ts";
import {
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderStreamProtocolError,
} from "veryfront/internal/provider/shared";
import { MAX_OPENAI_STREAM_TOOL_CALLS, streamOpenAICompatibleParts } from "./openai-chat-stream.ts";
import {
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES,
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS,
} from "./openai-tool-input.ts";
import {
  MAX_OPENAI_STREAM_CONTENT_PARTS,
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

async function collectParts(stream: ReadableStream<Uint8Array>): Promise<unknown[]> {
  const parts: unknown[] = [];
  for await (const part of streamOpenAICompatibleParts(stream)) {
    parts.push(part);
  }
  return parts;
}

function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\r\n\r\n`;
}

describe("ext-llm-openai/openai-chat-stream", () => {
  it("allows capped chat streams to report length with pending tool input and usage", async () => {
    const input = data({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: "a",
            type: "function",
            function: { name: "write", arguments: "{" },
          }],
        },
        finish_reason: "length",
      }],
      usage: { completion_tokens: 10 },
    });
    await assertRejects(() => collectParts(streamFromText(input)), ProviderStreamProtocolError);
    const parts = [];
    for await (
      const part of streamOpenAICompatibleParts(streamFromText(input), {
        recoverTruncatedToolInputs: true,
      })
    ) parts.push(part);
    assertEquals(parts.map((p) => (p as { type: string }).type), [
      "tool-input-start",
      "tool-input-delta",
      "finish",
    ]);
    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: "length",
      usage: { outputTokens: 10, totalTokens: 10 },
    });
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
      const error = await assertRejects(
        () => collectParts(streamFromText(data({ error: fields }))),
        ProviderRequestError,
      );
      const causes = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error));
      assert(causes !== undefined);
      const providerCause = causes.find((cause) => cause.name === "ProviderRequestError");
      assert(providerCause !== undefined);
      assertEquals(providerCause.providerErrorType, known ? fields.type : undefined);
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
  });

  it("classifies an explicit streamed context error without treating it as malformed content", async () => {
    const error = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: {
          message:
            'Engine protocol predict stream returned an error: {"code":500,"message":"Context size has been exceeded.","type":"server_error"}',
        },
      }))), ProviderRequestError);
    assertEquals(error instanceof ProviderStreamProtocolError, false);
    assert(error instanceof ProviderRequestError);
    assertEquals(Object.hasOwn(error, "cause"), false);
    assertEquals(Deno.inspect(error).includes("Engine protocol"), false);
    assertEquals(parseProviderError(error), {
      code: "CONTEXT_LENGTH_EXCEEDED",
      message: "Conversation is too long",
    });
  });

  it("keeps streamed provider error records out of the thrown error cause", async () => {
    const error = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "echoed secret sk-synthetic", code: "invalid_value" },
      }))), ProviderRequestError);
    assert(error instanceof ProviderRequestError);
    assertEquals(Object.hasOwn(error, "cause"), false);
    assertEquals(error.cause, undefined);
    assertEquals(Deno.inspect(error, { depth: 10 }).includes("sk-synthetic"), false);
  });

  it("preserves retryability for transient streamed provider error codes", async () => {
    const rateLimited = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "Rate limit reached", code: "rate_limit_exceeded" },
      }))), ProviderRateLimitError);
    assert(rateLimited instanceof ProviderRateLimitError);
    assertEquals(rateLimited.retryable, true);
    assertEquals(rateLimited.status, 200);

    const overloaded = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "The server had an error", code: "server_error" },
      }))), ProviderOverloadedError);
    assert(overloaded instanceof ProviderOverloadedError);
    assertEquals(overloaded.retryable, true);

    const quota = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "Quota exceeded", code: "insufficient_quota" },
      }))), ProviderQuotaError);
    assert(quota instanceof ProviderQuotaError);
    assertEquals(quota.retryable, false);

    const terminal = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "Bad request", code: "invalid_value" },
      }))), ProviderRequestError);
    assert(terminal instanceof ProviderRequestError);
    assertEquals(terminal.retryable, false);
  });

  it("keeps unknown streamed errors private and rejects malformed error envelopes", async () => {
    const error = await assertRejects(() =>
      collectParts(streamFromText(data({
        error: { message: "private provider diagnostic" },
      }))), ProviderRequestError);
    assertEquals(error instanceof ProviderStreamProtocolError, false);
    assert(error instanceof ProviderRequestError);
    assertEquals(error.message.includes("private provider diagnostic"), false);
    assertEquals(parseProviderError(error), {
      code: "EXTERNAL_SERVICE_ERROR",
      message: "LLM provider service error",
    });
    await assertRejects(
      () => collectParts(streamFromText(data({ error: null }))),
      ProviderStreamProtocolError,
      "event had neither choices nor usage",
    );
    for (const malformed of ["not an envelope", {}, { message: 7 }]) {
      await assertRejects(
        () => collectParts(streamFromText(data({ error: malformed }))),
        ProviderStreamProtocolError,
        "provider error event was malformed",
      );
    }
  });

  it("rejects a malformed explicit error envelope beside otherwise valid content", async () => {
    for (const malformed of ["not an envelope", {}, { message: 7 }]) {
      await assertRejects(
        () =>
          collectParts(streamFromText([
            data({
              error: malformed,
              choices: [{ index: 0, delta: { content: "Ready." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            "data: [DONE]\r\n\r\n",
          ].join(""))),
        ProviderStreamProtocolError,
        "provider error event was malformed",
      );
    }
  });

  // Verbatim frame shape from DeepSeek v4 Flash on Azure AI Foundry for a tool
  // whose parameter schema is empty: the opening fragment carries the id and
  // name with empty arguments, the next carries the object `{}`, and a third
  // carries the JSON encoding of an empty string. Joined naively the arguments
  // read `{}""`, which fails the JSON object check and kills the whole request
  // at zero tool calls.
  it("accepts the doubly closed empty arguments DeepSeek streams for a no-argument tool", async () => {
    const parts = await collectParts(streamFromText([
      data({
        choices: [{
          index: 0,
          delta: { reasoning_content: null, role: "assistant", content: "" },
          finish_reason: null,
        }],
      }),
      data({
        choices: [{
          index: 0,
          delta: {
            role: null,
            content: null,
            reasoning_content: null,
            tool_calls: [{
              id: "call_recovery_fixture",
              index: 0,
              type: "function",
              function: { name: "test__list_items", arguments: "" },
            }],
          },
          finish_reason: null,
        }],
        usage: null,
      }),
      data({
        choices: [{
          index: 0,
          delta: {
            role: null,
            content: null,
            reasoning_content: null,
            tool_calls: [{
              id: null,
              index: 0,
              type: "function",
              function: { name: null, arguments: "{}" },
            }],
          },
          finish_reason: null,
        }],
        usage: null,
      }),
      data({
        choices: [{
          index: 0,
          delta: {
            role: null,
            content: null,
            reasoning_content: null,
            tool_calls: [{
              id: null,
              index: 0,
              type: "function",
              function: { name: null, arguments: '""' },
            }],
          },
          finish_reason: null,
        }],
        usage: null,
      }),
      data({
        choices: [{ index: 0, delta: { reasoning_content: null }, finish_reason: "tool_calls" }],
      }),
      data({
        choices: [],
        usage: { prompt_tokens: 333, completion_tokens: 33, total_tokens: 366 },
      }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    assertEquals(
      parts.filter((part) => (part as { type?: string }).type === "tool-call"),
      [{
        type: "tool-call",
        toolCallId: "call_recovery_fixture",
        toolName: "test__list_items",
        input: "{}",
      }],
    );
    // The failure also dropped usage, because the throw happened before the
    // finish part that carries it.
    assertEquals(
      parts.filter((part) => (part as { type?: string }).type === "finish"),
      [{
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: 333, outputTokens: 33, totalTokens: 366 },
      }],
    );
  });

  it("still rejects tool arguments that stay invalid after the DeepSeek suffix", async () => {
    await assertRejects(
      async () =>
        await collectParts(streamFromText([
          data({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_truncated",
                  type: "function",
                  function: { name: "save", arguments: '{"path":' },
                }],
              },
            }],
          }),
          data({
            choices: [{
              delta: { tool_calls: [{ index: 0, function: { arguments: '""' } }] },
            }],
          }),
          data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          "data: [DONE]\r\n\r\n",
        ].join(""))),
      ProviderStreamProtocolError,
      "tool call arguments were not valid JSON object text",
    );
  });

  // Retention is bounded by bytes, not by how finely the provider chunks the
  // stream: a per-delta count is a wall-clock limit for long generations.
  it("accepts tool arguments and text streamed as 20,000 small deltas each", async () => {
    const LONG_STREAM_DELTAS = 20_000;
    const argumentFragments = Array.from(
      { length: LONG_STREAM_DELTAS },
      (_, index) => index === 0 ? '{"content":"' : index === LONG_STREAM_DELTAS - 1 ? '"}' : "x",
    );
    const parts = await collectParts(streamFromText([
      ...Array.from(
        { length: LONG_STREAM_DELTAS },
        () => data({ choices: [{ delta: { content: "x" } }] }),
      ),
      data({
        choices: [{
          delta: { tool_calls: [{ index: 0, id: "call_long", function: { name: "save" } }] },
        }],
      }),
      ...argumentFragments.map((fragment) =>
        data({
          choices: [{
            delta: { tool_calls: [{ index: 0, function: { arguments: fragment } }] },
          }],
        })
      ),
      data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    const ofType = (type: string) =>
      parts.filter((part) => (part as { type?: string }).type === type);
    assertEquals(ofType("text-delta").length, LONG_STREAM_DELTAS);
    assertEquals(
      (ofType("tool-call")[0] as { input?: string }).input,
      argumentFragments.join(""),
    );
    assertEquals(ofType("finish").length, 1);
  });

  it("preserves reasoning, text, tool-call assembly, usage, and finish events", async () => {
    const parts = await collectParts(streamFromText([
      data({
        choices: [{
          delta: { reasoning_content: "think" },
        }],
      }),
      data({
        choices: [{
          delta: { content: "done" },
        }],
      }),
      data({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_1",
              function: { name: "lookup", arguments: '{"id":' },
            }],
          },
        }],
      }),
      data({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              function: { arguments: '"abc"}' },
            }],
          },
          finish_reason: "tool_calls",
        }],
        usage: {
          prompt_tokens: 3,
          completion_tokens: 4,
          total_tokens: 7,
          prompt_tokens_details: { cached_tokens: 2 },
          completion_tokens_details: { reasoning_tokens: 1 },
          veryfront: {
            billable_input_tokens: 3,
            billable_output_tokens: 4,
            provider_input_cost_usd: 0.0004,
            provider_output_cost_usd: 0.0006,
            provider_cost_usd: 0.001,
            veryfront_input_charge_usd: 0.001,
            veryfront_output_charge_usd: 0.0015,
            veryfront_charge_usd: 0.0025,
            cost_source: "gateway",
            billing_mode: "deferred",
            usage_capture_status: "complete",
          },
        },
      }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    assertEquals(parts, [
      { type: "reasoning-start", id: "reasoning-0" },
      { type: "reasoning-delta", id: "reasoning-0", delta: "think" },
      { type: "reasoning-end", id: "reasoning-0" },
      { type: "text-delta", delta: "done" },
      { type: "tool-input-start", id: "call_1", toolName: "lookup" },
      { type: "tool-input-delta", id: "call_1", delta: '{"id":' },
      { type: "tool-input-delta", id: "call_1", delta: '"abc"}' },
      {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "lookup",
        input: '{"id":"abc"}',
      },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          totalTokens: 7,
          cacheReadInputTokens: 2,
          cachedInputTokens: 2,
          reasoningTokens: 1,
          billableInputTokens: 3,
          billableOutputTokens: 4,
          costSource: "gateway",
          billingMode: "deferred",
          usageCaptureStatus: "complete",
        },
      },
    ]);
  });

  it("fully processes a trailing terminal record without a final delimiter", async () => {
    const parts = await collectParts(streamFromText(
      `data: ${
        JSON.stringify({
          choices: [{
            delta: { content: "tail" },
            finish_reason: "stop",
          }],
          usage: {
            prompt_tokens: 1,
            completion_tokens: 2,
            total_tokens: 3,
          },
        })
      }`,
    ));

    assertEquals(parts, [
      { type: "text-delta", delta: "tail" },
      {
        type: "finish",
        finishReason: "stop",
        usage: {
          inputTokens: 1,
          outputTokens: 2,
          totalTokens: 3,
        },
      },
    ]);
  });

  it("accepts a nullable refusal delta", async () => {
    const parts = await collectParts(streamFromText(data({
      choices: [{
        delta: { refusal: null },
        finish_reason: "stop",
      }],
    })));

    assertEquals(parts, [{
      type: "finish",
      finishReason: "stop",
    }]);
  });

  it("rejects unsupported or excessive choice content parts", async () => {
    for (
      const [content, expected] of [
        [
          [{ type: "future_content", value: "not represented" }],
          "choice delta content part type was unsupported",
        ],
        [
          Array.from(
            { length: MAX_OPENAI_STREAM_CONTENT_PARTS + 1 },
            () => ({ type: "text", text: "" }),
          ),
          `choice delta content exceeded ${MAX_OPENAI_STREAM_CONTENT_PARTS} parts`,
        ],
      ] as const
    ) {
      await assertRejects(
        () =>
          collectParts(streamFromText(data({
            choices: [{ delta: { content }, finish_reason: "stop" }],
          }))),
        ProviderRequestError,
        expected,
      );
    }
  });

  it("bounds aggregate streamed tool argument bytes and fragment counts", async () => {
    const oversizedArguments = `{"value":"${
      "é".repeat(Math.floor(MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES / 2))
    }"}`;
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_bytes",
                function: { name: "lookup", arguments: oversizedArguments },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      `exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES} UTF-8 bytes`,
    );

    const fragmentEvents = [
      data({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_fragments",
              function: { name: "lookup" },
            }],
          },
        }],
      }),
      ...Array.from(
        { length: MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS + 1 },
        () =>
          data({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  function: { arguments: "" },
                }],
              },
            }],
          }),
      ),
    ].join("");
    await assertRejects(
      () => collectParts(streamFromText(fragmentEvents)),
      ProviderRequestError,
      `exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS} fragments`,
    );
  });

  it("enforces finish-reason and done-marker ordering", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ choices: [{ delta: { content: "partial" } }] }),
          "data: [DONE]\r\n\r\n",
        ].join(""))),
      ProviderRequestError,
      "done marker arrived before a finish reason",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          data({ choices: [{ delta: { content: "late" } }] }),
        ].join(""))),
      ProviderRequestError,
      "choice data after its finish reason",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          "data: [DONE]\r\n\r\n",
          data({ usage: { prompt_tokens: 1 } }),
        ].join(""))),
      ProviderRequestError,
      "data after its done marker",
    );
  });

  it("rejects ambiguous tool-call identities, types, and counts", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_1",
                type: "not_function",
                function: { name: "lookup" },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call type was not function",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: "call_dup", function: { name: "first" } },
                { index: 1, id: "call_dup", function: { name: "second" } },
              ],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call id was reused at another index",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: Array.from(
                { length: MAX_OPENAI_STREAM_TOOL_CALLS + 1 },
                (_, index) => ({
                  index,
                  id: `call_${index}`,
                  function: { name: "lookup" },
                }),
              ),
            },
          }],
        }))),
      ProviderRequestError,
      `stream exceeded ${MAX_OPENAI_STREAM_TOOL_CALLS} tool calls`,
    );
  });

  it("bounds retained tool identifiers and names by UTF-8 bytes", async () => {
    const exactId = "é".repeat(MAX_OPENAI_STREAM_IDENTIFIER_BYTES / 2);
    const exactName = "é".repeat(MAX_OPENAI_STREAM_TOOL_NAME_BYTES / 2);
    const exact = await collectParts(streamFromText(data({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: exactId,
            function: { name: exactName, arguments: "{}" },
          }],
        },
        finish_reason: "tool_calls",
      }],
    })));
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
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `${exactId}é`,
                function: { name: "lookup" },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call id was malformed",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_1",
                function: { name: `${exactName}é` },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call function name was malformed",
    );
  });

  it("accepts repeated post-finish usage events without double counting", async () => {
    // OpenAI's include_usage chunk uses `choices: []`; aggregators add a bare
    // `{usage}`. Repeated cumulative totals must merge, not accumulate.
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    const finish = data({ choices: [{ delta: {}, finish_reason: "stop" }] });
    const emptyChoices = data({ choices: [], usage });
    const bare = data({ usage });

    for (
      const tail of [[emptyChoices, emptyChoices], [emptyChoices, bare], [bare, bare]]
    ) {
      assertEquals(
        await collectParts(
          streamFromText([finish, ...tail, "data: [DONE]\r\n\r\n"].join("")),
        ),
        [{
          type: "finish",
          finishReason: "stop",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        }],
      );
    }
  });

  it("treats null reasoning, role, and refusal deltas as absent", async () => {
    // Verbatim chunk shape from the Veryfront Cloud Moonshot gateway
    // (`kimi-k2.6`): optional delta fields are encoded as `null` rather than
    // being omitted, on both the opening chunk and the finish chunk.
    assertEquals(
      await collectParts(streamFromText([
        data({
          choices: [{
            index: 0,
            delta: { reasoning_content: null, role: "assistant", content: "" },
            logprobs: null,
            finish_reason: null,
            matched_stop: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: { reasoning_content: "weighing it" },
            finish_reason: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: { role: null, refusal: null, content: "hi there friend" },
            finish_reason: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: { reasoning_content: null },
            logprobs: null,
            finish_reason: "stop",
            matched_stop: null,
          }],
        }),
        "data: [DONE]\r\n\r\n",
      ].join(""))),
      [
        { type: "reasoning-start", id: "reasoning-0" },
        { type: "reasoning-delta", id: "reasoning-0", delta: "weighing it" },
        { type: "reasoning-end", id: "reasoning-0" },
        { type: "text-delta", delta: "hi there friend" },
        { type: "finish", finishReason: "stop" },
      ],
    );
  });

  it("treats null tool-call id, type, name, and arguments as absent", async () => {
    // Verbatim tool-call chunk shape from the Veryfront Cloud Moonshot gateway
    // (`kimi-k2.6`): only the opening fragment carries `id` and `function.name`;
    // every continuation fragment repeats them as `null`.
    assertEquals(
      await collectParts(streamFromText([
        data({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                id: "functions.list_events:0",
                index: 0,
                type: "function",
                function: { name: "list_events", arguments: '{"date":"' },
              }],
            },
            logprobs: null,
            finish_reason: null,
            matched_stop: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                id: null,
                index: 0,
                type: "function",
                function: { name: null, arguments: "2026-08" },
              }],
            },
            finish_reason: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                id: null,
                index: 0,
                type: null,
                function: { name: null, arguments: '-18"}' },
              }],
            },
            finish_reason: null,
          }],
        }),
        data({
          choices: [{
            index: 0,
            delta: { reasoning_content: null },
            logprobs: null,
            finish_reason: "tool_calls",
            matched_stop: 163586,
          }],
        }),
        "data: [DONE]\r\n\r\n",
      ].join(""))),
      [
        {
          type: "tool-input-start",
          id: "functions.list_events:0",
          toolName: "list_events",
        },
        { type: "tool-input-delta", id: "functions.list_events:0", delta: '{"date":"' },
        { type: "tool-input-delta", id: "functions.list_events:0", delta: "2026-08" },
        { type: "tool-input-delta", id: "functions.list_events:0", delta: '-18"}' },
        {
          type: "tool-call",
          toolCallId: "functions.list_events:0",
          toolName: "list_events",
          input: '{"date":"2026-08-18"}',
        },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
        },
      ],
    );
  });

  it("still rejects tool-call fields of a genuinely wrong type", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 42 }] } }],
        }))),
      ProviderRequestError,
      "tool call id was malformed",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: "call_1", function: { name: 7 } }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call function name was malformed",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_1",
                function: { name: "lookup", arguments: 5 },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call arguments delta was malformed",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: "call_1", type: "not_function" }] },
          }],
        }))),
      ProviderRequestError,
      "tool call type was not function",
    );
  });

  it("keeps tool-call identity and ordering guards intact when fields are null", async () => {
    // Null must behave exactly like an omitted field: it may not let a call
    // change identity, collide at another index, skip the id/name ordering
    // rule, or emit a tool call that never received an id, name, or arguments.
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: null,
                  type: null,
                  function: { name: null, arguments: null },
                }],
              },
            }],
          }),
          data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          "data: [DONE]\r\n\r\n",
        ].join(""))),
      ProviderRequestError,
      "tool call was incomplete",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_a",
                  function: { name: "lookup", arguments: "{}" },
                }],
              },
            }],
          }),
          data({
            choices: [{
              delta: {
                tool_calls: [{ index: 0, id: "call_b", function: { arguments: "" } }],
              },
            }],
          }),
        ].join(""))),
      ProviderRequestError,
      "tool call id changed while streaming",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: null,
                function: { name: null, arguments: "{}" },
              }],
            },
          }],
        }))),
      ProviderRequestError,
      "tool call arguments arrived before its id and name",
    );

    // A null fragment must not launder an id into a second index.
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_dup",
                  function: { name: "lookup", arguments: "{}" },
                }],
              },
            }],
          }),
          data({
            choices: [{
              delta: {
                tool_calls: [{ index: 1, id: null, function: { name: null } }],
              },
            }],
          }),
          data({
            choices: [{
              delta: {
                tool_calls: [{ index: 1, id: "call_dup", function: { name: "other" } }],
              },
            }],
          }),
        ].join(""))),
      ProviderRequestError,
      "tool call id was reused at another index",
    );
  });

  it("still rejects reasoning and role deltas of a genuinely wrong type", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{ delta: { reasoning_content: 42 } }],
        }))),
      ProviderRequestError,
      "reasoning delta was malformed",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{ delta: { reasoning_content: { text: "think" } } }],
        }))),
      ProviderRequestError,
      "reasoning delta was malformed",
    );

    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{ delta: { role: "user", content: "hi" } }],
        }))),
      ProviderRequestError,
      "choice delta role was not assistant",
    );
  });

  it("skips an Azure content-filter preamble that carries no choices or usage", async () => {
    // Verbatim opening frame from the Azure OpenAI deployment behind
    // veryfront-cloud (`gpt-5.4`, `gpt-5.5`): an informational content-filter
    // report arrives before any content, with an empty `choices` array and no
    // usage. It is not a protocol violation and must not fail the stream.
    assertEquals(
      await collectParts(streamFromText([
        data({
          choices: [],
          created: 0,
          id: "",
          model: "",
          object: "",
          prompt_filter_results: [{
            prompt_index: 0,
            content_filter_results: {
              hate: { filtered: false, severity: "safe" },
              jailbreak: { detected: false, filtered: false },
              self_harm: { filtered: false, severity: "safe" },
              sexual: { filtered: false, severity: "safe" },
              violence: { filtered: false, severity: "safe" },
            },
          }],
        }),
        data({ choices: [{ index: 0, delta: { role: "assistant", content: "Hi" } }] }),
        data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\r\n\r\n",
      ].join(""))),
      [
        { type: "text-delta", delta: "Hi" },
        { type: "finish", finishReason: "stop" },
      ],
    );
  });

  it("skips Azure content-filter annotation frames around the finish reason", async () => {
    // Frame shapes from the Azure OpenAI deployment behind veryfront-cloud
    // (`gpt-5.5`, observed on staging 2026-09-28; identifiers are synthetic):
    // after the finish chunk, Azure reports its output content-filter result for the streamed text as
    // a choice with no delta, a null finish reason, and no id or model. The
    // report is informational and must not fail an otherwise complete stream.
    const annotation = {
      choices: [{
        content_filter_offsets: { check_offset: 39, start_offset: 36, end_offset: 39 },
        content_filter_results: {
          hate: { filtered: false, severity: "safe" },
          protected_material_code: { detected: false, filtered: false },
          self_harm: { filtered: false, severity: "safe" },
          sexual: { filtered: false, severity: "safe" },
          violence: { filtered: false, severity: "safe" },
        },
        finish_reason: null,
        index: 0,
      }],
      created: 0,
      id: "",
      model: "",
      object: "",
    };
    const chunk = (choice: Record<string, unknown>) => ({
      choices: [{ content_filter_results: {}, index: 0, logprobs: null, ...choice }],
      created: 1790597867,
      id: "chatcmpl-azure-annotation-fixture",
      model: "gpt-5.5-2026-04-24",
      object: "chat.completion.chunk",
    });

    assertEquals(
      await collectParts(streamFromText([
        data(
          chunk({ delta: { content: "", refusal: null, role: "assistant" }, finish_reason: null }),
        ),
        data(annotation),
        data(chunk({ delta: { content: "Hi" }, finish_reason: null })),
        data(chunk({ delta: {}, finish_reason: "stop" })),
        data(annotation),
        data({
          choices: [],
          id: "chatcmpl-azure-annotation-fixture",
          usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
        }),
        "data: [DONE]\r\n\r\n",
      ].join(""))),
      [
        { type: "text-delta", delta: "Hi" },
        {
          type: "finish",
          finishReason: "stop",
          usage: { inputTokens: 8, outputTokens: 5, totalTokens: 13 },
        },
      ],
    );
  });

  it("still rejects a delta-free choice that is not a content-filter annotation", async () => {
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          data({ choices: [{ index: 0, finish_reason: null, logprobs: null }] }),
          "data: [DONE]\r\n\r\n",
        ].join(""))),
      ProviderRequestError,
      "choice data after its finish reason",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{
            index: 0,
            finish_reason: null,
            content_filter_results: {},
            delta: { content: 1 },
          }],
        }))),
      ProviderRequestError,
      "choice delta content had an invalid type",
    );
  });

  it("rejects structurally empty and unterminated successful streams", async () => {
    await assertRejects(
      () => collectParts(streamFromText(data({}))),
      ProviderRequestError,
      "event had neither choices nor usage",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText(data({
          choices: [{ delta: { content: "partial" } }],
        }))),
      ProviderRequestError,
      "stream ended before a finish reason",
    );
  });
});
