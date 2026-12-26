import { assertEquals, assertInstanceOf } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { runWithProviderRequestObserver } from "#veryfront/provider/runtime-loader/provider-request-observer.ts";
import { ProviderQuotaError, ProviderRateLimitError } from "veryfront/internal/provider/shared";
import {
  createOpenAIResponsesRuntime,
  MAX_OPENAI_RESPONSES_RATE_LIMIT_REPLAYS,
  OPENAI_RESPONSES_RATE_LIMIT_WAIT_BUDGET_MS,
} from "./openai-provider.ts";
import { parseOpenAIRetryHintMs } from "./openai-responses-stream.ts";

const prompt = [{ role: "user", content: [{ type: "text", text: "Hi" }] }] as const;
const success = [
  { type: "response.output_item.added", item: { id: "m", type: "message" } },
  { type: "response.output_text.delta", item_id: "m", delta: "ok" },
  {
    type: "response.output_item.done",
    item: {
      id: "m",
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    },
  },
  { type: "response.completed", response: { status: "completed" } },
];

/** An in-stream rate limit, sent after the provider accepted the request with HTTP 200. */
function rateLimited(message = "Rate limit is exceeded.") {
  return { type: "error", error: { code: "rate_limit_exceeded", message } };
}

function response(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

type Outcome = { parts: unknown[]; error?: unknown; delays: number[] };

/**
 * Drain one model call under fake timers, firing each backoff timer as soon as
 * the runtime arms it, and record the delays the runtime announced.
 */
async function drive(fetchImpl: () => Promise<Response>): Promise<Outcome> {
  const time = new FakeTime();
  const original = Object.getOwnPropertyDescriptor(performance, "now");
  Object.defineProperty(performance, "now", { configurable: true, value: () => Date.now() });
  try {
    const delays: number[] = [];
    const parts: unknown[] = [];
    let settled = false;
    let failure: unknown;
    const run = runWithProviderRequestObserver(
      { onRetry: (event) => void delays.push(event.delayMs) },
      async () => {
        const runtime = createOpenAIResponsesRuntime({ apiKey: "k", fetch: fetchImpl }, "model");
        const result = await runtime.doStream({ prompt: [...prompt] });
        for await (const part of result.stream) parts.push(part);
      },
    ).catch((error) => {
      failure = error;
    }).finally(() => {
      settled = true;
    });
    for (let step = 0; !settled && step < 1_000; step++) {
      await time.runMicrotasks();
      if (!settled && !(await time.nextAsync())) await time.tickAsync(1);
    }
    await run;
    return { parts, delays, ...(failure === undefined ? {} : { error: failure }) };
  } finally {
    if (original) Object.defineProperty(performance, "now", original);
    else Reflect.deleteProperty(performance, "now");
    time.restore();
  }
}

function finished(parts: unknown[]): boolean {
  return parts.some((part) => (part as { type: string }).type === "finish");
}

describe("OpenAI Responses in-stream rate limit retry", () => {
  it("waits out repeated rate limits with growing backoff before the run fails", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      return Promise.resolve(response(attempts <= 3 ? [rateLimited()] : success));
    });
    assertEquals(outcome.error, undefined);
    assertEquals(finished(outcome.parts), true);
    assertEquals(attempts, 4);
    assertEquals(outcome.delays, [2_000, 4_000, 8_000]);
  });

  it("honors the wait the provider names in its message", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      return Promise.resolve(
        response(
          attempts === 1
            ? [
              rateLimited("Requests have exceeded token rate limit. Please retry after 7 seconds."),
            ]
            : success,
        ),
      );
    });
    assertEquals(finished(outcome.parts), true);
    assertEquals(outcome.delays, [7_000]);
  });

  it("continues the schedule when the replay itself gets an HTTP 429", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      if (attempts === 1) return Promise.resolve(response([rateLimited()]));
      if (attempts === 2) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "x" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "20" },
          }),
        );
      }
      return Promise.resolve(response(success));
    });
    assertEquals(finished(outcome.parts), true);
    assertEquals(attempts, 3);
    assertEquals(outcome.delays, [2_000, 20_000]);
  });

  it("stops at the replay bound and surfaces the rate limit", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      return Promise.resolve(response([rateLimited()]));
    });
    assertInstanceOf(outcome.error, ProviderRateLimitError);
    assertEquals(attempts, MAX_OPENAI_RESPONSES_RATE_LIMIT_REPLAYS + 1);
    assertEquals(outcome.delays, [2_000, 4_000, 8_000, 16_000]);
  });

  it("never waits past the rate-limit budget", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      return Promise.resolve(response([rateLimited("Please try again in 30s.")]));
    });
    assertInstanceOf(outcome.error, ProviderRateLimitError);
    assertEquals(attempts, 2);
    assertEquals(outcome.delays, [30_000]);
    assertEquals(
      outcome.delays.reduce((sum, delay) => sum + delay, 0) <=
        OPENAI_RESPONSES_RATE_LIMIT_WAIT_BUDGET_MS,
      true,
    );
  });

  it("fails at once on a non-retryable quota error", async () => {
    let attempts = 0;
    const outcome = await drive(() => {
      attempts++;
      return Promise.resolve(
        response([{ type: "error", error: { code: "insufficient_quota", message: "x" } }]),
      );
    });
    assertInstanceOf(outcome.error, ProviderQuotaError);
    assertEquals(attempts, 1);
    assertEquals(outcome.delays, []);
  });

  it("never replays once a tool call or other part reached the caller", async () => {
    const toolCall = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "fc", type: "function_call", call_id: "call_1", name: "write", arguments: "" },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "fc",
          type: "function_call",
          call_id: "call_1",
          name: "write",
          arguments: "{}",
          status: "completed",
        },
      },
    ];
    for (const prefix of [success.slice(0, 2), toolCall]) {
      let attempts = 0;
      const outcome = await drive(() => {
        attempts++;
        return Promise.resolve(response([...prefix, rateLimited()]));
      });
      assertEquals(outcome.parts.length > 0, true);
      assertEquals(attempts, 1);
      assertEquals(outcome.delays, []);
      assertEquals(outcome.error !== undefined, true);
    }
  });
});

describe("parseOpenAIRetryHintMs", () => {
  it("reads OpenAI and Azure wait hints and ignores anything else", () => {
    assertEquals(parseOpenAIRetryHintMs("Limit 200000. Please try again in 1.2s."), 1_200);
    assertEquals(parseOpenAIRetryHintMs("Please retry after 7 seconds."), 7_000);
    assertEquals(parseOpenAIRetryHintMs("Try again in 120ms"), 120);
    assertEquals(parseOpenAIRetryHintMs("Please try again in 1 second"), 1_000);
    assertEquals(parseOpenAIRetryHintMs("Rate limit is exceeded."), undefined);
    assertEquals(parseOpenAIRetryHintMs("Please retry after 86400 seconds."), undefined);
    assertEquals(parseOpenAIRetryHintMs("try again in 5 minutes"), undefined);
  });
});
