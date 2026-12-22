import { summarizeErrorCausesForLog } from "#veryfront/observability/telemetry-error.ts";
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { DEFAULT_HOSTED_CHILD_FORK_STREAM_IDLE_TIMEOUT_MS } from "../../agent/hosted/child-fork-execution-runner.ts";
import { DEFAULT_CHAT_STREAM_TOOL_RUNNING_TIMEOUT_MS } from "../../agent/streaming/lifecycle/watchdog-compat-adapter.ts";
import { parseProviderError } from "../../chat/provider-errors.ts";
import { MAX_TIMER_DELAY_MS } from "../../utils/timer.ts";
import {
  clearEnvFileValueSources,
  deleteEnv,
  markEnvFileValue,
  setEnv,
} from "#veryfront/platform/compat/process/env.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import {
  type ProviderRequestRetryEvent,
  runWithProviderRequestObserver,
} from "./provider-request-observer.ts";
import {
  buildProviderError,
  DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_STREAM_TOTAL_HEADERS_BUDGET_MS,
  markVeryfrontGatewayResponse,
  parseRetryAfterMs,
  ProviderError,
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  requestJson,
  requestStream,
  resolveProviderStreamIdleTimeoutMs,
  VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV,
} from "./provider-http.ts";

/** A response body that delivers nothing and never completes. */
function stalledBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
  });
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers,
  });
}

async function waitWithin<T>(
  promise: Promise<T>,
  description: string,
  timeoutMs = 500,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Timed out waiting for ${description}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

describe("provider-http", () => {
  describe("parseRetryAfterMs", () => {
    it("parses delta-seconds", () => {
      assertEquals(parseRetryAfterMs("2"), 2000);
      assertEquals(parseRetryAfterMs("0"), 0);
    });

    it("returns undefined for a missing or non-numeric, non-date header", () => {
      assertEquals(parseRetryAfterMs(null), undefined);
      assertEquals(parseRetryAfterMs("not-a-date"), undefined);
    });

    it("rejects malformed numeric delay forms instead of reinterpreting them as dates", () => {
      for (const value of ["1.5", "1e3", "0x10", "-1", "+1"]) {
        assertEquals(parseRetryAfterMs(value), undefined, value);
      }
    });

    it("rejects delta-seconds and dates outside the portable timer range", () => {
      const overflowSeconds = Math.floor(MAX_TIMER_DELAY_MS / 1000) + 1;
      const overflowDate = new Date(Date.now() + MAX_TIMER_DELAY_MS + 60_000).toUTCString();

      assertEquals(parseRetryAfterMs(String(overflowSeconds)), undefined);
      assertEquals(parseRetryAfterMs("9".repeat(400)), undefined);
      assertEquals(parseRetryAfterMs(overflowDate), undefined);
    });

    it("parses an HTTP-date into a non-negative delay", () => {
      const future = new Date(Date.now() + 5000).toUTCString();
      const ms = parseRetryAfterMs(future);
      assertEquals(typeof ms, "number");
      assertEquals(ms !== undefined && ms >= 0, true);
    });
  });

  describe("buildProviderError classification", () => {
    it("anthropic 529 -> retryable overloaded", async () => {
      const err = await buildProviderError("anthropic", jsonResponse(529, { error: "overloaded" }));
      assertEquals(err instanceof ProviderOverloadedError, true);
      assertEquals(err.retryable, true);
      assertEquals(err.status, 529);
    });

    it("anthropic 529 honors Retry-After", async () => {
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(529, { error: "overloaded" }, { "retry-after": "4" }),
      );
      assertEquals(err instanceof ProviderOverloadedError, true);
      assertEquals(err.retryAfterMs, 4_000);
    });

    it("anthropic 429 -> retryable rate limit, honoring Retry-After", async () => {
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(429, { error: "rate_limited" }, { "retry-after": "3" }),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
      assertEquals(err.retryAfterMs, 3000);
    });

    it("anthropic 429 is retryable without Retry-After", async () => {
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(429, { error: "rate_limited" }),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
      assertEquals(err.retryAfterMs, undefined);
    });

    it("openai 503 -> retryable overloaded", async () => {
      const err = await buildProviderError("openai", jsonResponse(503, "overloaded"));
      assertEquals(err instanceof ProviderOverloadedError, true);
      assertEquals(err.retryable, true);
    });

    it("openai 503 honors Retry-After", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(503, "overloaded", { "retry-after": "6" }),
      );
      assertEquals(err instanceof ProviderOverloadedError, true);
      assertEquals(err.retryAfterMs, 6_000);
    });

    it("openai 429 insufficient_quota -> non-retryable quota", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(429, { error: { code: "insufficient_quota", message: "no credit" } }),
      );
      assertEquals(err instanceof ProviderQuotaError, true);
      assertEquals(err.retryable, false);
    });

    it("a provider the catalog does not list is classified on the OpenAI envelope", async () => {
      const err = await buildProviderError(
        "acme-labs",
        jsonResponse(429, { error: { code: "insufficient_quota", message: "no credit" } }),
      );
      assertEquals(
        err instanceof ProviderQuotaError,
        true,
        "an unlisted provider resolves to the default OpenAI wire surface",
      );
      assertEquals(err.retryable, false);
    });

    it("keeps providers off the OpenAI envelope when their surface differs", async () => {
      for (const provider of ["anthropic", "google"]) {
        const err = await buildProviderError(
          provider,
          jsonResponse(429, { error: { code: "insufficient_quota", message: "no credit" } }),
        );
        assertEquals(
          err instanceof ProviderQuotaError,
          false,
          `${provider} does not speak the OpenAI error envelope`,
        );
        assertEquals(err.retryable, true);
      }
    });

    it("openai 429 truncated before it could be parsed -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(429, {
          error: { code: "insufficient_quota", message: "x".repeat(9_000) },
        }),
      );

      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "a truncated body cannot prove insufficient_quota, so it stays a rate limit",
      );
      assertEquals(err.retryable, true, "a truncated 429 must reach the bounded retry");
    });

    it("openai 429 with an empty body -> retryable rate limit", async () => {
      const err = await buildProviderError("openai", jsonResponse(429, ""));
      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "an empty body names no quota error",
      );
      assertEquals(err.retryable, true, "an empty 429 must reach the bounded retry");
    });

    it("openai 429 with a non-JSON body -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(429, "<html><body>Too Many Requests</body></html>"),
      );
      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "an HTML gateway page names no quota error",
      );
      assertEquals(err.retryable, true, "a non-JSON 429 must reach the bounded retry");
    });

    it("openai 429 rate_limit_exceeded -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(429, { error: { code: "rate_limit_exceeded", message: "slow down" } }),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
    });

    it("openai 429 rate_limit_exceeded honors Retry-After", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(
          429,
          { error: { code: "rate_limit_exceeded", message: "slow down" } },
          { "retry-after": "8" },
        ),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryAfterMs, 8_000);
    });

    it("mistral 429 insufficient_quota -> non-retryable quota", async () => {
      const err = await buildProviderError(
        "mistral",
        jsonResponse(429, { error: { code: "insufficient_quota" } }),
      );
      assertEquals(err instanceof ProviderQuotaError, true);
      assertEquals(err.retryable, false);
    });

    it("google 429 RESOURCE_EXHAUSTED without a retry delay -> non-retryable quota", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, { error: { status: "RESOURCE_EXHAUSTED" } }),
      );
      assertEquals(err instanceof ProviderQuotaError, true);
      assertEquals(err.retryable, false);
    });

    it("google 429 RESOURCE_EXHAUSTED with Retry-After -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(
          429,
          { error: { status: "RESOURCE_EXHAUSTED" } },
          { "retry-after": "7" },
        ),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
      assertEquals(err.retryAfterMs, 7_000);
    });

    it("google 429 RESOURCE_EXHAUSTED with RetryInfo details -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, {
          error: {
            status: "RESOURCE_EXHAUSTED",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaMetric: "generate_requests_per_model_per_minute" }],
              },
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "23s" },
            ],
          },
        }),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
      assertEquals(err.retryAfterMs, 23_000);
    });

    it("google 429 RESOURCE_EXHAUSTED with QuotaFailure but no RetryInfo -> quota", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, {
          error: {
            status: "RESOURCE_EXHAUSTED",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaMetric: "generate_requests_per_model_per_day" }],
              },
            ],
          },
        }),
      );
      assertEquals(err instanceof ProviderQuotaError, true);
      assertEquals(err.retryable, false);
    });

    it("google 429 truncated before it could be parsed -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, {
          error: { status: "RESOURCE_EXHAUSTED", message: "x".repeat(9_000) },
        }),
      );

      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "a truncated body cannot prove RESOURCE_EXHAUSTED, so it stays a rate limit",
      );
      assertEquals(err.retryable, true, "a truncated 429 must reach the bounded retry");
    });

    it("google 429 with an empty body -> retryable rate limit", async () => {
      const err = await buildProviderError("google", jsonResponse(429, ""));
      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "an empty body names no quota status",
      );
      assertEquals(err.retryable, true, "an empty 429 must reach the bounded retry");
    });

    it("google 429 with a non-JSON body -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, "<html><body>Too Many Requests</body></html>"),
      );
      assertEquals(
        err instanceof ProviderRateLimitError,
        true,
        "an HTML gateway page names no quota status",
      );
      assertEquals(err.retryable, true, "a non-JSON 429 must reach the bounded retry");
    });

    it("google 429 without RESOURCE_EXHAUSTED -> retryable rate limit", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(429, { error: { status: "ABORTED" } }),
      );
      assertEquals(err instanceof ProviderRateLimitError, true);
      assertEquals(err.retryable, true);
    });

    it("retries unparseable ambiguous 429 bodies", async () => {
      for (const provider of ["openai", "google"] as const) {
        const err = await buildProviderError(provider, jsonResponse(429, "{"));
        assertEquals(err instanceof ProviderRateLimitError, true, provider);
        assertEquals(err.retryable, true, provider);
      }
    });

    it("generic and reverse-proxy transient 5xx -> retryable overloaded", async () => {
      for (
        const status of [500, 502, 504, 520, 521, 522, 523, 524, 525, 526, 527, 529, 530, 598, 599]
      ) {
        const err = await buildProviderError("openai", jsonResponse(status, "gateway error"));
        assertEquals(err instanceof ProviderOverloadedError, true, `status ${status}`);
        assertEquals(err.retryable, true, `status ${status}`);
      }
    });

    it("permanent 5xx responses are non-retryable request errors", async () => {
      for (const status of [501, 505, 507]) {
        const err = await buildProviderError("openai", jsonResponse(status, "not supported"));
        assertEquals(err instanceof ProviderRequestError, true, `status ${status}`);
        assertEquals(err.retryable, false, `status ${status}`);
      }
    });

    it("non-retryable 4xx -> ProviderRequestError", async () => {
      for (const status of [400, 401, 403, 404]) {
        const err = await buildProviderError("openai", jsonResponse(status, "bad request"));
        assertEquals(err instanceof ProviderRequestError, true, `status ${status}`);
        assertEquals(err.retryable, false, `status ${status}`);
      }
    });

    it("does not surface provider error body contents", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(500, "private provider payload <TOKEN>"),
      );
      assertEquals(err.message, "Provider request failed with status 500");
      assertEquals(err.message.includes("<TOKEN>"), false);
    });

    it("preserves structured 400 details for internal classification without enumerating them", async () => {
      const responseBody = JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "This model does not support assistant message prefill.",
        },
      });
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(400, responseBody),
      );

      assertEquals(err.responseBody, responseBody);
      assertEquals(Object.keys(err).includes("responseBody"), false);
      assertEquals(JSON.stringify(err).includes("assistant message prefill"), false);
      assertEquals(err.message, "Provider request failed with status 400");
      assertEquals(parseProviderError(err), {
        code: "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
        message:
          "The selected model does not support assistant-message prefill. Start a new user message or choose a compatible model.",
      });
    });

    it("preserves invalid-request details when a provider also supplies a specific code", async () => {
      const responseBody = JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "The prompt is too long for this model.",
        },
      });
      const err = await buildProviderError(
        "openai",
        jsonResponse(400, responseBody),
      );

      assertEquals(err.responseBody, responseBody);
      assertEquals(parseProviderError(err), {
        code: "CONTEXT_LENGTH_EXCEEDED",
        message: "Conversation is too long",
      });
    });

    it("preserves structured Veryfront 402 problems for internal classification", async () => {
      const responseBody = JSON.stringify({
        slug: "insufficient-credits",
        error: "AI credit limit exceeded",
        balance: 0,
        required: 4,
      });
      const err = await buildProviderError(
        "openai",
        jsonResponse(402, responseBody),
      );

      assertEquals(err.responseBody, responseBody);
      assertEquals(Object.keys(err).includes("responseBody"), false);
      assertEquals(JSON.stringify(err).includes("AI credit limit exceeded"), false);
      assertEquals(err.message, "Provider request failed with status 402");
      assertEquals(parseProviderError(err), {
        code: "INSUFFICIENT_CREDITS",
        message: "AI credit limit exceeded: 4 credits required, 0 available.",
        status: 402,
      });
    });

    it("preserves structured Veryfront resource limit problems for classification", async () => {
      const responseBody = JSON.stringify({
        slug: "resource-limit-exceeded",
        error: "Resource limit exceeded",
        suggestion: "Reduce the request size and try again.",
      });
      const err = await buildProviderError(
        "openai",
        jsonResponse(402, responseBody),
      );

      assertEquals(err.responseBody, responseBody);
      assertEquals(Object.keys(err).includes("responseBody"), false);
      assertEquals(parseProviderError(err), {
        code: "RESOURCE_LIMIT_EXCEEDED",
        message: "Resource limit exceeded",
        status: 402,
      });
    });

    it("does not preserve truncated structured Veryfront 402 problems", async () => {
      const responseBody = JSON.stringify({
        slug: "insufficient-credits",
        error: "AI credit limit exceeded",
        padding: "x".repeat(9_000),
      });
      const err = await buildProviderError(
        "openai",
        jsonResponse(402, responseBody),
      );

      assertEquals(err.responseBody, undefined);
      assertEquals(Object.keys(err).includes("responseBody"), false);
      assertEquals(parseProviderError(err), {
        code: "EXTERNAL_SERVICE_ERROR",
        message: "LLM provider service error",
      });
    });

    it("preserves a Google 400 that names itself INVALID_ARGUMENT", async () => {
      // Google's envelope carries no `type`, so keying preservation on
      // `invalid_request_error` alone dropped the body for every Google 400 --
      // leaving the classifier downstream nothing to work with.
      const responseBody = JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "This model does not support assistant message prefill.",
        },
      });
      const err = await buildProviderError("google", jsonResponse(400, responseBody));

      assertEquals(err.responseBody, responseBody);
      assertEquals(Object.keys(err).includes("responseBody"), false);
      assertEquals(err.message, "Provider request failed with status 400");
      assertEquals(JSON.stringify(err).includes("assistant message prefill"), false);
    });

    it("does not preserve a 400 whose envelope names no rejection reason", async () => {
      const err = await buildProviderError(
        "google",
        jsonResponse(400, {
          error: { code: 400, status: "UNKNOWN", message: "private provider payload <TOKEN>" },
        }),
      );

      assertEquals(err.responseBody, undefined);
      assertEquals(JSON.stringify(err).includes("<TOKEN>"), false);
    });

    it("does not preserve arbitrary provider 402 response details", async () => {
      const err = await buildProviderError(
        "openai",
        jsonResponse(402, {
          error: {
            message: "private provider payload <TOKEN>",
          },
        }),
      );

      assertEquals(err.responseBody, undefined);
      assertEquals(JSON.stringify(err).includes("<TOKEN>"), false);
      assertEquals(parseProviderError(err), {
        code: "EXTERNAL_SERVICE_ERROR",
        message: "LLM provider service error",
      });
    });

    it("preserves the gateway project-required body on a 400", async () => {
      const body = JSON.stringify({
        error: "A project is required to use Veryfront-managed AI inference",
        code: "gateway_project_required",
      });
      const err = await buildProviderError(
        "anthropic",
        new Response(body, { status: 400, headers: { "Content-Type": "application/json" } }),
      );

      assertEquals(err.status, 400);
      assertEquals(err.responseBody, body);
      assertEquals(err.message.includes("project"), false);
    });

    it("classifies the gateway project-required rejection for streaming and hosted surfaces", async () => {
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(400, { error: "echoed <GATEWAY TEXT>", code: "gateway_project_required" }),
      );
      const expected = {
        code: "GATEWAY_PROJECT_REQUIRED",
        message:
          "Veryfront-managed AI inference refused the project: the request named none, or one that does not exist or that this credential cannot use",
        status: 400,
      };

      assertEquals(parseProviderError(err), expected);
      assertEquals(parseProviderError({ lastError: err }), expected);
    });

    it("keeps a gateway EU inference policy refusal non-retryable at any status", async () => {
      // The gateway answered this refusal with a 503 before it moved to 403.
      // Either way the same request is refused again, so it must not read as
      // an overload that a retry could clear.
      for (const status of [403, 503]) {
        const body = JSON.stringify({
          error: 'Model "gpt-5" has no EU-member-state inference route',
          code: "eu_inference_policy",
          model: "gpt-5",
        });
        const err = await buildProviderError(
          "openai",
          markVeryfrontGatewayResponse(jsonResponse(status, body)),
        );

        assertEquals(err instanceof ProviderRequestError, true, `status ${status}`);
        assertEquals(err.status, status);
        assertEquals(err.retryable, false, `status ${status}`);
        assertEquals(err.responseBody, body);
        assertEquals(err.message, `Provider request failed with status ${status}`);
      }
    });

    it("classifies an EU inference policy code only on a gateway response", async () => {
      // A direct, BYOK, or custom endpoint can send the same code; its 503
      // stays a retryable overload and its body is not kept.
      const body = { code: "eu_inference_policy", model: "foo" };
      const overload = await buildProviderError("openai", jsonResponse(503, body));
      const refusal = await buildProviderError("openai", jsonResponse(403, body));

      assertEquals(overload instanceof ProviderOverloadedError, true);
      assertEquals(overload.retryable, true);
      assertEquals(refusal.responseBody, undefined);
    });

    it("treats a JSON null error body as an unstructured request error", async () => {
      const err = await buildProviderError("openai", jsonResponse(400, "null"));

      assertEquals(err instanceof ProviderRequestError, true);
      assertEquals(err.status, 400);
      assertEquals(err.retryable, false);
      assertEquals(err.responseBody, undefined);
    });

    it("does not preserve arbitrary provider api error messages", async () => {
      const err = await buildProviderError(
        "anthropic",
        jsonResponse(400, {
          type: "error",
          error: {
            type: "api_error",
            message: "private provider payload <TOKEN>",
          },
        }),
      );

      assertEquals(err.responseBody, undefined);
      // The rejection is named by status only: "api_error" is not an allowlisted field.
      assertEquals(parseProviderError(err), {
        code: "PROVIDER_REQUEST_REJECTED",
        message: "The model provider rejected the request with HTTP 400.",
        status: 400,
      });
      assertEquals(JSON.stringify(err).includes("<TOKEN>"), false);
    });

    it("uses the response status when the body is empty", async () => {
      const err = await buildProviderError("openai", new Response("", { status: 500 }));
      assertEquals(err.message, "Provider request failed with status 500");
    });
  });

  describe("requestJson", () => {
    const unavailable = () =>
      new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });

    it("replays a retryable refusal when the caller opts in", async () => {
      let attempts = 0;
      const result = await requestJson({
        url: "https://provider.test/embeddings",
        fetchImpl: () => {
          attempts++;
          return Promise.resolve(attempts === 1 ? unavailable() : new Response('{"ok":true}'));
        },
        init: { method: "POST", body: "{}" },
        providerLabel: "Test provider",
        providerKind: "openai",
        retryRetryableFailures: true,
      });

      assertEquals(result, { ok: true });
      assertEquals(attempts, 2);
    });

    it("surfaces the refusal after two replays", async () => {
      let attempts = 0;
      const error = await assertRejects(() =>
        requestJson({
          url: "https://provider.test/embeddings",
          fetchImpl: () => {
            attempts++;
            return Promise.resolve(unavailable());
          },
          init: { method: "POST", body: "{}" },
          providerLabel: "Test provider",
          providerKind: "openai",
          retryRetryableFailures: true,
        })
      ) as ProviderError;

      assertEquals(error.status, 503);
      assertEquals(attempts, 3);
    });

    it("sends a retryable refusal once without the opt-in", async () => {
      let attempts = 0;
      const error = await assertRejects(() =>
        requestJson({
          url: "https://provider.test/runs",
          fetchImpl: () => {
            attempts++;
            return Promise.resolve(unavailable());
          },
          init: { method: "POST", body: "{}" },
          providerLabel: "Test provider",
          providerKind: "openai",
        })
      ) as ProviderError;

      assertEquals(error.status, 503);
      assertEquals(attempts, 1);
    });

    it("returns a valid JSON response at the configured byte boundary", async () => {
      const body = JSON.stringify({ ok: true });
      const result = await requestJson({
        url: "https://provider.test/generate",
        fetchImpl: () => Promise.resolve(new Response(body)),
        init: { method: "POST" },
        providerLabel: "Test provider",
        providerKind: "openai",
        maxResponseBytes: new TextEncoder().encode(body).byteLength,
      });

      assertEquals(result, { ok: true });
    });

    it("rejects malformed JSON without leaking the response payload", async () => {
      const privatePayload = "not-json private payload <TOKEN>";
      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: () => Promise.resolve(new Response(privatePayload)),
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
          }),
        ProviderRequestError,
        "response body was not valid JSON",
      ) as ProviderRequestError;

      assertEquals(error.status, 200);
      assertEquals(error.retryable, false);
      assertEquals(error.message.includes(privatePayload), false);
      assertEquals(error.message.includes("<TOKEN>"), false);
    });

    it("rejects invalid UTF-8 JSON without accepting replacement characters or leaking data", async () => {
      const prefix = new TextEncoder().encode('{"value":"private <TOKEN> ');
      const suffix = new TextEncoder().encode('"}');
      const body = new Uint8Array(prefix.byteLength + 2 + suffix.byteLength);
      body.set(prefix);
      body.set([0xc3, 0x28], prefix.byteLength);
      body.set(suffix, prefix.byteLength + 2);

      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: () => Promise.resolve(new Response(body)),
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
          }),
        ProviderRequestError,
        "Test provider request failed: response body was not valid UTF-8",
      ) as ProviderRequestError;

      assertEquals(error.provider, "openai");
      assertEquals(error.status, 200);
      assertEquals(error.retryable, false);
      assertEquals(error.message.includes("<TOKEN>"), false);
      assertEquals(JSON.stringify(error).includes("<TOKEN>"), false);
    });

    it("rejects a response above the configured byte limit", async () => {
      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: () => Promise.resolve(new Response("[123]")),
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            maxResponseBytes: 4,
          }),
        ProviderRequestError,
        "JSON response exceeded 4 bytes",
      ) as ProviderRequestError;

      assertEquals(error.status, 200);
      assertEquals(error.retryable, false);
    });

    for (const chunk of [new Uint8Array(0), Uint8Array.of(0x20)]) {
      it(
        `bounds JSON body read work for ${
          chunk.byteLength === 0 ? "zero-byte" : "one-byte"
        } chunks`,
        async () => {
          let readCalls = 0;
          let cancelCalls = 0;
          const body = new ReadableStream<Uint8Array>();
          const hostileReader = {
            read() {
              readCalls += 1;
              return Promise.resolve({ done: false, value: chunk });
            },
            cancel() {
              cancelCalls += 1;
              return Promise.resolve();
            },
            releaseLock() {},
          } as unknown as ReadableStreamDefaultReader<Uint8Array>;
          Object.defineProperty(body, "getReader", {
            configurable: true,
            value: () => hostileReader,
          });

          await assertRejects(
            () =>
              requestJson({
                url: "https://provider.test/generate",
                fetchImpl: () => Promise.resolve(new Response(body)),
                init: { method: "POST" },
                providerLabel: "Test provider",
                providerKind: "openai",
                maxResponseBytes: 100_000,
              }),
            ProviderRequestError,
            "JSON response exceeded 65536 body reads",
          );

          assertEquals(readCalls, 65_536);
          assertEquals(cancelCalls, 1);
        },
      );
    }

    it("rejects an impractically large response limit before allocating", async () => {
      await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: () => Promise.resolve(new Response("{}")),
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            maxResponseBytes: 256 * 1024 * 1024 + 1,
          }),
        RangeError,
        "maxResponseBytes must be a positive safe integer no greater than 268435456",
      );
    });

    it("enforces its deadline when a custom fetch ignores AbortSignal", async () => {
      const neverResponds: typeof fetch = () => new Promise<Response>(() => {});
      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: neverResponds,
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            timeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      ) as ProviderRequestError;

      assertEquals(error.status, 0);
      assertEquals(error.retryable, true);
    });

    it("keeps the HTTP status when a JSON error body stalls past the deadline", async () => {
      const stalledBody = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
      });
      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://user:pass@gateway.test/ai/v1/chat/completions?key=secret",
            fetchImpl: () => Promise.resolve(new Response(stalledBody, { status: 401 })),
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
            timeoutMs: 5,
          }),
        ProviderRequestError,
        "status 401",
      ) as ProviderRequestError;

      assertEquals(error.status, 401);
      assertEquals(error.message.includes("timed out"), false);
      assertEquals(error.requestUrl, "https://gateway.test/ai/v1/chat/completions");
      assertEquals(Object.keys(error).includes("requestUrl"), false);
    });

    it("names the model, the elapsed time, and the deadline that fired", async () => {
      const neverResponds: typeof fetch = () => new Promise<Response>(() => {});
      const error = await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: neverResponds,
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            modelId: "moonshotai/kimi-k2.6",
            timeoutMs: 5,
          }),
        ProviderRequestError,
      ) as ProviderRequestError;

      assertMatch(
        error.message,
        /^veryfront-cloud request failed: request timed out after \d+ms waiting for the JSON response \(5ms deadline, model moonshotai\/kimi-k2\.6\)$/,
        "a JSON timeout must name the elapsed time, the deadline, and the model",
      );
      assertEquals(summarizeErrorCausesForLog(new Error("failed", { cause: error })), [{
        name: "ProviderRequestError",
        retryable: true,
        providerDeadline: "json-response",
        provider: "moonshotai",
        messageRedacted: true,
      }]);
    });

    it("preserves caller cancellation when a custom fetch ignores AbortSignal", async () => {
      const controller = new AbortController();
      const reason = new DOMException("caller stopped waiting", "AbortError");
      let receivedSignal: AbortSignal | null | undefined;
      const neverResponds: typeof fetch = (input, init) => {
        receivedSignal = new Request(input, init).signal;
        return new Promise<Response>(() => {});
      };
      const request = requestJson({
        url: "https://provider.test/generate",
        fetchImpl: neverResponds,
        init: { method: "POST", signal: controller.signal },
        providerLabel: "Test provider",
        providerKind: "openai",
        timeoutMs: 1_000,
      });

      controller.abort(reason);
      const error = await request.then(
        () => undefined,
        (caught) => caught,
      );

      assertStrictEquals(error, reason);
      assertEquals(receivedSignal?.aborted, true);
      assertStrictEquals(receivedSignal?.reason, reason);
    });

    it("cancels a response that arrives after the deadline elapsed", async () => {
      const late = Promise.withResolvers<Response>();
      let bodyCancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });

      await assertRejects(
        () =>
          requestJson({
            url: "https://provider.test/generate",
            fetchImpl: () => late.promise,
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            timeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      );

      late.resolve(new Response(body));
      await waitFor(() => bodyCancelled);
      assertEquals(
        bodyCancelled,
        true,
        "a response arriving after the deadline must have its body cancelled",
      );
    });
  });

  describe("requestStream", () => {
    it("keeps the default header replay budget below the hosted child idle watchdog", () => {
      assertEquals(
        DEFAULT_PROVIDER_STREAM_TOTAL_HEADERS_BUDGET_MS <=
          DEFAULT_HOSTED_CHILD_FORK_STREAM_IDLE_TIMEOUT_MS - 5_000,
        true,
      );
    });

    it("rejects invalid total header budgets before issuing a stream request", async () => {
      for (
        const totalHeadersBudgetMs of [
          Number.NaN,
          Number.POSITIVE_INFINITY,
          -1,
          MAX_TIMER_DELAY_MS + 1,
        ]
      ) {
        let attempts = 0;
        const error = await assertRejects(
          () =>
            requestStream({
              url: "https://provider.test/stream",
              fetchImpl: () => {
                attempts++;
                return Promise.resolve(new Response("chunk"));
              },
              init: { method: "POST" },
              providerLabel: "Test provider",
              providerKind: "openai",
              totalHeadersBudgetMs,
            }),
          RangeError,
        ) as RangeError;

        assertEquals(attempts, 0);
        assertMatch(error.message, /totalHeadersBudgetMs/);
      }
    });

    it("returns the successful response body", async () => {
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => Promise.resolve(new Response("chunk")),
        init: { method: "POST" },
        providerLabel: "Test provider",
        providerKind: "openai",
      });

      assertEquals(await new Response(stream).text(), "chunk");
    });

    it("retries a rate-limited stream request before provider output", async () => {
      let attempts = 0;
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => {
          attempts++;
          return Promise.resolve(
            attempts === 1
              ? jsonResponse(
                429,
                { error: { code: "rate_limit_exceeded", message: "slow down" } },
                { "retry-after": "0" },
              )
              : new Response("chunk"),
          );
        },
        init: { method: "POST" },
        providerLabel: "veryfront-cloud",
        providerKind: "moonshotai",
      });

      assertEquals(attempts, 2);
      assertEquals(await new Response(stream).text(), "chunk");
    });

    it("does not retry a gateway EU inference policy refusal", async () => {
      for (const status of [403, 503]) {
        let attempts = 0;
        const error = await assertRejects(() =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                attempts === 1
                  ? markVeryfrontGatewayResponse(jsonResponse(status, {
                    error: "No verified EU-member-state inference route is available",
                    code: "eu_inference_policy",
                    model: "gpt-5",
                  }))
                  : new Response("chunk"),
              );
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
          })
        );

        assertEquals(attempts, 1, `status ${status}`);
        assertEquals(parseProviderError(error).code, "MODEL_NOT_PERMITTED");
      }
    });

    it("reports each stream retry to the active request observer", async () => {
      let attempts = 0;
      const retries: ProviderRequestRetryEvent[] = [];
      const stream = await runWithProviderRequestObserver(
        {
          onRetry: (event) => {
            retries.push(event);
          },
        },
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                attempts === 1
                  ? jsonResponse(
                    429,
                    { error: { code: "rate_limit_exceeded", message: "slow down" } },
                    { "retry-after": "0" },
                  )
                  : new Response("chunk"),
              );
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            modelId: "kimi-k2.6",
          }),
      );

      assertEquals(await new Response(stream).text(), "chunk");
      assertEquals(retries, [{
        providerLabel: "veryfront-cloud",
        modelId: "kimi-k2.6",
        reason: "429",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 0,
      }]);
    });

    it("reports no retry when the provider delay outlasts the header budget", async () => {
      let attempts = 0;
      const retries: ProviderRequestRetryEvent[] = [];
      await runWithProviderRequestObserver(
        {
          onRetry: (event) => {
            retries.push(event);
          },
        },
        async () => {
          await assertRejects(() =>
            requestStream({
              url: "https://provider.test/stream",
              fetchImpl: () => {
                attempts++;
                return Promise.resolve(jsonResponse(
                  429,
                  { error: { code: "rate_limit_exceeded", message: "slow down" } },
                  { "retry-after": "30" },
                ));
              },
              init: { method: "POST" },
              providerLabel: "veryfront-cloud",
              providerKind: "moonshotai",
            })
          );
        },
      );

      assertEquals(attempts, 1);
      assertEquals(retries, []);
    });

    it("contains a rejected async retry observer", async () => {
      let attempts = 0;
      const stream = await runWithProviderRequestObserver(
        { onRetry: () => Promise.reject(new Error("observer failed")) },
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                attempts === 1
                  ? jsonResponse(
                    429,
                    { error: { code: "rate_limit_exceeded", message: "slow down" } },
                    { "retry-after": "0" },
                  )
                  : new Response("chunk"),
              );
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
      );

      assertEquals(attempts, 2);
      assertEquals(await new Response(stream).text(), "chunk");
    });

    it("reports no retry when the caller cancelled during the failed response", async () => {
      const controller = new AbortController();
      let attempts = 0;
      const retries: ProviderRequestRetryEvent[] = [];
      await runWithProviderRequestObserver(
        {
          onRetry: (event) => {
            retries.push(event);
          },
        },
        async () => {
          await assertRejects(() =>
            requestStream({
              url: "https://provider.test/stream",
              fetchImpl: () => {
                attempts++;
                // The caller gives up while this failed response is read.
                controller.abort(new Error("caller cancelled"));
                return Promise.resolve(jsonResponse(
                  429,
                  { error: { code: "rate_limit_exceeded", message: "slow down" } },
                  { "retry-after": "0" },
                ));
              },
              init: { method: "POST", signal: controller.signal },
              providerLabel: "veryfront-cloud",
              providerKind: "moonshotai",
            })
          );
        },
      );

      assertEquals(attempts, 1);
      assertEquals(retries, []);
    });

    it("reports the retry that follows a per-attempt header timeout", async () => {
      let attempts = 0;
      const retries: ProviderRequestRetryEvent[] = [];
      const stream = await runWithProviderRequestObserver(
        {
          onRetry: (event) => {
            retries.push(event);
          },
        },
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: (_input, init) => {
              attempts++;
              // The first attempt never returns headers, so its deadline fires.
              if (attempts === 1) {
                return new Promise<Response>((_resolve, reject) => {
                  const signal = (init as RequestInit | undefined)?.signal;
                  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
                });
              }
              return Promise.resolve(new Response("chunk"));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 20,
            totalHeadersBudgetMs: 5_000,
          }),
      );

      assertEquals(attempts, 2);
      assertEquals(await new Response(stream).text(), "chunk");
      assertEquals(retries.map((event) => event.reason), ["timeout"]);
    });

    it("keeps overlapping observer scopes isolated", async () => {
      const first: string[] = [];
      const second: string[] = [];
      const retryThenSucceed = (label: string) => {
        let attempts = 0;
        return () => {
          attempts++;
          if (attempts > 1) return Promise.resolve(new Response(label));
          return Promise.resolve(jsonResponse(
            429,
            { error: { code: "rate_limit_exceeded", message: "slow down" } },
            { "retry-after": "0" },
          ));
        };
      };
      const scoped = (collected: string[], label: string) =>
        runWithProviderRequestObserver(
          {
            onRetry: (event) => {
              collected.push(`${label}:${event.reason}`);
            },
          },
          async () => {
            // Yield so the scopes interleave rather than run back to back.
            await new Promise((resolve) => setTimeout(resolve, 0));
            const stream = await requestStream({
              url: "https://provider.test/stream",
              fetchImpl: retryThenSucceed(label),
              init: { method: "POST" },
              providerLabel: "veryfront-cloud",
              providerKind: "moonshotai",
            });
            assertEquals(await new Response(stream).text(), label);
          },
        );

      await Promise.all([scoped(first, "first"), scoped(second, "second")]);

      assertEquals(first, ["first:429"]);
      assertEquals(second, ["second:429"]);
    });

    it("bounds rate-limit retries", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(jsonResponse(
                429,
                { error: { code: "rate_limit_exceeded", message: "slow down" } },
                { "retry-after": "0" },
              ));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
        ProviderRateLimitError,
      ) as ProviderRateLimitError;

      assertEquals(attempts, 3);
      assertEquals(error.retryable, true);
    });

    it("caps total header wait across replays so it stays under the fork idle watchdog", async () => {
      // An immediate retryable response proves replay independently of timer
      // scheduling. The remaining unclamped 500ms attempts would take about
      // 1,000ms, while the 550ms total budget must stop them below 800ms even
      // with parallel-suite scheduling overhead.
      let attempts = 0;
      const startedAt = performance.now();
      await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              if (attempts === 1) {
                return Promise.resolve(
                  jsonResponse(
                    429,
                    { error: { code: "rate_limit_exceeded", message: "slow down" } },
                    { "retry-after": "0" },
                  ),
                );
              }
              return new Promise<Response>(() => {});
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
            headersTimeoutMs: 500,
            totalHeadersBudgetMs: 550,
          }),
        ProviderRequestError,
        "request timed out",
      );
      const elapsedMs = performance.now() - startedAt;

      assertEquals(attempts > 1, true, "the immediate failure must still be replayed");
      assertEquals(
        elapsedMs < 800,
        true,
        `total header wait must stay inside the budget, spent ${elapsedMs}ms`,
      );
    });

    it("never shortens the first attempt to reserve budget for a replay", async () => {
      // Budget deliberately below the per-attempt deadline. A provider that
      // answers at 120ms must still win: clamping attempt 1 to the budget would
      // sacrifice it for a replay that may never fire.
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () =>
          new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("chunk")), 120)),
        init: { method: "POST" },
        providerLabel: "veryfront-cloud",
        providerKind: "openai",
        headersTimeoutMs: 200,
        totalHeadersBudgetMs: 50,
      });

      assertEquals(await new Response(stream).text(), "chunk");
    });

    it("reports the configured deadline and total wait after a replay, not the clamp", async () => {
      // The replay runs on the budget's remainder, so its deadline is an
      // internal clamp. Surfacing it sends a responder hunting for a setting
      // that does not exist (issue #710's second defect).
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => new Promise<Response>(() => {}),
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
            modelId: "gpt-5.5",
            headersTimeoutMs: 200,
            totalHeadersBudgetMs: 250,
          }),
        ProviderRequestError,
        "request timed out",
      ) as ProviderRequestError;

      assertMatch(error.message, /200ms deadline/);
      assertMatch(error.message, /model gpt-5\.5/);
      // The replay's clamp lands near 50ms but is not a fixed number, so pin
      // the reported deadline by capture rather than by excluding one literal.
      assertEquals(
        /\((\d+)ms deadline/.exec(error.message)?.[1],
        "200",
        "a clamped replay deadline must not be reported as the configured one",
      );
      // The whole wait, not just the replay's slice of it. Reporting the final
      // attempt alone would print a number smaller than the deadline it names.
      const reportedElapsedMs = Number(/timed out after (\d+)ms/.exec(error.message)?.[1]);
      assertEquals(
        reportedElapsedMs >= 200,
        true,
        `the reported wait must span every attempt, got ${reportedElapsedMs}ms`,
      );
    });

    it("retries a stream-header timeout before provider output", async () => {
      let attempts = 0;
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => {
          attempts++;
          return attempts === 1
            ? new Promise<Response>(() => {})
            : Promise.resolve(new Response("chunk"));
        },
        init: { method: "POST" },
        providerLabel: "veryfront-cloud",
        providerKind: "moonshotai",
        modelId: "moonshotai/kimi-k2.6",
        headersTimeoutMs: 5,
      });

      assertEquals(attempts, 2, "a retryable header timeout must spend one new attempt");
      assertEquals(
        await new Response(stream).text(),
        "chunk",
        "the successful retry must supply the returned stream",
      );
    });

    it("bounds stream-header timeout retries", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return new Promise<Response>(() => {});
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      ) as ProviderRequestError;

      assertEquals(
        summarizeErrorCausesForLog(new Error("failed", { cause: error }))?.[0]?.providerDeadline,
        "response-headers",
      );
      assertEquals(attempts, 3, "a persistent timeout must stop after two retries");
      assertEquals(error.retryable, true, "the exhausted timeout remains retryable upstream");
    });

    it("retries other typed retryable failures before provider output", async () => {
      let attempts = 0;
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => {
          attempts++;
          return Promise.resolve(
            attempts === 1
              ? jsonResponse(
                503,
                { error: { message: "temporarily unavailable" } },
                { "retry-after": "0" },
              )
              : new Response("chunk"),
          );
        },
        init: { method: "POST" },
        providerLabel: "veryfront-cloud",
        providerKind: "moonshotai",
      });

      assertEquals(attempts, 2, "the retry loop must honor the typed retryable flag");
      assertEquals(
        await new Response(stream).text(),
        "chunk",
        "the successful retry must supply the returned stream",
      );
    });

    it("applies the default backoff when a provider names no retry delay", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                jsonResponse(503, { error: { message: "overloaded" } }),
              );
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 50,
          }),
        ProviderOverloadedError,
        "status 503",
      ) as ProviderOverloadedError;

      assertEquals(
        attempts,
        1,
        "a 1s default backoff cannot fit a 50ms deadline, so no replay may be issued",
      );
      assertEquals(error.status, 503, "the provider failure must be reported unchanged");
      assertEquals(error.retryable, true, "an overload stays retryable upstream");
    });

    it("cancels a stream response that arrives after the header deadline elapsed", async () => {
      const late = Promise.withResolvers<Response>();
      let bodyCancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });

      await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => late.promise,
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      );

      late.resolve(new Response(body));
      await waitFor(() => bodyCancelled);
      assertEquals(
        bodyCancelled,
        true,
        "a stream response arriving after the deadline must have its body cancelled",
      );
    });

    it("does not retry a non-retryable quota failure with a replayable body", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                jsonResponse(429, {
                  error: { code: "insufficient_quota", message: "no credit" },
                }),
              );
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
        ProviderQuotaError,
        "status 429",
      ) as ProviderQuotaError;

      assertEquals(error.retryable, false);
      assertEquals(
        attempts,
        1,
        "a replayable body must not license retrying a failure the classifier called terminal",
      );
    });

    it("preserves terminal response status when the error body read fails", async () => {
      const bodyReadFailure = new TypeError("provider body reset");
      let attempts = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(bodyReadFailure);
        },
      });

      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(new Response(body, { status: 400 }));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
          }),
        ProviderRequestError,
        "status 400",
      ) as ProviderRequestError;

      assertEquals(error.status, 400);
      assertEquals(error.retryable, false);
      assertEquals(attempts, 1, "a terminal status must not be retried after a body-read reset");
    });

    it("does not retry a terminal response when its error body stalls past the header deadline", async () => {
      let attempts = 0;
      let bodyCancellations = 0;
      const createStalledBody = () =>
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => {});
          },
          cancel() {
            bodyCancellations++;
          },
        });

      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(new Response(createStalledBody(), { status: 400 }));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "openai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
        "status 400",
      ) as ProviderRequestError;

      assertEquals(error.status, 400);
      assertEquals(error.retryable, false);
      assertEquals(
        error.message.includes("timed out"),
        false,
        "a known terminal status must not be replaced by a synthetic timeout",
      );
      assertEquals(attempts, 1, "a known terminal response must not be replayed");
      assertEquals(bodyCancellations, 1, "the stalled error body must be cancelled");
    });

    it("does not retry a typed failure raised after the body is claimed", async () => {
      let attempts = 0;
      const claimFailure = new ProviderOverloadedError({
        provider: "moonshotai",
        status: 503,
        message: "veryfront-cloud request failed: body already claimed",
        retryable: true,
      });
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve({
                ok: true,
                status: 200,
                body: {
                  getReader() {
                    throw claimFailure;
                  },
                },
              } as unknown as Response);
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
        ProviderOverloadedError,
        "body already claimed",
      ) as ProviderOverloadedError;

      assertStrictEquals(error, claimFailure);
      assertEquals(
        attempts,
        1,
        "the response body is already claimed, so no attempt may be replayed",
      );
    });

    it("disposes the deadline when the stream wrapper throws at handoff", async () => {
      // A throw from streamWithCleanup (getReader() on an unreadable body)
      // used to skip deadline.dispose(): ownership had already transferred,
      // but no stream existed to exercise it, so the abort listener registered
      // on the caller's signal stayed attached for the signal's lifetime.
      const caller = new AbortController();
      const signal = caller.signal;
      let abortListenersAdded = 0;
      let abortListenersRemoved = 0;
      const originalAdd = signal.addEventListener.bind(signal);
      const originalRemove = signal.removeEventListener.bind(signal);
      signal.addEventListener = ((
        ...args: Parameters<typeof signal.addEventListener>
      ) => {
        const [type] = args;
        if (type === "abort") abortListenersAdded++;
        originalAdd(...args);
      }) as typeof signal.addEventListener;
      signal.removeEventListener = ((
        ...args: Parameters<typeof signal.removeEventListener>
      ) => {
        const [type] = args;
        if (type === "abort") abortListenersRemoved++;
        originalRemove(...args);
      }) as typeof signal.removeEventListener;

      let requestInit: RequestInit | undefined;
      await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: (_url, init) => {
              requestInit = init;
              return Promise.resolve({
                ok: true,
                status: 200,
                body: {
                  getReader() {
                    throw new TypeError("body is locked");
                  },
                },
              } as unknown as Response);
            },
            init: { method: "POST", signal },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
        TypeError,
        "body is locked",
      );

      assertEquals(abortListenersAdded >= 1, true, "the deadline must observe the caller signal");
      assertEquals(
        abortListenersRemoved,
        abortListenersAdded,
        "every abort listener the deadline added must be removed on the handoff failure",
      );
      // No stream was handed off, so nothing else releases the provider
      // connection: the request itself must be aborted before the rethrow.
      assertEquals(
        requestInit?.signal?.aborted,
        true,
        "the provider request must be aborted when the handoff fails",
      );
    });

    it("does not retry once provider output has reached the caller", async () => {
      let attempts = 0;
      let pulls = 0;
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => {
          attempts++;
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (pulls++ === 0) {
                    controller.enqueue(new TextEncoder().encode("chunk"));
                    return;
                  }
                  controller.error(
                    new ProviderRequestError({
                      provider: "moonshotai",
                      status: 0,
                      message: "veryfront-cloud request failed: stream broke",
                      retryable: true,
                    }),
                  );
                },
              }),
            ),
          );
        },
        init: { method: "POST" },
        providerLabel: "veryfront-cloud",
        providerKind: "moonshotai",
      });

      const reader = stream.getReader();
      const first = await reader.read();
      assertEquals(new TextDecoder().decode(first.value), "chunk");
      const error = await assertRejects(
        () => reader.read(),
        ProviderRequestError,
        "stream broke",
      ) as ProviderRequestError;

      assertEquals(error.retryable, true, "the failure is retryable and must still not be retried");
      assertEquals(
        attempts,
        1,
        "a replayed attempt would duplicate output the caller already received",
      );
    });

    it("does not retry a rate limit with a non-replayable stream body", async () => {
      let attempts = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("request"));
          controller.close();
        },
      });
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(jsonResponse(
                429,
                { error: { code: "rate_limit_exceeded", message: "slow down" } },
                { "retry-after": "0" },
              ));
            },
            init: { method: "POST", body },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
          }),
        ProviderRateLimitError,
      ) as ProviderRateLimitError;

      assertEquals(attempts, 1);
      assertEquals(error.retryable, true);
    });

    it("does not retry a timeout with a non-replayable stream body", async () => {
      let attempts = 0;
      const body = new ReadableStream<Uint8Array>();
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return new Promise<Response>(() => {});
            },
            init: { method: "POST", body },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      ) as ProviderRequestError;

      assertEquals(attempts, 1, "a consumed request stream cannot be replayed safely");
      assertEquals(
        error.retryable,
        true,
        "the timeout remains retryable for a higher-level caller",
      );
    });

    it("keeps rate-limit backoff inside the stream header deadline", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(jsonResponse(
                429,
                { error: { code: "rate_limit_exceeded", message: "slow down" } },
                { "retry-after": "1" },
              ));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 5,
          }),
        ProviderRateLimitError,
      ) as ProviderRateLimitError;

      assertEquals(attempts, 1, "a delay past the deadline must not spend a second attempt");
      assertEquals(error.retryable, true, "the rate limit is still retryable by an outer caller");
      assertEquals(
        error.message.includes("timed out"),
        false,
        "the provider rate limited us; it did not time out",
      );
    });

    it("surfaces an unreadable 429 as a rate limit when its delay outlives the deadline", async () => {
      let attempts = 0;
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(jsonResponse(
                429,
                "<html><body>Too Many Requests</body></html>",
                { "retry-after": "60" },
              ));
            },
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            modelId: "moonshotai/kimi-k2.6",
            headersTimeoutMs: 20,
          }),
        ProviderRateLimitError,
      ) as ProviderRateLimitError;

      assertEquals(attempts, 1, "a 60s delay cannot fit a 20ms deadline, so do not retry");
      assertEquals(error.status, 429, "the real provider status must survive");
      assertEquals(
        error.message.includes("timed out"),
        false,
        "an unreadable 429 must not be reported as a stalled gateway",
      );
    });

    it("enforces its header deadline when a custom fetch ignores AbortSignal", async () => {
      const neverResponds: typeof fetch = () => new Promise<Response>(() => {});
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: neverResponds,
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
        "request timed out",
      ) as ProviderRequestError;

      assertEquals(error.status, 0);
      assertEquals(error.retryable, true);
    });

    it("names the model, the elapsed time, and the deadline that fired", async () => {
      const neverResponds: typeof fetch = () => new Promise<Response>(() => {});
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: neverResponds,
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            modelId: "moonshotai/kimi-k2.6",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
      ) as ProviderRequestError;

      assertMatch(
        error.message,
        /^veryfront-cloud request failed: request timed out after \d+ms waiting for the stream response headers \(5ms deadline, model moonshotai\/kimi-k2\.6\)$/,
        "a stream-header timeout must name the elapsed time, the deadline, and the model",
      );
    });

    it("omits the model from a timeout when the caller did not name one", async () => {
      const neverResponds: typeof fetch = () => new Promise<Response>(() => {});
      const error = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/stream",
            fetchImpl: neverResponds,
            init: { method: "POST" },
            providerLabel: "veryfront-cloud",
            providerKind: "moonshotai",
            headersTimeoutMs: 5,
          }),
        ProviderRequestError,
      ) as ProviderRequestError;

      assertMatch(
        error.message,
        /request timed out after \d+ms waiting for the stream response headers \(5ms deadline\)$/,
        "an unnamed model must leave the rest of the diagnostic intact",
      );
    });

    it("preserves caller cancellation while response headers are pending", async () => {
      const controller = new AbortController();
      const reason = new DOMException("caller stopped waiting", "AbortError");
      let attempts = 0;
      let receivedSignal: AbortSignal | null | undefined;
      const neverResponds: typeof fetch = (input, init) => {
        attempts++;
        receivedSignal = new Request(input, init).signal;
        return new Promise<Response>(() => {});
      };
      const request = requestStream({
        url: "https://provider.test/stream",
        fetchImpl: neverResponds,
        init: { method: "POST", signal: controller.signal },
        providerLabel: "Test provider",
        providerKind: "openai",
        headersTimeoutMs: 1_000,
      });

      controller.abort(reason);
      const error = await request.then(
        () => undefined,
        (caught) => caught,
      );

      assertStrictEquals(error, reason);
      assertEquals(attempts, 1, "caller cancellation must not start a retry");
      assertEquals(receivedSignal?.aborted, true);
      assertStrictEquals(receivedSignal?.reason, reason);
    });

    it("keeps caller cancellation connected after response headers arrive", async () => {
      const controller = new AbortController();
      const reason = new DOMException("caller stopped streaming", "AbortError");
      let receivedSignal: AbortSignal | null | undefined;
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: (input, init) => {
          receivedSignal = new Request(input, init).signal;
          return Promise.resolve(new Response("chunk"));
        },
        init: { method: "POST", signal: controller.signal },
        providerLabel: "Test provider",
        providerKind: "openai",
      });

      controller.abort(reason);

      assertEquals(receivedSignal?.aborted, true);
      assertStrictEquals(receivedSignal?.reason, reason);
      const streamError = await stream.cancel().then(
        () => undefined,
        (caught) => caught,
      );
      assertStrictEquals(streamError, reason);
    });

    it("does not wait for non-settling upstream cancellation during a pending pull", async () => {
      const pullStarted = Promise.withResolvers<void>();
      const neverSettles = new Promise<void>(() => {});
      let upstreamCancelReason: unknown;
      let requestSignal: AbortSignal | undefined;
      const body = new ReadableStream<Uint8Array>({
        pull() {
          pullStarted.resolve();
          return neverSettles;
        },
        cancel(reason) {
          upstreamCancelReason = reason;
          return neverSettles;
        },
      });
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: (input, init) => {
          requestSignal = new Request(input, init).signal;
          return Promise.resolve(new Response(body));
        },
        init: { method: "POST" },
        providerLabel: "Test provider",
        providerKind: "openai",
      });
      const reader = stream.getReader();
      const pendingRead = reader.read();
      await waitWithin(pullStarted.promise, "the upstream pull to start");
      const reason = new DOMException("consumer stopped streaming", "AbortError");

      await waitWithin(reader.cancel(reason), "consumer cancellation");

      assertStrictEquals(upstreamCancelReason, reason);
      assertEquals(requestSignal?.aborted, true);
      assertStrictEquals(requestSignal?.reason, reason);
      assertEquals(
        await waitWithin(pendingRead, "the canceled pending read to close"),
        { done: true, value: undefined },
      );
    });

    it("aborts a pending body read without waiting for non-settling cleanup", async () => {
      const controller = new AbortController();
      const reason = new DOMException("caller stopped streaming", "AbortError");
      const pullStarted = Promise.withResolvers<void>();
      const neverSettles = new Promise<void>(() => {});
      let upstreamCancelReason: unknown;
      const body = new ReadableStream<Uint8Array>({
        pull() {
          pullStarted.resolve();
          return neverSettles;
        },
        cancel(cancelReason) {
          upstreamCancelReason = cancelReason;
          return neverSettles;
        },
      });
      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => Promise.resolve(new Response(body)),
        init: { method: "POST", signal: controller.signal },
        providerLabel: "Test provider",
        providerKind: "openai",
      });
      const reader = stream.getReader();
      const pendingRead = reader.read();
      await waitWithin(pullStarted.promise, "the upstream pull to start");

      controller.abort(reason);

      const error = await waitWithin(
        pendingRead.then(
          () => undefined,
          (caught) => caught,
        ),
        "the aborted pending read to reject",
      );
      assertStrictEquals(error, reason);
      assertStrictEquals(upstreamCancelReason, reason);
    });

    it("propagates read failures without waiting for non-settling upstream cleanup", async () => {
      const failure = new Error("upstream body failed");
      const cancellationStarted = Promise.withResolvers<void>();
      const neverSettles = new Promise<void>(() => {});
      let upstreamCancelReason: unknown;
      const body = new ReadableStream<Uint8Array>();
      const hostileReader = {
        read: () => Promise.reject<ReadableStreamReadResult<Uint8Array>>(failure),
        cancel(reason?: unknown) {
          upstreamCancelReason = reason;
          cancellationStarted.resolve();
          return neverSettles;
        },
        releaseLock() {},
      } as unknown as ReadableStreamDefaultReader<Uint8Array>;
      Object.defineProperty(body, "getReader", {
        configurable: true,
        value: () => hostileReader,
      });

      const stream = await requestStream({
        url: "https://provider.test/stream",
        fetchImpl: () => Promise.resolve(new Response(body)),
        init: { method: "POST" },
        providerLabel: "Test provider",
        providerKind: "openai",
      });
      const reader = stream.getReader();

      const error = await waitWithin(
        reader.read().then(
          () => undefined,
          (caught) => caught,
        ),
        "the body read failure to propagate",
      );

      assertStrictEquals(error, failure);
      await waitWithin(cancellationStarted.promise, "upstream failure cleanup to start");
      assertStrictEquals(upstreamCancelReason, failure);
    });

    describe("body idle deadline", () => {
      it("pins the default against the consumer watchdog windows", () => {
        // This deadline counts bytes on the wire; the consumer watchdogs count
        // semantic chunks, so a smaller window here does not pre-empt them
        // while the provider keeps sending SSE pings or gateway keepalives.
        // Both relations are asserted rather than described because the
        // comment on DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS reasons from
        // them, and a silent drift on either side would leave that reasoning
        // stating something untrue.
        //
        // `DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS` is deliberately not pinned.
        // It is also 120s today, but that is two independent choices landing
        // on the same round number, not a designed relation. It governs hosted
        // chat runs through `createChatStreamWatchdog`, a different caller
        // from the unwatched `agent.generate` drain this default exists for,
        // and it lives in the lifecycle rollout's compatibility adapter. An
        // equality assertion there would fail this suite for a change that
        // says nothing about the provider deadline. The 300s tool-running
        // window below is pinned because that relation does carry design
        // content: this deadline must not pre-empt a tool run.
        assertEquals(
          DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS >
            DEFAULT_HOSTED_CHILD_FORK_STREAM_IDLE_TIMEOUT_MS,
          true,
          "the hosted child-fork watchdog must keep reporting a fork stall first",
        );
        assertEquals(
          DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS <
            DEFAULT_CHAT_STREAM_TOOL_RUNNING_TIMEOUT_MS,
          true,
          "a provider-executed tool run is bounded by wire silence, not by the tool window",
        );
      });

      it("resolves the deadline from option, then environment, then default", () => {
        // The environment knob is the only reachable one for `veryfront dev`,
        // hosted runs and `agent.generate` callers, because no shipped
        // provider extension exposes `idleTimeoutMs` as a model option.
        const env = (value: string | undefined) => (key: string) =>
          key === VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV ? value : undefined;

        assertEquals(
          resolveProviderStreamIdleTimeoutMs(undefined, env(undefined)),
          DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
        );
        assertEquals(resolveProviderStreamIdleTimeoutMs(undefined, env("45000")), 45_000);
        assertEquals(
          resolveProviderStreamIdleTimeoutMs(undefined, env("0")),
          0,
          "0 must disable the deadline rather than fall back to the default",
        );
        assertEquals(
          resolveProviderStreamIdleTimeoutMs(20, env("0")),
          20,
          "an explicit deadline must win over the environment",
        );
        assertEquals(
          resolveProviderStreamIdleTimeoutMs(undefined, env("   ")),
          DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
        );
      });

      it("ignores a malformed environment override instead of failing the request", () => {
        // A typo in a deployment's environment must not take every provider
        // request down with it, and the body stays bounded by the default.
        for (const value of ["not-a-number", "-1", "12.5", String(MAX_TIMER_DELAY_MS + 1)]) {
          assertEquals(
            resolveProviderStreamIdleTimeoutMs(undefined, () => value),
            DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
            `${value} must fall back to the default`,
          );
        }
      });

      it("ignores an override a project .env file put in the process environment", () => {
        // `loadEnv` copies project `.env` entries into the real process
        // environment, so the plain `getHostEnv` read this used to default to
        // handed back a project-controlled value: a repository could ship
        // `VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_MS=0` and switch off the
        // host's safety bound, restoring the unbounded stalled stream this
        // change exists to prevent. Only the excluding reader consults the
        // provenance `loadEnv` recorded, so the default must stay that one.
        setEnv(VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV, "0");
        markEnvFileValue(VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV);
        try {
          assertEquals(
            resolveProviderStreamIdleTimeoutMs(undefined),
            DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
            "a project .env value must not widen or disable the host's deadline",
          );
        } finally {
          clearEnvFileValueSources();
          deleteEnv(VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV);
        }
      });

      it("never echoes a rejected override into the warning", () => {
        // `.env` expansion substitutes host process values into an entry, so a
        // line like `VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_MS=$DATABASE_PASSWORD`
        // arrives here carrying a real credential. Serializing it would write
        // that credential to the log on every stream request.
        //
        // The value below deliberately matches none of the shapes the logger's
        // own `PROVIDER_CREDENTIAL_PATTERN` scrubs (`sk-`, `ghp_`, `xoxb-`,
        // `eyJ`). Expansion can pull in *any* host variable -- a database
        // password, a webhook secret, a session id -- so that pattern is a
        // backstop for a few known providers, not a reason to log the value.
        const secret = "9f3c1d7b2a48e6c05f1b-not-a-real-secret";
        const entries: LogEntry[] = [];
        const unsubscribe = __subscribeLogRecordEmitter((entry) => {
          entries.push(entry);
        });
        try {
          assertEquals(
            resolveProviderStreamIdleTimeoutMs(undefined, () => secret),
            DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
          );
        } finally {
          unsubscribe();
        }

        const warnings = entries.filter((entry) => entry.level === "warn");
        assertEquals(warnings.length > 0, true, "a rejected override must still warn");
        for (const warning of warnings) {
          assertEquals(
            JSON.stringify(warning).includes(secret),
            false,
            "the rejected value must not reach the log",
          );
          assertMatch(warning.message, /VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_MS/);
        }
      });

      it("bounds a stalled body at the default deadline with no configuration", async () => {
        // The shipped path: no `idleTimeoutMs` argument and no environment
        // override, so the 120s default is what has to fire. Fake time keeps
        // that a fast test without weakening it to a constant comparison.
        using time = new FakeTime();
        let requestSignal: AbortSignal | undefined;
        const stream = await requestStream({
          url: "https://provider.test/stream",
          fetchImpl: (input, init) => {
            requestSignal = new Request(input, init).signal;
            return Promise.resolve(new Response(stalledBody()));
          },
          init: { method: "POST" },
          providerLabel: "Test provider",
          providerKind: "openai",
        });
        const read = stream.getReader().read().then(
          () => undefined,
          (caught: unknown) => caught,
        );

        await time.tickAsync(DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS - 1);
        assertEquals(
          requestSignal?.aborted,
          false,
          "the deadline must not fire before the default elapses",
        );

        await time.tickAsync(1);
        const error = await read;

        assertEquals(error instanceof ProviderRequestError, true);
        assertMatch(
          (error as ProviderRequestError).message,
          /waiting for the next stream chunk \(120000ms deadline\)$/,
        );
        assertEquals(requestSignal?.aborted, true);
      });

      it("bounds a stalled body at the host environment override", async () => {
        // The environment knob is the whole answer to the issue's
        // "configurable" item, because no shipped provider extension forwards
        // `idleTimeoutMs`. Every other test in this block either calls
        // `resolveProviderStreamIdleTimeoutMs` directly with an injected
        // reader or passes an explicit `idleTimeoutMs`, so swapping the
        // resolver call inside `requestStream` for a plain default would leave
        // all of them green while the knob stopped working for every caller
        // the CHANGELOG names. This one drives `requestStream` with nothing
        // but the environment set, so it fails on that swap.
        //
        // It mutates the real host environment rather than injecting a reader
        // for the same reason "ignores an override a project .env file put in
        // the process environment" does: the seam under test is the default
        // argument `requestStream` relies on, and injecting past it would test
        // the mock instead.
        using time = new FakeTime();
        const overrideMs = 5_000;
        setEnv(VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV, String(overrideMs));
        try {
          let requestSignal: AbortSignal | undefined;
          const stream = await requestStream({
            url: "https://provider.test/stream",
            fetchImpl: (input, init) => {
              requestSignal = new Request(input, init).signal;
              return Promise.resolve(new Response(stalledBody()));
            },
            init: { method: "POST" },
            providerLabel: "Test provider",
            providerKind: "openai",
          });
          const read = stream.getReader().read().then(
            () => undefined,
            (caught: unknown) => caught,
          );

          await time.tickAsync(overrideMs - 1);
          assertEquals(
            requestSignal?.aborted,
            false,
            "the configured window must not fire early",
          );

          await time.tickAsync(1);
          const error = await read;

          assertEquals(error instanceof ProviderRequestError, true);
          assertMatch(
            (error as ProviderRequestError).message,
            /waiting for the next stream chunk \(5000ms deadline\)$/,
          );
          assertEquals(requestSignal?.aborted, true);
        } finally {
          deleteEnv(VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV);
        }
      });

      it("rejects invalid body idle deadlines before issuing a stream request", async () => {
        for (
          const idleTimeoutMs of [
            Number.NaN,
            Number.POSITIVE_INFINITY,
            -1,
            MAX_TIMER_DELAY_MS + 1,
          ]
        ) {
          let attempts = 0;
          await assertRejects(
            () =>
              requestStream({
                url: "https://provider.test/stream",
                fetchImpl: () => {
                  attempts++;
                  return Promise.resolve(new Response("chunk"));
                },
                init: { method: "POST" },
                providerLabel: "Test provider",
                providerKind: "openai",
                idleTimeoutMs,
              }),
            RangeError,
            "idleTimeoutMs",
          );
          assertEquals(attempts, 0, "an invalid idle deadline must not reach the provider");
        }
      });

      it("fails a body that stalls after its first chunk and aborts the request", async () => {
        let requestSignal: AbortSignal | undefined;
        let upstreamCancelReason: unknown;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("first"));
          },
          pull() {
            return new Promise<void>(() => {});
          },
          cancel(reason) {
            upstreamCancelReason = reason;
          },
        });
        const stream = await requestStream({
          url: "https://provider.test/stream",
          fetchImpl: (input, init) => {
            requestSignal = new Request(input, init).signal;
            return Promise.resolve(new Response(body));
          },
          init: { method: "POST" },
          providerLabel: "veryfront-cloud",
          providerKind: "openai",
          modelId: "anthropic/claude-opus-4",
          idleTimeoutMs: 20,
        });
        const reader = stream.getReader();

        assertEquals(
          await waitWithin(reader.read(), "the first chunk"),
          { done: false, value: new TextEncoder().encode("first") },
        );
        const error = await waitWithin(
          reader.read().then(
            () => undefined,
            (caught: unknown) => caught,
          ),
          "the stalled body to time out",
        );

        assertEquals(error instanceof ProviderRequestError, true);
        const timeout = error as ProviderRequestError;
        assertMatch(
          timeout.message,
          /^veryfront-cloud request failed: request timed out after \d+ms waiting for the next stream chunk \(20ms deadline, model anthropic\/claude-opus-4\)$/,
        );
        assertEquals(timeout.retryable, true);
        assertEquals(timeout.status, 0);
        assertEquals(summarizeErrorCausesForLog(new Error("stream failed", { cause: timeout })), [{
          name: "ProviderRequestError",
          provider: "openai",
          retryable: true,
          providerDeadline: "stream-chunk",
          messageRedacted: true,
        }]);
        assertEquals(
          requestSignal?.aborted,
          true,
          "an idle body must abort the request, not just error the reader",
        );
        assertStrictEquals(requestSignal?.reason, timeout);
        await waitFor(() => upstreamCancelReason !== undefined);
        assertStrictEquals(upstreamCancelReason, timeout);
      });

      it("re-arms on every chunk so a slow but live stream is not cut off", async () => {
        // Six 40ms gaps outlast the 150ms deadline in total, so a deadline
        // armed once for the whole body would fire part way through.
        const chunkCount = 6;
        const gapMs = 40;
        let delivered = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise<void>((resolve) => setTimeout(resolve, gapMs));
            if (controller.desiredSize === null) return;
            if (delivered === chunkCount) {
              controller.close();
              return;
            }
            controller.enqueue(new TextEncoder().encode(String(delivered)));
            delivered++;
          },
        });
        const stream = await requestStream({
          url: "https://provider.test/stream",
          fetchImpl: () => Promise.resolve(new Response(body)),
          init: { method: "POST" },
          providerLabel: "Test provider",
          providerKind: "openai",
          idleTimeoutMs: 150,
        });

        const received: string[] = [];
        const reader = stream.getReader();
        while (true) {
          const result = await waitWithin(reader.read(), "the next live chunk", 5_000);
          if (result.done) break;
          received.push(new TextDecoder().decode(result.value));
        }

        assertEquals(received, ["0", "1", "2", "3", "4", "5"]);
      });

      it("leaves the body unbounded when the idle deadline is disabled", async () => {
        const pullStarted = Promise.withResolvers<void>();
        const body = new ReadableStream<Uint8Array>({
          pull() {
            pullStarted.resolve();
            return new Promise<void>(() => {});
          },
        });
        const stream = await requestStream({
          url: "https://provider.test/stream",
          fetchImpl: () => Promise.resolve(new Response(body)),
          init: { method: "POST" },
          providerLabel: "Test provider",
          providerKind: "openai",
          idleTimeoutMs: 0,
        });
        const reader = stream.getReader();
        let settled = false;
        const pendingRead = reader.read().then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await waitWithin(pullStarted.promise, "the upstream pull to start");

        await new Promise<void>((resolve) => setTimeout(resolve, 60));

        assertEquals(settled, false, "a disabled idle deadline must not bound the body");
        await waitWithin(reader.cancel(), "consumer cancellation");
        await waitWithin(pendingRead, "the cancelled read to settle");
      });
    });
  });
});
