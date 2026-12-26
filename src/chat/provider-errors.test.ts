import "#veryfront/schemas/_test-setup.ts";
import { createVeryfrontCloudFetch } from "#veryfront/provider/veryfront-cloud/shared.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  parseGatewayProblemBody,
  parseKnownProblemBody,
  parseProviderError,
} from "./provider-errors.ts";
import {
  createExecutorModelFailure,
  executorModelFailure,
} from "#veryfront/agent/hosted/executor-model-errors.ts";
import {
  buildProviderError,
  markVeryfrontGatewayResponse,
  ProviderRateLimitError,
  ProviderRequestError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import { createRuntimeProviderStreamFailure } from "#veryfront/runtime/provider-stream-error-provenance.ts";

describe("chat/provider-errors", () => {
  it("classifies a typed streaming rate limit without inspecting provider wording", () => {
    const error = new ProviderRateLimitError({
      provider: "openai",
      status: 200,
      retryable: true,
      message: "private upstream text",
    });
    assertEquals(parseProviderError(error), {
      code: "RATE_LIMITED",
      message: "Too many requests. Please wait a moment and try again.",
      status: 429,
    });
  });

  it("does not infer native authentication from untrusted private stream causes", () => {
    for (const status of [401, 403]) {
      const error = createRuntimeProviderStreamFailure({ status, retryable: false });
      assertEquals(parseProviderError(error), {
        code: "EXTERNAL_SERVICE_ERROR",
        message: "LLM provider service error",
      });
      assertEquals(Object.keys(error).includes("cause"), false);
    }
  });

  it("preserves a gateway spend-check refusal through the stream failure cause", async () => {
    const response = markVeryfrontGatewayResponse(
      new Response(
        JSON.stringify({
          error: "AI provider spend check is temporarily unavailable",
          code: "ai_provider_spend_check_unavailable",
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      ),
    );
    const failure = await buildProviderError("openai", response);
    const expected = {
      code: "ai_provider_spend_check_unavailable",
      message: "Veryfront cannot verify provider spend. Contact your administrator.",
      status: 503,
    };
    assertEquals(failure.retryable, true);
    assertEquals(parseProviderError(failure), expected);
    assertEquals(
      parseProviderError(new Error("Provider stream failed", { cause: failure })),
      expected,
    );
    assertEquals(executorModelFailure(failure), {
      type: "failure",
      code: "ai_provider_spend_check_unavailable",
    });
    assertEquals(
      parseProviderError(createExecutorModelFailure("ai_provider_spend_check_unavailable")),
      expected,
    );
  });

  it("reads a gateway spend-check refusal from the OpenAI, Anthropic and Gemini envelopes", async () => {
    const refusalMessage = "AI provider spend check is temporarily unavailable";
    const envelopes = [
      {
        provider: "openai",
        body: {
          error: {
            message: refusalMessage,
            type: "api_error",
            param: null,
            code: "ai_provider_spend_check_unavailable",
          },
        },
      },
      {
        provider: "anthropic",
        body: {
          type: "error",
          error: {
            type: "api_error",
            message: refusalMessage,
            code: "ai_provider_spend_check_unavailable",
          },
        },
      },
      {
        provider: "google",
        body: {
          error: {
            code: 503,
            message: refusalMessage,
            status: "UNAVAILABLE",
            details: [{
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "ai_provider_spend_check_unavailable",
              domain: "veryfront.com",
            }],
          },
        },
      },
    ] as const;

    for (const { provider, body } of envelopes) {
      const failure = await buildProviderError(
        provider,
        markVeryfrontGatewayResponse(
          new Response(JSON.stringify(body), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
      assertEquals(parseProviderError(failure), {
        code: "ai_provider_spend_check_unavailable",
        message: "Veryfront cannot verify provider spend. Contact your administrator.",
        status: 503,
      }, provider);
    }
  });

  it("keeps a Gemini overload whose ErrorInfo reason is not from Veryfront", async () => {
    const failure = await buildProviderError(
      "google",
      markVeryfrontGatewayResponse(
        new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: "upstream",
              status: "UNAVAILABLE",
              details: [{
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "ai_provider_spend_check_unavailable",
                domain: "upstream.veryfront.com",
              }],
            },
          }),
          { status: 503 },
        ),
      ),
    );
    assertEquals(parseProviderError(failure), {
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
    });
  });

  it("keeps unmarked provider spend-check text as a provider overload", async () => {
    const failure = await buildProviderError(
      "openai",
      new Response(
        JSON.stringify({
          error: "Private upstream text",
          code: "ai_provider_spend_check_unavailable",
        }),
        { status: 503 },
      ),
    );
    assertEquals(parseProviderError(failure), {
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
    });
  });

  it("classifies wrapped native provider authentication refusals without exposing provider text", () => {
    for (const status of [401, 403]) {
      const providerError = new ProviderRequestError({
        provider: "anthropic",
        status,
        retryable: false,
        message: "Private provider diagnostic <TOKEN>",
      });
      const wrapped = new Error("Provider stream failed", { cause: providerError });
      assertEquals(parseProviderError(wrapped), {
        code: "agent-provider-auth-error",
        message: "Agent provider authentication failed",
        status,
      });
    }
  });

  it("preserves authentication classification through native HTTP and hosted model boundaries", async () => {
    for (const status of [401, 403]) {
      const error = await buildProviderError(
        "anthropic",
        new Response("Private provider diagnostic <TOKEN>", { status }),
      );
      assertEquals(parseProviderError(error), {
        code: "agent-provider-auth-error",
        message: "Agent provider authentication failed",
        status,
      });
      assertEquals(executorModelFailure(error), {
        type: "failure",
        code: "agent-provider-auth-error",
      });
      assertEquals(parseProviderError(createExecutorModelFailure("agent-provider-auth-error")), {
        code: "agent-provider-auth-error",
        message: "Agent provider authentication failed",
        status: 401,
      });
    }
  });

  it("does not classify unrecognized gateway 401/403 as native provider authentication", async () => {
    for (const status of [401, 403]) {
      const error = await buildProviderError(
        "anthropic",
        markVeryfrontGatewayResponse(
          new Response("Private gateway diagnostic <TOKEN>", { status }),
        ),
      );
      assertEquals(parseProviderError(error), {
        code: "EXTERNAL_SERVICE_ERROR",
        message: "LLM provider service error",
      });
    }
  });

  it("gives native 401/403 status precedence over provider api_error bodies", () => {
    for (const status of [401, 403]) {
      const error = new ProviderRequestError({
        provider: "anthropic",
        status,
        retryable: false,
        message: "Private provider diagnostic <TOKEN>",
      });
      Object.defineProperty(error, "responseBody", {
        value: JSON.stringify({
          error: { type: "api_error", message: "Private provider diagnostic <TOKEN>" },
        }),
      });
      assertEquals(parseProviderError(error), {
        code: "agent-provider-auth-error",
        message: "Agent provider authentication failed",
        status,
      });
    }
  });

  it("requires native provider provenance for authentication status mapping", () => {
    for (const status of [401, 403]) {
      assertEquals(parseProviderError({ status, retryable: false }).code, "EXTERNAL_SERVICE_ERROR");
      assertEquals(
        parseProviderError(new Error("Provider stream failed", { cause: { status } })).code,
        "EXTERNAL_SERVICE_ERROR",
      );
    }
    for (
      const [status, retryable] of [[429, true], [500, true], [503, true]] as const
    ) {
      const cause = new ProviderRequestError({
        provider: "anthropic",
        status,
        retryable,
        message: "Private provider diagnostic <TOKEN>",
      });
      assertEquals(
        parseProviderError(new Error("Provider stream failed", { cause })),
        { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
      );
      assertEquals(cause.status, status);
      assertEquals(cause.retryable, retryable);
    }
  });

  it("names the HTTP status and safe protocol fields of an unrecognised provider rejection", async () => {
    const response = new Response(
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_value",
          param: "max_tokens",
          message: "Private provider wording <REDACTED> <PROMPT>",
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
    const failure = await buildProviderError("openai", response);
    const parsed = parseProviderError(createRuntimeProviderStreamFailure(failure));

    assertEquals(
      parsed,
      {
        code: "PROVIDER_REQUEST_REJECTED",
        message:
          "The model provider rejected the request with HTTP 400 (invalid_request_error, invalid_value, parameter max_tokens).",
        status: 400,
      },
      "the status and the allowlisted fields name the rejection",
    );
    assertEquals(parsed.message.includes("<REDACTED>"), false, "provider wording stays private");
    assertEquals(parsed.message.includes("<PROMPT>"), false, "the prompt stays private");
  });

  it("names the HTTP status of a rejection whose body carries no safe fields", () => {
    for (const status of [400, 404, 422]) {
      const cause = new ProviderRequestError({
        provider: "anthropic",
        status,
        retryable: false,
        message: "Private provider diagnostic <TOKEN>",
      });
      assertEquals(
        parseProviderError(new Error("Provider stream failed", { cause })),
        {
          code: "PROVIDER_REQUEST_REJECTED",
          message: `The model provider rejected the request with HTTP ${status}.`,
          status,
        },
        `HTTP ${status}`,
      );
    }
  });

  it("keeps transient 4xx statuses out of the terminal rejection code", () => {
    // 408 and 425 describe timing, not a wrong request: the same request can succeed later.
    for (const status of [408, 425]) {
      const cause = new ProviderRequestError({
        provider: "openai",
        status,
        retryable: false,
        message: "Private provider diagnostic <TOKEN>",
      });
      assertEquals(
        parseProviderError(new Error("Provider stream failed", { cause })),
        { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
        `HTTP ${status} stays a generic service error`,
      );
    }
  });

  it("keeps authentication, billing and rate-limit statuses out of the rejection code", () => {
    for (const status of [401, 402, 403, 429]) {
      const cause = new ProviderRequestError({
        provider: "openai",
        status,
        retryable: status === 429,
        message: "Private provider diagnostic <TOKEN>",
      });
      // Gateway provenance skips the native authentication mapping, so this
      // also proves 401 and 403 do not fall through to the rejection code.
      Object.defineProperty(cause, "viaVeryfrontGateway", { value: true });
      assertEquals(
        parseProviderError(cause).code === "PROVIDER_REQUEST_REJECTED",
        false,
        `HTTP ${status} keeps its own classification`,
      );
    }
  });

  it("bounds cyclic causes without invoking cause accessors", () => {
    const cyclic = new Error("Provider stream failed");
    Object.defineProperty(cyclic, "cause", { value: cyclic });
    assertEquals(parseProviderError(cyclic).code, "EXTERNAL_SERVICE_ERROR");
    const accessor = new Error("Provider stream failed");
    let reads = 0;
    Object.defineProperty(accessor, "cause", {
      get() {
        reads++;
        throw new Error("Unexpected access");
      },
    });
    assertEquals(parseProviderError(accessor).code, "EXTERNAL_SERVICE_ERROR");
    assertEquals(reads, 0);
  });

  it("maps the gateway project-required body to a curated code with fixed wording", () => {
    assertEquals(
      parseProviderError({ code: "gateway_project_required", error: "echoed secret text" }),
      {
        code: "GATEWAY_PROJECT_REQUIRED",
        message:
          "Veryfront-managed AI inference refused the project: the request named none, or one that does not exist or that this credential cannot use",
        status: 400,
      },
    );
  });

  it("preserves the refusing account, project or key without echoing provider text", async () => {
    for (
      const [gatewayCode, expected] of [
        ["account-model-denied", "ACCOUNT_MODEL_DENIED"],
        ["policy-model-denied", "MODEL_NOT_PERMITTED"],
        ["key-model-denied", "KEY_MODEL_DENIED"],
      ]
    ) {
      const body = { code: gatewayCode, error: "secret request body", model: "model" };
      assertEquals(parseKnownProblemBody(body), null);
      const error = await buildProviderError(
        "openai",
        markVeryfrontGatewayResponse(
          new Response(JSON.stringify(body), { status: 403 }),
        ),
      );
      const parsed = parseProviderError(error);
      assertEquals(parsed.code, expected);
      assertEquals(parsed.status, 403);
      assertEquals(parsed.message.includes("secret"), false);
    }
  });

  it("maps a gateway EU inference policy refusal to MODEL_NOT_PERMITTED naming the model", async () => {
    const expected = {
      code: "MODEL_NOT_PERMITTED",
      message:
        'Model "gpt-5" is not available under this project\'s inference policy (EU-only inference).',
      status: 403,
    };
    // 403 is the gateway contract; 503 is what older gateways still send.
    for (const status of [403, 503]) {
      const providerError = await buildProviderError(
        "openai",
        markVeryfrontGatewayResponse(
          new Response(
            JSON.stringify({
              error: "echoed secret text",
              code: "eu_inference_policy",
              model: "gpt-5",
            }),
            { status },
          ),
        ),
      );

      assertEquals(parseProviderError(providerError), expected, `status ${status}`);
      assertEquals(
        parseProviderError({ lastError: providerError }),
        expected,
        `status ${status} through lastError`,
      );
    }
  });

  it("ignores an unmarked EU inference policy refusal without a usable model id", () => {
    const expected = {
      code: "MODEL_NOT_PERMITTED",
      message: "The selected model is not available under this project's inference policy.",
      status: 403,
    };
    for (const model of ["", 42, "a\nb", "<script>", "x".repeat(300)]) {
      assertEquals(
        parseProviderError({ code: "eu_inference_policy", model }).code,
        "EXTERNAL_SERVICE_ERROR",
      );
      assertEquals(parseKnownProblemBody({ code: "eu_inference_policy", model }), null);
      assertEquals(parseGatewayProblemBody({ code: "eu_inference_policy", model }), expected);
    }
  });

  it("does not blame the model for an EU inference policy refusal that names none", async () => {
    // The gateway also refuses provider-executed tools under this code, with
    // no model field; switching models would not help.
    const expected = {
      code: "INFERENCE_POLICY_DENIED",
      message:
        "This request is not permitted under this project's inference policy (EU-only inference).",
      status: 403,
    };
    assertEquals(
      parseProviderError({ code: "eu_inference_policy", error: "text" }).code,
      "EXTERNAL_SERVICE_ERROR",
    );
    const providerError = await buildProviderError(
      "openai",
      markVeryfrontGatewayResponse(
        new Response(
          JSON.stringify({
            error: "Provider-executed tools are disabled while EU-only inference is enabled",
            code: "eu_inference_policy",
          }),
          { status: 503 },
        ),
      ),
    );
    assertEquals(parseProviderError(providerError), expected);
  });

  it("ignores an EU inference policy code from an endpoint other than the gateway", async () => {
    const body = JSON.stringify({ code: "eu_inference_policy", model: "foo" });
    const overload = await buildProviderError("openai", new Response(body, { status: 503 }));
    const refusal = await buildProviderError("openai", new Response(body, { status: 403 }));

    assertEquals(parseProviderError(overload).code, "OVERLOADED_ERROR");
    assertEquals(parseProviderError(refusal).code, "agent-provider-auth-error");
  });

  it("keeps a real gateway overload as OVERLOADED_ERROR", async () => {
    for (
      const [provider, status] of [["openai", 503], ["anthropic", 529], ["anthropic", 503]] as const
    ) {
      const providerError = await buildProviderError(
        provider,
        new Response(JSON.stringify({ error: "Service unavailable" }), { status }),
      );
      assertEquals(parseProviderError(providerError), {
        code: "OVERLOADED_ERROR",
        message: "The LLM provider is currently overloaded",
      });
    }
  });

  it("does not expose provider text from recognized problem bodies", async () => {
    for (const slug of ["insufficient-credits", "resource-limit-exceeded"]) {
      const problem = {
        slug,
        error: "private prompt fragment",
        suggestion: "private provider diagnostic",
      };
      const expected = {
        code: slug === "insufficient-credits" ? "INSUFFICIENT_CREDITS" : "RESOURCE_LIMIT_EXCEEDED",
        message: slug === "insufficient-credits"
          ? "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan."
          : "Resource limit exceeded",
        status: 402,
      };

      assertEquals(parseProviderError(problem), expected);
      assertEquals(
        parseProviderError(
          await buildProviderError(
            "openai",
            new Response(JSON.stringify(problem), {
              status: 402,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
        expected,
      );
    }
  });

  it("parses gateway problem JSON strings and direct provider problem objects", () => {
    assertEquals(
      parseProviderError(JSON.stringify({
        slug: "insufficient-credits",
        suggestion: "Purchase additional credits or upgrade your subscription plan.",
      })),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
        status: 402,
      },
    );

    assertEquals(
      parseProviderError({
        slug: "resource-limit-exceeded",
        suggestion: "Reduce the request size.",
      }),
      {
        code: "RESOURCE_LIMIT_EXCEEDED",
        message: "Resource limit exceeded",
        status: 402,
      },
    );
  });

  it("preserves required and available credits for gateway credit failures", async () => {
    const responseBody = JSON.stringify({
      slug: "insufficient-credits",
      error: "Agent run credit limit exceeded",
      suggestion: "Start a new reviewed run or reduce the scope of this run.",
      balance: 57.25,
      required: 85.5,
    });
    const error = await buildProviderError(
      "openai",
      new Response(responseBody, {
        status: 402,
        headers: { "content-type": "application/json" },
      }),
    );

    assertEquals(parseProviderError(error), {
      code: "INSUFFICIENT_CREDITS",
      message:
        "Agent run credit limit exceeded: 85.5 credits required, 57.25 remaining. Start a new reviewed run or reduce the scope of this run.",
      status: 402,
    });

    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "AI credit limit exceeded",
        suggestion: "Purchase additional credits or upgrade your subscription plan.",
        balance: 12,
        required: 20,
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "AI credit limit exceeded: 20 credits required, 12 available. Purchase additional credits or upgrade your subscription plan.",
        status: 402,
      },
    );
  });

  it("keeps validated credit amounts without copying private problem text", () => {
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "private prompt fragment",
        suggestion: "private provider diagnostic",
        balance: 12,
        required: 20,
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "Insufficient AI credits: 20 credits required, 12 available. Purchase additional credits or upgrade your subscription plan.",
        status: 402,
      },
    );
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "Agent run credit limit exceeded: private prompt fragment",
        suggestion: "private provider diagnostic",
        balance: 57.25,
        required: 85.5,
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "Agent run credit limit exceeded: 85.5 credits required, 57.25 remaining. Start a new reviewed run or reduce the scope of this run.",
        status: 402,
      },
    );
  });

  it("accepts decimal-string credit amounts from the gateway", () => {
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "Agent run credit limit exceeded",
        suggestion: "Start a new reviewed run.",
        balance: "57.2500000000",
        required: "85.5000000000",
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "Agent run credit limit exceeded: 85.5 credits required, 57.25 remaining. Start a new reviewed run or reduce the scope of this run.",
        status: 402,
      },
    );
  });

  it("falls back safely when gateway credit values are invalid", () => {
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "Agent run credit limit exceeded",
        suggestion: "Start a new reviewed run.",
        balance: "57.25 credits",
        required: 85.5,
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message:
          "Agent run credit limit exceeded. Start a new reviewed run or reduce the scope of this run.",
        status: 402,
      },
    );

    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "AI credit limit exceeded",
        balance: 12,
        required: -1,
      }),
      {
        code: "INSUFFICIENT_CREDITS",
        message: "Insufficient AI credits",
        status: 402,
      },
    );
  });

  it("preserves guidance presence without requiring usable credit amounts", () => {
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "private provider detail",
        suggestion: "private provider guidance",
        balance: 12,
        required: -1,
      }).message,
      "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
    );
    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "Agent run credit limit exceeded",
      }).message,
      "Agent run credit limit exceeded",
    );
  });

  it("does not invoke credit detail accessors in direct problem bodies", () => {
    let accessorCalls = 0;
    const problem = {
      slug: "insufficient-credits",
      suggestion: "private provider guidance",
      get balance(): number {
        accessorCalls += 1;
        throw new Error("balance getter must not run");
      },
      get required(): number {
        accessorCalls += 1;
        throw new Error("required getter must not run");
      },
    };

    assertEquals(parseKnownProblemBody(problem), {
      code: "INSUFFICIENT_CREDITS",
      message:
        "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
      status: 402,
    });
    assertEquals(accessorCalls, 0);

    let propertyReads = 0;
    const unreadableProblem = new Proxy<Record<string, unknown>>({}, {
      get() {
        propertyReads += 1;
        throw new Error("property getter must not run");
      },
      getOwnPropertyDescriptor() {
        throw new Error("descriptor failure must be contained");
      },
    });

    assertEquals(parseKnownProblemBody(unreadableProblem), null);
    assertEquals(propertyReads, 0);
  });

  it("rejects revoked proxies without throwing from the direct problem parser", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    assertEquals(parseKnownProblemBody(proxy), null);
  });

  it("parses provider overload, rate-limit, context-length, and credit messages", () => {
    assertEquals(parseProviderError({ type: "overloaded_error", message: "Overloaded" }), {
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
    });
    assertEquals(parseProviderError({ type: "rate_limit_error" }), {
      code: "RATE_LIMITED",
      message: "Too many requests. Please wait a moment and try again.",
      status: 429,
    });
    assertEquals(parseProviderError("AI credit limit exceeded"), {
      code: "INSUFFICIENT_CREDITS",
      message: "Insufficient AI credits",
      status: 402,
    });
    assertEquals(parseProviderError("prompt is too long"), {
      code: "CONTEXT_LENGTH_EXCEEDED",
      message: "Conversation is too long",
    });
    for (const message of ["Context size has been exceeded.", "context length exceeded"]) {
      assertEquals(parseProviderError(message), {
        code: "CONTEXT_LENGTH_EXCEEDED",
        message: "Conversation is too long",
      });
    }
    assertEquals(
      parseProviderError(new Error("429 Too Many Requests")),
      {
        code: "RATE_LIMITED",
        message: "Too many requests. Please wait a moment and try again.",
        status: 429,
      },
      "a rate limit named only in the message text must still carry status 429",
    );
    assertEquals(
      parseProviderError("Provider is over capacity"),
      {
        code: "OVERLOADED_ERROR",
        message: "The LLM provider is currently overloaded",
      },
      "an overload named only in the message text must classify as OVERLOADED_ERROR",
    );
  });

  it("classifies provider spend limits separately from user credit balance", () => {
    const expected = {
      code: "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
      message:
        "The AI provider spend limit has been reached. Try again later or ask an administrator to raise the AI provider spend limit.",
      status: 402,
    };

    assertEquals(
      parseProviderError({
        slug: "insufficient-credits",
        error: "AI provider spend limit exceeded for the daily window.",
        suggestion: "Try again later or ask an administrator to raise the AI provider spend limit.",
        balance: 1,
        required: 2,
      }),
      expected,
    );

    assertEquals(
      parseProviderError(
        'veryfront-cloud request failed: {"slug":"insufficient-credits","error":"AI provider spend limit exceeded for the daily window.","suggestion":"Try again later or ask an administrator to raise the AI provider spend limit.","balance":1,"required":2}',
      ),
      expected,
    );
  });

  it("classifies workspace API usage limits without copying provider-controlled text", async () => {
    const expected = {
      code: "AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED",
      message:
        "The AI provider workspace API usage limit has been reached. Wait for the limit to reset, or ask an administrator to raise the workspace limit.",
      status: 502,
    };
    const body = {
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          "You have reached your specified workspace API usage limits. You will regain access on 2026-08-01 at 00:00 UTC. <TOKEN> <PROMPT>",
      },
    };
    const error = await buildProviderError(
      "anthropic",
      new Response(JSON.stringify(body), { status: 400 }),
    );

    assertEquals(parseProviderError(error), expected);
    assertEquals(parseProviderError({ lastError: error }), expected);
    assertEquals(parseProviderError(new Error(expected.message)), expected);
    assertEquals(error.message, "Provider request failed with status 400");
    assertEquals(Object.keys(error).includes("responseBody"), false);
  });

  it("does not misclassify unrelated workspace or usage-limit failures", async () => {
    for (
      const message of [
        "Workspace API usage limits are configured.",
        "You have reached the maximum workspace count.",
        "You have reached your specified API usage limits.",
        "Workspace API usage limits could not be loaded. <TOKEN>",
      ]
    ) {
      const error = await buildProviderError(
        "anthropic",
        new Response(
          JSON.stringify({
            error: { type: "invalid_request_error", message },
          }),
          { status: 400 },
        ),
      );
      // Not a workspace or usage limit: only the status and the allowlisted type.
      assertEquals(parseProviderError(error), {
        code: "PROVIDER_REQUEST_REJECTED",
        message: "The model provider rejected the request with HTTP 400 (invalid_request_error).",
        status: 400,
      });
    }
  });

  it("classifies upstream provider billing failures separately from user credits", () => {
    const expected = {
      code: "AI_PROVIDER_BILLING_ERROR",
      message:
        "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
      status: 502,
    };

    assertEquals(
      parseProviderError({
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
        },
      }),
      expected,
    );

    assertEquals(
      parseProviderError(
        'veryfront-cloud request failed: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_test"}',
      ),
      expected,
    );
  });

  it("classifies unsupported assistant prefill provider rejections as model capability errors", () => {
    const expected = {
      code: "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
      message:
        "The selected model does not support assistant-message prefill. Start a new user message or choose a compatible model.",
    };

    assertEquals(
      parseProviderError({
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "This model does not support assistant message prefill. The conversation must end with a user message.",
        },
      }),
      expected,
    );

    assertEquals(
      parseProviderError(
        'veryfront-cloud request failed: {"type":"error","error":{"type":"invalid_request_error","message":"This model does not support assistant message prefill. The conversation must end with a user message."}}',
      ),
      expected,
    );
  });

  it("classifies invalid Veryfront schema errors as project code validation failures", () => {
    const expected = {
      code: "PROJECT_SCHEMA_ERROR",
      message:
        "Project code has an invalid Veryfront schema. Update the schema to use defineSchema(), then run the agent again.",
    };

    assertEquals(
      parseProviderError(new Error("Invalid Veryfront schema: use defineSchema()")),
      expected,
    );
    assertEquals(
      parseProviderError({ responseBody: "Invalid Veryfront schema: use defineSchema()" }),
      expected,
    );
  });

  it("classifies provider assistant-prefill rejections", () => {
    const expected = {
      code: "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
      message:
        "The selected model does not support assistant-message prefill. Start a new user message or choose a compatible model.",
    };

    assertEquals(
      parseProviderError({
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "This model does not support assistant message prefill. The conversation must end with a user message.",
          },
          request_id: "req_test",
        }),
      }),
      expected,
    );

    assertEquals(
      parseProviderError(
        "veryfront-cloud request failed: " + JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "This model does not support assistant message prefill. The conversation must end with a user message.",
          },
        }),
      ),
      expected,
    );

    assertEquals(
      parseProviderError({
        lastError: {
          responseBody: JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message:
                "This model does not support assistant message prefill. The conversation must end with a user message.",
            },
          }),
        },
      }),
      expected,
    );
  });

  it("guards cyclic nested provider error envelopes", () => {
    const cyclicError: Record<string, unknown> = {};
    cyclicError.error = cyclicError;

    assertEquals(parseProviderError(cyclicError), {
      code: "EXTERNAL_SERVICE_ERROR",
      message: "LLM provider service error",
    });
  });

  it("does not overmatch unrelated invalid request messages", () => {
    assertEquals(
      parseProviderError({
        type: "invalid_request_error",
        message: "The conversation must end with a user message before tool output.",
      }),
      {
        code: "EXTERNAL_SERVICE_ERROR",
        message: "LLM provider service error",
      },
    );
  });

  it("walks nested lastError chains without stack overflows or cycles", () => {
    const errorA: Record<string, unknown> = { message: "outer", lastError: null };
    const errorB: Record<string, unknown> = { message: "inner", lastError: errorA };
    errorA.lastError = errorB;

    assertEquals(parseProviderError(errorA), {
      code: "EXTERNAL_SERVICE_ERROR",
      message: "LLM provider service error",
    });

    assertEquals(
      parseProviderError({
        lastError: { lastError: { type: "overloaded_error", message: "Overloaded" } },
      }),
      {
        code: "OVERLOADED_ERROR",
        message: "The LLM provider is currently overloaded",
      },
    );
  });

  it("extracts a bounded JSON error envelope from decorated log text", () => {
    assertEquals(
      parseProviderError(
        'request {attempt=1} failed: {"slug":"resource-limit-exceeded","suggestion":"Reduce the request size."} [request_id=req_test]',
      ),
      {
        code: "RESOURCE_LIMIT_EXCEEDED",
        message: "Resource limit exceeded",
        status: 402,
      },
    );
  });

  it("bounds deeply nested acyclic provider error envelopes", () => {
    let nestedError: Record<string, unknown> = {
      type: "overloaded_error",
      message: "Too deep to trust",
    };
    let nestedLastError: Record<string, unknown> = {
      type: "overloaded_error",
      message: "Too deep to trust",
    };
    for (let depth = 0; depth < 10_000; depth++) {
      nestedError = { error: nestedError };
      nestedLastError = { lastError: nestedLastError };
    }

    const expected = {
      code: "EXTERNAL_SERVICE_ERROR",
      message: "LLM provider service error",
    };
    assertEquals(parseProviderError(nestedError), expected);
    assertEquals(parseProviderError(nestedLastError), expected);
  });

  describe("structured-output schema rejections", () => {
    it("preserves actionable OpenAI schema errors through HTTP and hosted runtime boundaries", async () => {
      const error = await buildProviderError(
        "openai",
        new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "invalid_json_schema",
              param: "text.format.schema",
              message: "Unsupported schema keyword containing <REDACTED>",
            },
          }),
          { status: 400 },
        ),
      );
      const expected = {
        code: "OUTPUT_SCHEMA_INVALID",
        message:
          "The model provider rejected the outputSchema. Use a root object with supported JSON Schema keywords. " +
          "For strict output, set additionalProperties: false on every object and include every property in required.",
      };
      assertEquals(parseProviderError(error), expected);
      assertEquals(parseProviderError({ lastError: error }), expected);
      assertEquals(executorModelFailure(error), { type: "failure", code: "OUTPUT_SCHEMA_INVALID" });
      assertEquals(parseProviderError(createExecutorModelFailure("OUTPUT_SCHEMA_INVALID")), {
        ...expected,
        status: 400,
      });
    });

    it("keeps invalid function parameters and unknown schema errors generic", () => {
      for (const code of ["invalid_function_parameters", "unknown_schema_error"]) {
        assertEquals(
          parseProviderError({
            error: { type: "invalid_request_error", code, message: "Unsupported schema keyword" },
          }),
          { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
        );
      }
    });

    /** An error carrying `body` the way buildProviderError attaches it. */
    function providerError(body: unknown): Error {
      const error = new Error("Provider request failed with status 400");
      Object.defineProperty(error, "responseBody", {
        value: JSON.stringify(body),
        enumerable: false,
      });
      return error;
    }

    const OPEN_OBJECT_REJECTION = {
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          "output_config.format.schema: For 'object' type, 'additionalProperties' must be explicitly set to false",
      },
    };

    const EXPECTED = {
      code: "OUTPUT_SCHEMA_NOT_CLOSED",
      message:
        "The provider rejected the output schema because an object in it allows additional properties. " +
        "Set additionalProperties: false on that object -- add .strict() if the outputSchema was " +
        "built with defineSchema(), or set the property directly on a raw JSON Schema.",
    };

    it("names the schema requirement instead of a generic service error", () => {
      // Without a mapping this lands on EXTERNAL_SERVICE_ERROR ("LLM provider
      // service error"), which points nowhere: the caller cannot tell that
      // their own outputSchema is what needs changing.
      assertEquals(parseProviderError(providerError(OPEN_OBJECT_REJECTION)), EXPECTED);
    });

    it("matches OpenAI's wording for the same rejection", () => {
      assertEquals(
        parseProviderError(providerError({
          error: {
            type: "invalid_request_error",
            message:
              "Invalid schema for response_format 'Person': In context=(), 'additionalProperties' is required to be supplied and to be false.",
          },
        })),
        EXPECTED,
      );
    });

    it("does not claim a tool schema rejection is about the output schema", () => {
      // Providers reject open objects in tool/function schemas with a nearly
      // identical sentence. Sending the caller to fix `outputSchema` would be
      // pointing at the wrong schema entirely.
      assertEquals(
        parseProviderError(providerError({
          error: {
            type: "invalid_request_error",
            message:
              "Invalid schema for function 'lookup': In context=(), 'additionalProperties' is required to be supplied and to be false.",
          },
        })),
        { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
      );
    });

    it("gives raw JSON Schema callers a remediation they can apply", () => {
      // `.strict()` exists only on schema-builder objects; outputSchema also
      // accepts a plain JSON Schema, where the fix is the property itself.
      const { message } = parseProviderError(providerError(OPEN_OBJECT_REJECTION));
      assertEquals(message.includes("additionalProperties: false"), true);
      assertEquals(message.includes(".strict()"), true);
    });

    it("does not echo the provider's raw message", () => {
      // The curated message is the whole point of this layer: provider bodies
      // can quote request content, so they never reach the caller verbatim.
      const parsed = parseProviderError(providerError(OPEN_OBJECT_REJECTION));
      assertEquals(parsed.message.includes("output_config.format.schema"), false);
    });

    it("matches when the rejection arrives as a bare error message", () => {
      // The body is only preserved for a structured 400. An unparsed shape, a
      // truncated read, or a provider whose envelope carries no
      // `invalid_request_error` type reaches here as a plain Error instead.
      assertEquals(
        parseProviderError(
          new Error(
            "Invalid schema for response_format 'Person': In context=(), 'additionalProperties' is required to be supplied and to be false.",
          ),
        ),
        EXPECTED,
      );
    });

    it("does not claim a bare tool schema error is about the output schema", () => {
      assertEquals(
        parseProviderError(
          new Error(
            "Invalid schema for function 'lookup': In context=(), 'additionalProperties' is required to be supplied and to be false.",
          ),
        ),
        { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
      );
    });

    describe("through the real buildProviderError", () => {
      function jsonResponse(status: number, body: unknown): Response {
        return new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      }

      it("classifies an Anthropic rejection end to end", async () => {
        // The hand-built responseBody in the tests above bypasses the real
        // preservation criteria. This one goes through them.
        const error = await buildProviderError(
          "anthropic",
          jsonResponse(400, OPEN_OBJECT_REJECTION),
        );

        assertEquals(error.message, "Provider request failed with status 400");
        assertEquals(parseProviderError(error), EXPECTED);
      });

      it("classifies a Google rejection end to end", async () => {
        // Google's envelope is `{error:{code,status,message}}` with no `type`
        // at all, so both halves have to recognise `INVALID_ARGUMENT`: the
        // body is preserved for classification, and the classifier reads the
        // shape it arrives in. Either half alone leaves this on the generic
        // path.
        const error = await buildProviderError(
          "google",
          jsonResponse(400, {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message:
                "Invalid schema for response_format: 'additionalProperties' is required to be supplied and to be false.",
            },
          }),
        );

        assertEquals(error.message, "Provider request failed with status 400");
        assertEquals(parseProviderError(error), EXPECTED);
      });

      it("reaches the rest of the curated mappings from Google's envelope too", async () => {
        // The gap was never specific to the output-schema mapping: with the
        // body dropped, *every* curated mapping was unreachable for Google.
        // A second mapping proves the whole family is now in reach, not one
        // special-cased sentence.
        const error = await buildProviderError(
          "google",
          jsonResponse(400, {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: "This model does not support assistant message prefill.",
            },
          }),
        );

        assertEquals(parseProviderError(error), {
          code: "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
          message:
            "The selected model does not support assistant-message prefill. Start a new user message or choose a compatible model.",
        });
      });

      it("still drops a 400 whose envelope names no rejection reason", async () => {
        // Widening preservation stays per recognised envelope. A 400 that
        // identifies itself as something else is retained no more than before,
        // so provider bodies are not blanket-retained by status alone.
        const error = await buildProviderError(
          "google",
          jsonResponse(400, {
            error: {
              code: 400,
              status: "UNKNOWN",
              message: "private provider payload <TOKEN>",
            },
          }),
        );

        assertEquals(error.responseBody, undefined);
        assertEquals(JSON.stringify(error).includes("<TOKEN>"), false);
        // Only the status reaches the message: "UNKNOWN" is not an allowlisted field.
        assertEquals(parseProviderError(error), {
          code: "PROVIDER_REQUEST_REJECTED",
          message: "The model provider rejected the request with HTTP 400.",
          status: 400,
        });
      });

      it("does not echo a preserved Google body into the message", async () => {
        // The preserved body is classification-only. Widening what gets
        // retained must not widen what the caller is shown.
        const error = await buildProviderError(
          "google",
          jsonResponse(400, {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: "Invalid schema for response_format: private payload <TOKEN>",
            },
          }),
        );

        assertEquals(error.message, "Provider request failed with status 400");
        assertEquals(error.message.includes("<TOKEN>"), false);
        assertEquals(Object.keys(error).includes("responseBody"), false);
        assertEquals(JSON.stringify(error).includes("<TOKEN>"), false);
      });
    });

    it("leaves an unrelated invalid_request_error on the generic path", () => {
      assertEquals(
        parseProviderError(providerError({
          type: "error",
          error: { type: "invalid_request_error", message: "something else entirely" },
        })),
        { code: "EXTERNAL_SERVICE_ERROR", message: "LLM provider service error" },
      );
    });
  });
  describe("credit limit kind", () => {
    const creditProblem = {
      slug: "insufficient-credits",
      error: "AI credit limit exceeded",
      suggestion: "Purchase additional credits or upgrade your subscription plan.",
      balance: 12,
      required: 20,
    };
    const creditError = {
      code: "INSUFFICIENT_CREDITS",
      message:
        "AI credit limit exceeded: 20 credits required, 12 available. Purchase additional credits or upgrade your subscription plan.",
      status: 402,
    };

    function gatewayCreditError(body: unknown) {
      return buildProviderError(
        "anthropic",
        markVeryfrontGatewayResponse(
          new Response(JSON.stringify(body), {
            status: 402,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }

    for (const kind of ["account_balance", "agent_run", "provider_spend"] as const) {
      it(`keeps limit.kind ${kind} from a gateway 402 next to the curated message`, async () => {
        const error = await gatewayCreditError({ ...creditProblem, limit: { kind } });

        assertEquals(parseProviderError(error), { ...creditError, limit: { kind } });
        assertEquals(
          parseProviderError(createRuntimeProviderStreamFailure(error)),
          { ...creditError, limit: { kind } },
        );
      });
    }

    for (
      const [code, kind] of [
        ["insufficient-credits", "account_balance"],
        ["agent-run-credit-limit", "agent_run"],
        ["provider-spend-limit", "provider_spend"],
      ] as const
    ) {
      it(`keeps the neutral gateway 402 code ${code} as limit.kind`, async () => {
        const response = await withMockFetch(
          () =>
            Promise.resolve(
              Response.json({ error: { code, message: "Limit reached" } }, { status: 402 }),
            ),
          () => {
            const base = "https://api.veryfront.com/ai/v1";
            const gateway = createVeryfrontCloudFetch("vf_test_provider", base, undefined, {
              wireModelProvider: "openai",
            });
            return gateway(`${base}/chat/completions`, {
              method: "POST",
              body: JSON.stringify({ model: "gpt-5.5" }),
            });
          },
        );
        const error = await buildProviderError("openai", response);
        assertEquals(parseProviderError(error).limit, { kind });
        assertEquals(parseProviderError(createRuntimeProviderStreamFailure(error)).limit, { kind });
      });
    }

    it("keeps the gateway kind when the spend guard names its window", async () => {
      const problem = {
        ...creditProblem,
        error: "AI provider spend limit exceeded for the daily window.",
        suggestion: "Try again later or ask an administrator to raise the AI provider spend limit.",
      };
      const legacy = parseProviderError(await gatewayCreditError(problem));
      assertEquals(legacy.code, "AI_PROVIDER_SPEND_LIMIT_EXCEEDED");
      assertEquals(Object.hasOwn(legacy, "limit"), false);

      const error = await gatewayCreditError({
        ...problem,
        limit: { kind: "provider_spend", privateDetail: "discard" },
      });
      const expected = { ...legacy, limit: { kind: "provider_spend" } } as const;
      assertEquals(parseProviderError(error), expected);
      assertEquals(parseProviderError(createRuntimeProviderStreamFailure(error)), expected);
      assertEquals(
        parseProviderError(await gatewayCreditError({ ...problem, limit: { kind: "unknown" } })),
        legacy,
      );
    });

    it("leaves a 402 without limit exactly as before", async () => {
      const parsed = parseProviderError(await gatewayCreditError(creditProblem));

      assertEquals(parsed, creditError);
      assertEquals(Object.hasOwn(parsed, "limit"), false);
    });

    it("drops an unknown or malformed limit instead of forwarding it", async () => {
      for (
        const limit of [
          { kind: "private_kind" },
          { kind: 3 },
          "agent_run",
          ["agent_run"],
          null,
          {},
        ]
      ) {
        const parsed = parseProviderError(await gatewayCreditError({ ...creditProblem, limit }));
        assertEquals(parsed, creditError);
        assertEquals(Object.hasOwn(parsed, "limit"), false);
      }
    });

    it("copies only the kind, not other fields of the gateway limit", async () => {
      const parsed = parseProviderError(
        await gatewayCreditError({
          ...creditProblem,
          limit: { kind: "agent_run", runId: "private-run-id" },
        }),
      );

      assertEquals(parsed.limit, { kind: "agent_run" });
    });
  });
});
