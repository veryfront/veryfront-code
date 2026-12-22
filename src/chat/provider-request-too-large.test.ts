import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildProviderError,
  markVeryfrontGatewayResponse,
  ProviderRateLimitError,
  ProviderRequestTooLargeError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import { parseProviderError } from "./provider-errors.ts";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

/** What the gateway's OpenAI surface sends for a request over the per-minute token limit. */
const GATEWAY_TOO_LARGE = {
  error: {
    message:
      "Request too large for the model on tokens per min (TPM): Limit 30000, Requested 64571. The request must be made smaller; retrying it unchanged is refused again.",
    type: "tokens",
    param: null,
    code: "request_too_large_tokens",
  },
};

/** What OpenAI sends for the same refusal when it is called directly. */
const OPENAI_TOO_LARGE = {
  error: {
    message:
      "Request too large for gpt-4o in organization org-example on tokens per min (TPM): Limit 30000, Requested 64571. The input or output tokens must be reduced in order to run successfully.",
    type: "tokens",
    param: null,
    code: "rate_limit_exceeded",
  },
};

/** A used-up per-minute budget: the same status, type and code, different wording. */
const OPENAI_RATE_LIMITED = {
  error: {
    message:
      "Rate limit reached for gpt-4o in organization org-example on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2.5s.",
    type: "tokens",
    param: null,
    code: "rate_limit_exceeded",
  },
};

describe("a request too large for the per-minute token limit", () => {
  it("is REQUEST_TOO_LARGE and not retried when the gateway signals it", async () => {
    const error = await buildProviderError(
      "openai",
      markVeryfrontGatewayResponse(jsonResponse(429, GATEWAY_TOO_LARGE)),
    );
    assertEquals(error instanceof ProviderRequestTooLargeError, true);
    assertStrictEquals(error.retryable, false);
    assertEquals(parseProviderError(error).code, "REQUEST_TOO_LARGE");
    assertEquals(parseProviderError(error).status, 413);
  });

  it("is REQUEST_TOO_LARGE through the gateway's Anthropic Messages envelope too", async () => {
    const error = await buildProviderError(
      "anthropic",
      markVeryfrontGatewayResponse(jsonResponse(429, {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: GATEWAY_TOO_LARGE.error.message,
          code: "request_too_large_tokens",
        },
      })),
    );
    assertEquals(error instanceof ProviderRequestTooLargeError, true);
    assertEquals(parseProviderError(error).code, "REQUEST_TOO_LARGE");
  });

  it("is REQUEST_TOO_LARGE from OpenAI's own wording when called directly", async () => {
    const error = await buildProviderError("openai", jsonResponse(429, OPENAI_TOO_LARGE));
    assertEquals(error instanceof ProviderRequestTooLargeError, true);
    assertEquals(parseProviderError(error).code, "REQUEST_TOO_LARGE");
  });

  it("names the attachment as the likely cause instead of asking the user to wait", () => {
    const parsed = parseProviderError(
      new ProviderRequestTooLargeError({
        provider: "openai",
        status: 429,
        message: "Provider request failed with status 429",
        retryable: false,
      }),
    );
    assertEquals(parsed.message.includes("attached file"), true);
    assertEquals(parsed.message.toLowerCase().includes("wait"), false);
  });

  it("is classified from a preserved body or a bare message", () => {
    assertEquals(
      parseProviderError({ responseBody: JSON.stringify(GATEWAY_TOO_LARGE) }).code,
      "REQUEST_TOO_LARGE",
    );
    assertEquals(
      parseProviderError(new Error(OPENAI_TOO_LARGE.error.message)).code,
      "REQUEST_TOO_LARGE",
    );
  });

  it("leaves a genuine rate limit RATE_LIMITED and retryable", async () => {
    const error = await buildProviderError("openai", jsonResponse(429, OPENAI_RATE_LIMITED));
    assertEquals(error instanceof ProviderRateLimitError, true);
    assertStrictEquals(error.retryable, true);
    assertEquals(parseProviderError(error).code, "RATE_LIMITED");
    assertEquals(
      parseProviderError(new Error(OPENAI_RATE_LIMITED.error.message)).code,
      "RATE_LIMITED",
    );
    assertEquals(
      parseProviderError({
        responseBody: JSON.stringify({
          error: { type: "rate_limit_error", message: "Rate limit reached" },
        }),
      }).code,
      "RATE_LIMITED",
    );
  });

  it("is not read from a truncated body", async () => {
    const response = new Response(JSON.stringify(GATEWAY_TOO_LARGE).slice(0, 40), { status: 429 });
    const error = await buildProviderError("openai", markVeryfrontGatewayResponse(response));
    assertEquals(error instanceof ProviderRateLimitError, true);
  });
});
