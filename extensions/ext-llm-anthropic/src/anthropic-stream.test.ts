import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  ProviderOutputTruncatedError,
  ProviderOverloadedError,
  ProviderRequestError,
  ProviderStreamProtocolError,
} from "veryfront/internal/provider/shared";
import {
  addAnthropicUsage,
  extractAnthropicUsage,
  MAX_ANTHROPIC_RETAINED_CONTENT_BYTES,
  MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS,
  streamAnthropicCompatibleParts,
} from "./anthropic-stream.ts";

type AnthropicStreamOptions = Parameters<typeof streamAnthropicCompatibleParts>[1];

const LONG_STREAM_DELTAS = 20_000;

function streamFromText(text: string): ReadableStream<Uint8Array> {
  return streamFromChunks([text], { close: true });
}

function streamFromChunks(
  chunks: string[],
  options: { close: boolean },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (options.close) {
        controller.close();
      }
    },
  });
}

function streamFromChunksWithCancelSpy(
  chunks: string[],
  options: { closeDelayMs?: number; onCancel: () => void; onClose?: () => void },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (options.closeDelayMs !== undefined) {
        closeTimer = setTimeout(() => {
          controller.close();
          options.onClose?.();
        }, options.closeDelayMs);
      }
    },
    cancel() {
      if (closeTimer) {
        clearTimeout(closeTimer);
      }
      options.onCancel();
    },
  });
}

function streamWithNeverSettlingCancel(text: string): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoded);
    },
    cancel() {
      return new Promise<void>(() => {});
    },
  });
}

async function collectParts(
  stream: ReadableStream<Uint8Array>,
  options?: AnthropicStreamOptions,
): Promise<unknown[]> {
  const parts: unknown[] = [];
  for await (const part of streamAnthropicCompatibleParts(stream, options)) {
    parts.push(part);
  }
  return parts;
}

async function collectFirstParts(
  stream: ReadableStream<Uint8Array>,
  count: number,
): Promise<unknown[]> {
  const parts: unknown[] = [];
  const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();
  try {
    for (let index = 0; index < count; index++) {
      const next = await nextWithTimeout(iterator, 500);
      if (next.done) {
        break;
      }
      parts.push(next.value);
    }
  } finally {
    await iterator.return?.();
  }
  return parts;
}

async function nextWithTimeout<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
): Promise<IteratorResult<T>> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<IteratorResult<T>>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`timed out after ${timeoutMs}ms waiting for stream part`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function promiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`timed out after ${timeoutMs}ms waiting for promise`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function waitForCondition(
  condition: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function data(payload: unknown): string {
  return `event: ${(payload as { type: string }).type}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
}

function utf8StringWithByteLength(byteLength: number): string {
  return `${"é".repeat(Math.floor(byteLength / 2))}${byteLength % 2 === 0 ? "" : "x"}`;
}

describe("ext-llm-anthropic/anthropic-stream", () => {
  it("sanitizes usage at the exported extraction boundary", () => {
    assertEquals(
      extractAnthropicUsage({
        usage: {
          input_tokens: Number.MAX_SAFE_INTEGER + 1,
          output_tokens: 2,
          cache_creation_input_tokens: 1.5,
          veryfront: {
            provider_cost_usd: Number.POSITIVE_INFINITY,
            cost_credits: 0.25,
          },
        },
      }),
      {
        outputTokens: 2,
        totalTokens: 2,
        costCredits: 0.25,
      },
    );
  });

  it("reports the one-hour cache-write share only when the provider reports it", () => {
    assertEquals(
      extractAnthropicUsage({
        usage: {
          input_tokens: 8,
          output_tokens: 2,
          cache_creation_input_tokens: 1000,
          cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
        },
      }),
      {
        inputTokens: 8,
        outputTokens: 2,
        totalTokens: 10,
        cacheCreationInputTokens: 1000,
        cacheCreation1hInputTokens: 600,
      },
    );

    for (const cacheCreation of [undefined, {}, { ephemeral_5m_input_tokens: 1000 }]) {
      const usage = extractAnthropicUsage({
        usage: {
          input_tokens: 8,
          output_tokens: 2,
          cache_creation_input_tokens: 1000,
          ...(cacheCreation === undefined ? {} : { cache_creation: cacheCreation }),
        },
      });
      assertEquals(usage?.cacheCreationInputTokens, 1000);
      assertEquals(usage !== undefined && "cacheCreation1hInputTokens" in usage, false);
    }
  });

  it("emits the one-hour share only beside a valid cache-write total, capped at it", () => {
    const extract = (total: unknown, share: unknown) =>
      extractAnthropicUsage({
        usage: {
          input_tokens: 8,
          output_tokens: 2,
          ...(total === undefined ? {} : { cache_creation_input_tokens: total }),
          cache_creation: { ephemeral_1h_input_tokens: share },
        },
      });

    for (const total of [1.5, -1, "1000", Number.MAX_SAFE_INTEGER + 1, undefined]) {
      const usage = extract(total, 1);
      assertEquals(usage !== undefined && "cacheCreationInputTokens" in usage, false);
      assertEquals(usage !== undefined && "cacheCreation1hInputTokens" in usage, false);
    }
    for (const share of [1.5, -1, "600"]) {
      const usage = extract(1000, share);
      assertEquals(usage?.cacheCreationInputTokens, 1000);
      assertEquals(usage !== undefined && "cacheCreation1hInputTokens" in usage, false);
    }
    assertEquals(extract(500, 600)?.cacheCreation1hInputTokens, 500);
  });

  it("drops an aggregated one-hour share that has no cache-write total", () => {
    const usage = addAnthropicUsage(
      { inputTokens: 1 },
      { inputTokens: 2, cacheCreation1hInputTokens: 5 },
    );
    assertEquals(usage !== undefined && "cacheCreation1hInputTokens" in usage, false);
  });

  it("reads gateway amounts sent as decimal strings at the extraction boundary", () => {
    assertEquals(
      extractAnthropicUsage({
        usage: {
          input_tokens: 8,
          output_tokens: 2,
          veryfront: {
            provider_cost_usd: "0.0010000000",
            veryfront_billed_usd: "0.1000000000",
            cost_credits: "1.0000000000",
            cost_source: "gateway",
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

  it("rejects invalid trailing-usage timers without locking the body", async () => {
    for (const invalidTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const stream = streamFromText("");
      await assertRejects(
        () =>
          collectParts(stream, {
            clientToolUseTrailingUsageGraceMs: invalidTimeout,
          }),
        RangeError,
      );
      assertEquals(stream.locked, false);
    }
  });

  it("adds continuation usage without emitting unsafe or non-finite totals", () => {
    assertEquals(
      addAnthropicUsage(
        {
          inputTokens: 8,
          outputTokens: 2,
          totalTokens: 10,
          cacheReadInputTokens: 4,
          providerCostUsd: 1.25,
          costUsd: 2,
        },
        {
          inputTokens: 9,
          outputTokens: 3,
          totalTokens: 12,
          cacheReadInputTokens: 6,
          providerCostUsd: 0.75,
          costUsd: 3,
        },
      ),
      {
        inputTokens: 17,
        outputTokens: 5,
        totalTokens: 22,
        cacheReadInputTokens: 10,
        cachedInputTokens: 10,
        costUsd: 5,
        providerCostUsd: 2,
      },
    );

    assertEquals(
      addAnthropicUsage(
        {
          inputTokens: Number.MAX_SAFE_INTEGER,
          totalTokens: Number.MAX_SAFE_INTEGER,
          providerCostUsd: Number.MAX_VALUE,
        },
        {
          inputTokens: 1,
          totalTokens: 1,
          providerCostUsd: Number.MAX_VALUE,
        },
      ),
      undefined,
    );
    assertEquals(
      addAnthropicUsage(undefined, {
        inputTokens: Number.POSITIVE_INFINITY,
        providerCostUsd: Number.NaN,
      }),
      undefined,
    );
  });

  it("adds the one-hour cache-write share across continuations without inventing one", () => {
    assertEquals(
      addAnthropicUsage(
        { inputTokens: 8, cacheCreationInputTokens: 1000, cacheCreation1hInputTokens: 600 },
        { inputTokens: 9, cacheCreationInputTokens: 500, cacheCreation1hInputTokens: 500 },
      ),
      {
        inputTokens: 17,
        totalTokens: 17,
        cacheCreationInputTokens: 1500,
        cacheCreation1hInputTokens: 1100,
      },
    );
    const withoutShare = addAnthropicUsage(
      { inputTokens: 8, cacheCreationInputTokens: 1000 },
      { inputTokens: 9, cacheCreationInputTokens: 500 },
    );
    assertEquals(withoutShare?.cacheCreationInputTokens, 1500);
    assertEquals(withoutShare !== undefined && "cacheCreation1hInputTokens" in withoutShare, false);
  });

  it("carries the one-hour cache-write share from message_start into the finish usage", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 8,
            cache_creation_input_tokens: 1000,
            cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
          },
        },
      }),
      data({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      data({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: {
        inputTokens: 8,
        outputTokens: 5,
        totalTokens: 13,
        cacheCreationInputTokens: 1000,
        cacheCreation1hInputTokens: 600,
      },
    });
  });

  it("preserves thinking, text, tool-call assembly, usage, and finish events", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 8,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
          },
        },
      }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "Think" },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: " more" },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"id":1' },
      }),
      data({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: ',"next":true}' },
      }),
      data({ type: "content_block_stop", index: 1 }),
      data({
        type: "content_block_start",
        index: 2,
        content_block: { type: "text", text: "" },
      }),
      data({
        type: "content_block_delta",
        index: 2,
        delta: { type: "text_delta", text: "Done." },
      }),
      data({ type: "content_block_stop", index: 2 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 5 },
      }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    assertEquals(parts, [
      { type: "reasoning-start", id: "thinking-0" },
      { type: "reasoning-delta", id: "thinking-0", delta: "Think" },
      { type: "reasoning-delta", id: "thinking-0", delta: " more" },
      { type: "reasoning-end", id: "thinking-0" },
      { type: "tool-input-start", id: "toolu_1", toolName: "lookup" },
      { type: "tool-input-delta", id: "toolu_1", delta: '{"id":1' },
      { type: "tool-input-delta", id: "toolu_1", delta: ',"next":true}' },
      {
        type: "tool-call",
        toolCallId: "toolu_1",
        toolName: "lookup",
        input: '{"id":1,"next":true}',
      },
      { type: "text-delta", delta: "Done." },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: 8,
          outputTokens: 5,
          totalTokens: 13,
          cacheCreationInputTokens: 2,
          cacheReadInputTokens: 3,
          cachedInputTokens: 3,
        },
      },
    ]);
  });

  it("accepts exactly 1 MiB of partial_json then rejects the next byte and cancels", async () => {
    let cancelCount = 0;
    const exactBoundaryPartialJson = "é".repeat(524_288);
    const stream = streamFromChunksWithCancelSpy([
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_oversized", name: "bash" },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: exactBoundaryPartialJson },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "x" },
        }),
      ].join(""),
    ], { onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    assertEquals(await iterator.next(), {
      done: false,
      value: { type: "tool-input-start", id: "toolu_oversized", toolName: "bash" },
    });
    assertEquals(await iterator.next(), {
      done: false,
      value: {
        type: "tool-input-delta",
        id: "toolu_oversized",
        delta: exactBoundaryPartialJson,
      },
    });
    await assertRejects(
      () => iterator.next(),
      RangeError,
      "partial_json exceeded 1048576 UTF-8 bytes",
    );
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("rejects more than 4096 empty partial_json deltas and cancels the provider body", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_many_deltas", name: "bash" },
        }),
        ...Array.from({ length: 4_097 }, () =>
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: "" },
          })),
      ].join(""),
    ], { onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    assertEquals((await iterator.next()).done, false);
    for (let index = 0; index < 4_096; index++) {
      assertEquals((await iterator.next()).done, false);
    }
    await assertRejects(
      () => iterator.next(),
      RangeError,
      "partial_json exceeded 4096 empty fragments",
    );
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  // Fine-grained streaming emits dozens of deltas per second, so a per-delta
  // count limit is a wall-clock limit in disguise (4,096 tool-input deltas is
  // about 110 seconds of Claude streaming). Long streams must be bounded by
  // bytes only.
  it("accepts a tool input split into 20,000 non-empty partial_json deltas", async () => {
    const fragments = Array.from(
      { length: LONG_STREAM_DELTAS },
      (_, index) => index === 0 ? '{"content":"' : index === LONG_STREAM_DELTAS - 1 ? '"}' : "x",
    );
    const parts = await collectParts(streamFromText([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_long", name: "save_snapshot", input: {} },
      }),
      ...fragments.map((partial_json) =>
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json },
        })
      ),
      data({ type: "content_block_stop", index: 0 }),
      data({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    const toolCall = parts.find((part) => (part as { type?: string }).type === "tool-call") as {
      input: string;
    } | undefined;
    assertEquals(toolCall?.input, fragments.join(""));
    assertEquals(
      parts.filter((part) => (part as { type?: string }).type === "tool-input-delta").length,
      LONG_STREAM_DELTAS,
    );
  });

  it("accepts text and thinking streams of 20,000 small deltas", async () => {
    const parts = await collectParts(streamFromText([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
      ...Array.from({ length: LONG_STREAM_DELTAS }, () =>
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "t" },
        })),
      data({
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      }),
      ...Array.from({ length: LONG_STREAM_DELTAS }, () =>
        data({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "x" },
        })),
      data({ type: "content_block_stop", index: 1 }),
      data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      "data: [DONE]\r\n\r\n",
    ].join("")));

    const count = (type: string) =>
      parts.filter((part) => (part as { type?: string }).type === type).length;
    assertEquals(count("text-delta"), LONG_STREAM_DELTAS);
    assertEquals(count("reasoning-delta"), LONG_STREAM_DELTAS);
    assertEquals(
      (parts.at(-1) as { type?: string }).type,
      "finish",
    );
  });

  it("still caps structural content blocks by count", async () => {
    const events = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      ...Array.from({ length: MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS + 1 }, (_, index) =>
        data({
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        })),
    ];

    await assertRejects(
      () => collectParts(streamFromText(events.join(""))),
      ProviderRequestError,
      `retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS} items (content block)`,
    );
  });

  it("bounds retained content across a flood of empty text deltas", async () => {
    const events = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      ...Array.from(
        { length: MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS + 1 },
        () =>
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "" },
          }),
      ),
    ];

    const error = await assertRejects(
      () => collectParts(streamFromText(events.join(""))),
      ProviderRequestError,
      `retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS} empty fragments`,
    );
    // The fixed diagnostic stays reachable as the wrapper's cause.
    assertInstanceOf(error, ProviderRequestError);
    assertInstanceOf(error.cause, RangeError);
    assertEquals(
      error.cause.message,
      `Anthropic retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS} empty fragments (text delta)`,
    );
  });

  it("accepts the exact aggregate UTF-8 byte limit and rejects limit plus one", async () => {
    const contentBlock = { type: "text", text: "" };
    const initialBytes = new TextEncoder().encode(JSON.stringify(contentBlock)).byteLength;
    const remainingBytes = MAX_ANTHROPIC_RETAINED_CONTENT_BYTES - initialBytes;
    const quarter = Math.floor(remainingBytes / 4);
    const chunkBytes = [quarter, quarter, quarter, remainingBytes - quarter * 3];
    const lifecycle = (lastChunkExtraBytes: number) =>
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({ type: "content_block_start", index: 0, content_block: contentBlock }),
        ...chunkBytes.map((byteLength, index) =>
          data({
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: utf8StringWithByteLength(
                byteLength + (index === chunkBytes.length - 1 ? lastChunkExtraBytes : 0),
              ),
            },
          })
        ),
        data({ type: "content_block_stop", index: 0 }),
        data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        data({ type: "message_stop" }),
      ].join("");

    const exactParts = await collectParts(streamFromText(lifecycle(0)));
    assertEquals(exactParts.at(-1), {
      type: "finish",
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: { inputTokens: 1, totalTokens: 1 },
    });

    await assertRejects(
      () => collectParts(streamFromText(lifecycle(1))),
      ProviderRequestError,
      `retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_BYTES} UTF-8 bytes`,
    );
  });

  it("caps an unterminated SSE remainder and cancels the provider body", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      "x".repeat(8_388_609),
    ], { onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    await assertRejects(
      () => iterator.next(),
      RangeError,
      "SSE remainder exceeded 8388608 bytes",
    );
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("caps a complete SSE event across individually bounded lines and cancels", async () => {
    let cancelCount = 0;
    const boundedLine = `:${"x".repeat(4_200_000)}\n`;
    const stream = streamFromChunksWithCancelSpy([
      `${boundedLine}${boundedLine}\n`,
    ], { onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    await assertRejects(
      () => iterator.next(),
      RangeError,
      "SSE event exceeded 8388608 bytes",
    );
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("rejects invalid UTF-8 and malformed JSON as contextual stream failures", async () => {
    let invalidUtf8CancelCount = 0;
    const invalidUtf8 = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new Uint8Array([
            ...new TextEncoder().encode("data: "),
            0xc3,
            0x28,
            0x0a,
            0x0a,
          ]),
        );
      },
      cancel() {
        invalidUtf8CancelCount++;
      },
    });
    await assertRejects(
      () => collectParts(invalidUtf8),
      ProviderRequestError,
      "SSE event was not valid UTF-8",
    );
    assertEquals(invalidUtf8CancelCount, 1);
    assertEquals(invalidUtf8.locked, false);

    let malformedJsonCancelCount = 0;
    const malformedJson = streamFromChunksWithCancelSpy(
      ['data: {"type":\n\n'],
      { onCancel: () => malformedJsonCancelCount++ },
    );
    await assertRejects(
      () => collectParts(malformedJson),
      ProviderRequestError,
      "SSE event contained malformed JSON",
    );
    assertEquals(malformedJsonCancelCount, 1);
    assertEquals(malformedJson.locked, false);
  });

  it("fails closed on unknown typed stream events", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      data({
        type: "message_start",
        message: { usage: { input_tokens: 1 } },
      }) + data({ type: "future_actionable_event" }),
    ], { onCancel: () => cancelCount++ });

    await assertRejects(
      () => collectParts(stream),
      ProviderRequestError,
      "unsupported event type",
    );
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("surfaces HTTP-200 SSE error events as typed failures and cancels", async () => {
    let cancelCount = 0;
    const privateProviderMessage = "private upstream diagnostic";
    const stream = streamFromChunksWithCancelSpy([
      data({
        type: "error",
        error: { type: "overloaded_error", message: privateProviderMessage },
      }),
    ], { onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    const error = await assertRejects(
      () => iterator.next(),
      ProviderOverloadedError,
      "provider overloaded",
    );
    if (!(error instanceof ProviderOverloadedError)) {
      throw new Error("Expected a ProviderOverloadedError");
    }
    assertEquals(error.message.includes(privateProviderMessage), false);
    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("cancels the provider body when the consumer returns early", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "partial" },
      }),
    ], { closeDelayMs: 600, onCancel: () => cancelCount++ });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    assertEquals(await iterator.next(), {
      done: false,
      value: { type: "text-delta", delta: "partial" },
    });
    await iterator.return?.();

    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
  });

  it("preserves Veryfront gateway billing metadata from usage envelopes", async () => {
    const parts = await collectParts(streamFromText([
      data({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 8,
            cache_read_input_tokens: 3,
          },
        },
      }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Done." },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: {
          output_tokens: 5,
          veryfront: {
            billable_input_tokens: 8,
            billable_output_tokens: 5,
            provider_input_cost_usd: 0.0004,
            provider_output_cost_usd: 0.0006,
            provider_cost_usd: 0.001,
            cost_credits: "1.25",
            veryfront_input_charge_usd: 0.001,
            veryfront_output_charge_usd: 0.0015,
            veryfront_charge_usd: 0.0025,
            cost_source: "gateway",
            billing_mode: "deferred",
            usage_capture_status: "complete",
          },
        },
      }),
      data({ type: "message_stop" }),
    ].join("")));

    assertEquals(parts, [
      { type: "text-delta", delta: "Done." },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: 8,
          outputTokens: 5,
          totalTokens: 13,
          cacheReadInputTokens: 3,
          cachedInputTokens: 3,
          billableInputTokens: 8,
          billableOutputTokens: 5,
          costSource: "gateway",
          costCredits: 1.25,
          billingMode: "deferred",
          usageCaptureStatus: "complete",
        },
      },
    ]);
  });

  it("emits zero-length reasoning blocks for redacted thinking", async () => {
    const parts = await collectParts(streamFromText([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "redacted_thinking", data: "encrypted" },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
      }),
      data({ type: "message_stop" }),
    ].join("")));

    assertEquals(parts, [
      { type: "reasoning-start", id: "thinking-0" },
      { type: "reasoning-end", id: "thinking-0", redactedData: "encrypted" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: 1, totalTokens: 1 },
      },
    ]);
  });

  it("fully processes a trailing terminal event without a final delimiter", async () => {
    const terminal = { type: "message_stop" };
    const parts = await collectParts(streamFromText([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "tail" },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 1 },
      }),
      `event: ${terminal.type}\r\ndata: ${JSON.stringify(terminal)}`,
    ].join("")));

    assertEquals(parts, [
      { type: "text-delta", delta: "tail" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]);
  });

  it("recognizes bare-CR SSE framing before the provider closes the stream", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        controller.enqueue(encoder.encode([
          'event: message_start\rdata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\r\r',
          'event: content_block_start\rdata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Hello"}}\r\r',
        ].join("")));
      },
    });
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();
    let settledBeforeFallback = false;
    const nextPart = iterator.next().then((part) => {
      settledBeforeFallback = true;
      return part;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const parsedBeforeFallback = settledBeforeFallback;
    controller.enqueue(encoder.encode("\n"));
    controller.close();

    assertEquals(await nextPart, {
      done: false,
      value: { type: "text-delta", delta: "Hello" },
    });
    assertEquals(parsedBeforeFallback, true);
    await assertRejects(
      () => iterator.next(),
      ProviderRequestError,
      "unfinished content blocks",
    );
  });

  it("rejects structurally empty, unterminated, and malformed tool streams", async () => {
    await assertRejects(
      () => collectParts(streamFromText(data({ type: "ping" }))),
      ProviderRequestError,
      "stream contained no provider envelope",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "partial" },
          }),
          data({ type: "content_block_stop", index: 0 }),
        ].join(""))),
      ProviderRequestError,
      "stream ended before a stop reason",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_bad", name: "lookup", input: {} },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"id":' },
          }),
          data({ type: "content_block_stop", index: 0 }),
        ].join(""))),
      ProviderRequestError,
      "tool call arguments were not valid JSON object text",
    );
    await assertRejects(
      () => collectParts(streamFromText(data({ type: "message_stop" }))),
      ProviderRequestError,
      "message_stop was out of sequence",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "first" },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "second" },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
          data({ type: "message_stop" }),
        ].join(""))),
      ProviderRequestError,
      "content block index was reused",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "done" },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
          "data: [DONE]\r\n\r\n",
          "data: [DONE]\r\n\r\n",
        ].join(""))),
      ProviderRequestError,
      "terminal marker was out of sequence",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "web_search_tool_result",
              content: [],
            },
          }),
        ].join(""))),
      ProviderRequestError,
      "web-search result block was malformed",
    );
    await assertRejects(
      () =>
        collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: 42 },
          }),
        ].join(""))),
      ProviderRequestError,
      "signature delta was malformed",
    );
  });

  it("classifies Vertex max_tokens with an open tool block without dispatching it", async () => {
    for (const partialJson of ['{"text":"truncated', '{"text":"complete"}']) {
      for (const usageFirst of [false, true]) {
        const parts: unknown[] = [];
        const stream = streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_cut", name: "store_text", input: {} },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: partialJson },
          }),
          ...(usageFirst
            ? [data({ type: "message_delta", delta: {}, usage: { output_tokens: 8 } })]
            : []),
          // Vertex omits content_block_stop when the tool exceeds max_tokens.
          data({ type: "message_delta", delta: { stop_reason: "max_tokens" } }),
          data({ type: "message_stop" }),
        ].join(""));
        await assertRejects(async () => {
          for await (const part of streamAnthropicCompatibleParts(stream)) parts.push(part);
        }, ProviderOutputTruncatedError);
        assertEquals(parts.some((part) => (part as { type?: string }).type === "tool-call"), false);
        assertEquals(stream.locked, false);
      }
    }
  });

  it("does not dispatch an open tool after usage without a truncation stop reason", async () => {
    for (const stopReason of [undefined, "end_turn"]) {
      const parts: unknown[] = [];
      const stream = streamFromText([
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_open", name: "store_text", input: {} },
        }),
        data({ type: "message_delta", delta: {}, usage: { output_tokens: 8 } }),
        ...(stopReason
          ? [data({ type: "message_delta", delta: { stop_reason: stopReason } })]
          : []),
        data({ type: "message_stop" }),
      ].join(""));
      await assertRejects(async () => {
        for await (const part of streamAnthropicCompatibleParts(stream)) parts.push(part);
      }, ProviderStreamProtocolError);
      assertEquals(parts.some((part) => (part as { type?: string }).type === "tool-call"), false);
      assertEquals(stream.locked, false);
    }
  });

  it("rejects tool content after an open-tool usage delta without dispatching", async () => {
    for (
      const lateEvent of [
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: " " },
        },
      ]
    ) {
      const parts: unknown[] = [];
      const stream = streamFromText([
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_late", name: "store_text", input: {} },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"text":"complete"}' },
        }),
        data({ type: "message_delta", delta: {}, usage: { output_tokens: 8 } }),
        data(lateEvent),
        ...(lateEvent.type === "content_block_delta"
          ? [data({ type: "content_block_stop", index: 0 })]
          : []),
        data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        data({ type: "message_stop" }),
      ].join(""));
      await assertRejects(async () => {
        for await (const part of streamAnthropicCompatibleParts(stream)) parts.push(part);
      }, ProviderStreamProtocolError);
      assertEquals(parts.some((part) => (part as { type?: string }).type === "tool-call"), false);
      assertEquals(stream.locked, false);
    }
  });

  it("preserves typed provider errors after an open-tool usage delta", async () => {
    const parts: unknown[] = [];
    const stream = streamFromText([
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_error", name: "store_text", input: {} },
      }),
      data({ type: "message_delta", delta: {}, usage: { output_tokens: 8 } }),
      data({
        type: "error",
        error: { type: "overloaded_error", message: "private upstream diagnostic" },
      }),
    ].join(""));
    const error = await assertRejects(async () => {
      for await (const part of streamAnthropicCompatibleParts(stream)) parts.push(part);
    }, ProviderOverloadedError);
    assertInstanceOf(error, ProviderOverloadedError);
    assertEquals(error.message.includes("private upstream diagnostic"), false);
    assertEquals(parts.some((part) => (part as { type?: string }).type === "tool-call"), false);
    assertEquals(stream.locked, false);
  });

  it("classifies a max_tokens-truncated tool_use as a provider output truncation", async () => {
    const truncatedToolStream = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_x", name: "create_file", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"path":"/inbox/mail-1.json","content":"<html>truncated',
        },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
        usage: { output_tokens: 4096 },
      }),
      data({ type: "message_stop" }),
    ].join("");

    const error = await assertRejects(
      () => collectParts(streamFromText(truncatedToolStream)),
      ProviderOutputTruncatedError,
      "provider output truncated at the max output token limit",
    );
    assertInstanceOf(error, ProviderOutputTruncatedError);
    assertEquals(error.retryable, false);
    assertEquals(
      error.message.includes("tool call arguments were not valid JSON object text"),
      false,
    );
  });

  // Codex P2 on veryfront-code#4516: a usage-only message_delta carries no
  // stop_reason, and deciding there would classify the truncation as a
  // malformed stream before the delta that actually says max_tokens.
  it("waits for a stop reason when a usage-only delta arrives first", async () => {
    const lateStopReasonStream = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_z", name: "create_file", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"path":"/inbox/mail-2.json","content":"<html>trunc',
        },
      }),
      data({ type: "content_block_stop", index: 0 }),
      // Usage only -- no stop_reason yet.
      data({ type: "message_delta", delta: {}, usage: { output_tokens: 2048 } }),
      data({
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
        usage: { output_tokens: 4096 },
      }),
      data({ type: "message_stop" }),
    ].join("");

    const error = await assertRejects(
      () => collectParts(streamFromText(lateStopReasonStream)),
      ProviderOutputTruncatedError,
      "provider output truncated at the max output token limit",
    );
    assertInstanceOf(error, ProviderOutputTruncatedError);
  });

  it("still reports a malformed tool stream when the stop reason is not max_tokens", async () => {
    const malformedToolStream = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_y", name: "create_file", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      data({ type: "message_stop" }),
    ].join("");

    await assertRejects(
      () => collectParts(streamFromText(malformedToolStream)),
      ProviderStreamProtocolError,
      "tool call arguments were not valid JSON object text",
    );
  });

  it("yields no tool call after a deferred tool input failure", async () => {
    const mixedToolStream = [
      data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_truncated", name: "create_file", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"path":"/inbox/mail-1.json","content":',
        },
      }),
      data({ type: "content_block_stop", index: 0 }),
      data({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_complete", name: "bash", input: {} },
      }),
      data({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
      }),
      data({ type: "content_block_stop", index: 1 }),
      data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      data({ type: "message_stop" }),
    ].join("");

    const parts: unknown[] = [];
    await assertRejects(
      async () => {
        for await (const part of streamAnthropicCompatibleParts(streamFromText(mixedToolStream))) {
          parts.push(part);
        }
      },
      ProviderRequestError,
      "tool call arguments were not valid JSON object text",
    );

    // Deferring the failure must not let a later, well-formed tool call reach
    // the caller: the turn throws either way, and a dispatched tool call from
    // a failed turn would be a side effect the pre-deferral parser never had.
    assertEquals(
      parts.some((part) => (part as { type?: string }).type === "tool-call"),
      false,
    );
    // Streaming progress parts (`tool-input-start` / `tool-input-delta`) still
    // flow, as they do for any tool block; only the dispatchable `tool-call`
    // part is withheld.
    assertEquals(
      parts.every((part) =>
        (part as { type?: string }).type === "tool-input-start" ||
        (part as { type?: string }).type === "tool-input-delta"
      ),
      true,
    );
  });

  it("classifies a truncation resolved from a buffered trailing message_delta", async () => {
    // The `message_delta` handler refuses to run while a content block is open,
    // so the only way a deferred failure survives to `validateCompletion()` is
    // the client tool-use read timeout: the trailing event is still in the SSE
    // buffer and `mergeTrailingBufferUsage()` applies it first.
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_done", name: "bash", input: {} },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
        }),
        data({ type: "content_block_stop", index: 0 }),
        data({
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_cut", name: "create_file", input: {} },
        }),
        data({
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"path":"/inbox/mail-1.json","c' },
        }),
        data({ type: "content_block_stop", index: 1 }),
        // Deliberately unterminated: only the trailing-buffer flush sees it.
        `event: message_delta\r\ndata: ${
          JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "max_tokens" },
            usage: { output_tokens: 4096 },
          })
        }`,
      ].join(""),
    ], {
      closeDelayMs: 600,
      onCancel: () => cancelCount++,
    });

    await assertRejects(
      () =>
        collectParts(stream, {
          clientToolUseTrailingUsageGraceMs: 5,
          allowPostTerminalUsage: true,
        }),
      ProviderOutputTruncatedError,
      "provider output truncated at the max output token limit",
    );

    await waitForCondition(() => cancelCount === 1 && !stream.locked, 500);
    assertEquals(stream.locked, false);
  });

  it("accepts a complete empty assistant stream", async () => {
    for (
      const terminal of [
        data({ type: "message_stop" }),
        "data: [DONE]\r\n\r\n",
      ]
    ) {
      assertEquals(
        await collectParts(streamFromText([
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
          terminal,
        ].join(""))),
        [{
          type: "finish",
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: { inputTokens: 1, totalTokens: 1 },
        }],
      );
    }
  });

  it("does not finish a client-tool stream while a later content block is unfinished", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
        }),
        data({ type: "content_block_stop", index: 0 }),
        data({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "unfinished" },
        }),
      ].join(""),
    ], {
      closeDelayMs: 30,
      onCancel: () => cancelCount++,
    });

    await assertRejects(
      () =>
        collectParts(stream, {
          clientToolUseTrailingUsageGraceMs: 5,
        }),
      ProviderRequestError,
      "unfinished content blocks",
    );
    assertEquals(cancelCount, 0);
  });

  it("does not await a hostile provider body cancellation forever", async () => {
    const stream = streamWithNeverSettlingCancel(
      data({
        type: "message_start",
        message: { usage: { input_tokens: 1 } },
      }) + data({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "partial" },
      }),
    );
    const iterator = streamAnthropicCompatibleParts(stream)[Symbol.asyncIterator]();

    assertEquals(await iterator.next(), {
      done: false,
      value: { type: "text-delta", delta: "partial" },
    });
    assertEquals(
      await promiseWithTimeout(
        iterator.return?.() ?? Promise.resolve({ done: true, value: undefined }),
        100,
      ),
      { done: true, value: undefined },
    );
    assertEquals(stream.locked, false);
  });

  it("preserves gateway billing metadata appended after a client tool-use step", async () => {
    const parts = await collectParts(
      streamFromChunks([
        [
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 4 },
          }),
          data({ type: "message_stop" }),
        ].join(""),
        data({
          type: "message_delta",
          delta: {},
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            veryfront: {
              billable_input_tokens: 10,
              billable_output_tokens: 4,
              provider_cost_usd: 0.001,
              veryfront_charge_usd: 0.0025,
              veryfront_billed_usd: 0.1,
              cost_credits: 1,
              cost_source: "gateway",
              usage_capture_status: "complete",
            },
          },
        }),
      ], { close: true }),
      { allowPostTerminalUsage: true },
    );

    assertEquals(parts, [
      { type: "tool-input-start", id: "toolu_1", toolName: "bash" },
      { type: "tool-input-delta", id: "toolu_1", delta: '{"command":"pwd"}' },
      {
        type: "tool-call",
        toolCallId: "toolu_1",
        toolName: "bash",
        input: '{"command":"pwd"}',
      },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          totalTokens: 14,
          billableInputTokens: 10,
          billableOutputTokens: 4,
          costCredits: 1,
          costSource: "gateway",
          usageCaptureStatus: "complete",
        },
      },
    ]);
  });

  it("drains the gateway billing metadata close after a client tool-use step", async () => {
    let cancelCount = 0;
    const parts = await collectParts(
      streamFromChunksWithCancelSpy([
        [
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 4 },
          }),
          data({ type: "message_stop" }),
        ].join(""),
        data({
          type: "message_delta",
          delta: {},
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            veryfront: {
              billable_input_tokens: 10,
              billable_output_tokens: 4,
              cost_source: "gateway",
              usage_capture_status: "complete",
            },
          },
        }),
      ], { closeDelayMs: 5, onCancel: () => cancelCount++ }),
      {
        allowPostTerminalUsage: true,
      },
    );

    assertEquals(cancelCount, 0);
    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
        billableInputTokens: 10,
        billableOutputTokens: 4,
        costSource: "gateway",
        usageCaptureStatus: "complete",
      },
    });
  });

  it("can finish a client tool-use step without canceling a delayed gateway tail", async () => {
    let cancelCount = 0;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const parts = await collectParts(
      streamFromChunksWithCancelSpy([
        [
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 4 },
          }),
          data({ type: "message_stop" }),
        ].join(""),
      ], {
        closeDelayMs: 150,
        onCancel: () => {
          cancelCount++;
          resolveClosed();
        },
        onClose: resolveClosed,
      }),
      {
        clientToolUseTrailingUsageTimeoutMode: "drain",
        allowPostTerminalUsage: true,
      },
    );

    await closed;

    assertEquals(cancelCount, 0);
    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: {
        inputTokens: 1,
        outputTokens: 4,
        totalTokens: 5,
      },
    });
  });

  it("cancels and releases a gateway tail after the drain deadline", async () => {
    let cancelCount = 0;
    const stream = streamFromChunksWithCancelSpy([
      [
        data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
        data({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
        }),
        data({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
        }),
        data({ type: "content_block_stop", index: 0 }),
        data({
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 4 },
        }),
        data({ type: "message_stop" }),
      ].join(""),
    ], {
      closeDelayMs: 600,
      onCancel: () => cancelCount++,
    });

    const parts = await collectParts(stream, {
      clientToolUseTrailingUsageGraceMs: 5,
      clientToolUseTrailingUsageTimeoutMode: "drain",
      clientToolUseTrailingUsageDrainTimeoutMs: 20,
      allowPostTerminalUsage: true,
    });

    await waitForCondition(() => cancelCount === 1 && !stream.locked, 500);

    assertEquals(cancelCount, 1);
    assertEquals(stream.locked, false);
    assertEquals(parts.at(-1), {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: {
        inputTokens: 1,
        outputTokens: 4,
        totalTokens: 5,
      },
    });
  });

  it("finishes a client tool-use step when trailing metadata never arrives", async () => {
    const parts = await collectFirstParts(
      streamFromChunks(
        [[
          data({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
          data({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
          }),
          data({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"command":"pwd"}' },
          }),
          data({ type: "content_block_stop", index: 0 }),
          data({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 4 },
          }),
          data({ type: "message_stop" }),
        ].join("")],
        { close: false },
      ),
      4,
    );

    assertEquals(parts, [
      { type: "tool-input-start", id: "toolu_1", toolName: "bash" },
      { type: "tool-input-delta", id: "toolu_1", delta: '{"command":"pwd"}' },
      {
        type: "tool-call",
        toolCallId: "toolu_1",
        toolName: "bash",
        input: '{"command":"pwd"}',
      },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: 1,
          outputTokens: 4,
          totalTokens: 5,
        },
      },
    ]);
  });
});

it("preserves consumer errors when closing event iterators throws", async () => {
  let canceled = false;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"type":"message_start","message":{}}\n\n' +
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"hello"}}\n\n',
      ));
    },
    cancel() {
      canceled = true;
    },
  });
  const iterator = streamAnthropicCompatibleParts(source)[Symbol.asyncIterator]();
  await iterator.next();
  const prototype = Object.getPrototypeOf([][Symbol.iterator]());
  const originalReturn = Object.getOwnPropertyDescriptor(prototype, "return");
  const injected = new Error("consumer failure");
  const closing = new Error("iterator cleanup failure");
  let actual: unknown;
  Object.defineProperty(prototype, "return", {
    configurable: true,
    value() {
      throw closing;
    },
  });
  try {
    try {
      await iterator.throw!(injected);
    } catch (error) {
      actual = error;
    }
  } finally {
    if (originalReturn) Object.defineProperty(prototype, "return", originalReturn);
    else Reflect.deleteProperty(prototype, "return");
  }
  assertStrictEquals(actual, injected);
  assertEquals(canceled, true);
  assertEquals(source.locked, false);
});
