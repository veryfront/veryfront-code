import { readRuntimeProviderStreamFailureCause } from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { safeJsonParse } from "#veryfront/utils/json.ts";
import {
  ProviderError,
  ProviderOutputTruncatedError,
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestTooLargeError,
  ProviderStreamProtocolError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import {
  formatProviderRequestRejection,
  PROVIDER_REQUEST_REJECTED_CODE,
} from "#veryfront/provider/runtime-loader/provider-error-diagnostic.ts";
import { readRuntimeCost } from "#veryfront/provider/runtime-usage.ts";
import {
  ACCOUNT_MODEL_DENIED_ERROR,
  AGENT_PROVIDER_AUTH_ERROR,
  AI_PROVIDER_BILLING_ERROR,
  AI_PROVIDER_SPEND_CHECK_UNAVAILABLE_ERROR,
  AI_PROVIDER_SPEND_LIMIT_ERROR,
  AI_PROVIDER_WORKSPACE_LIMIT_ERROR,
  GATEWAY_PROJECT_REQUIRED_ERROR,
  INFERENCE_POLICY_DENIED_ERROR,
  KEY_MODEL_DENIED_ERROR,
  MODEL_NOT_PERMITTED_ERROR,
  MODEL_UNSUPPORTED_ASSISTANT_PREFILL_ERROR,
  OUTPUT_SCHEMA_INVALID_ERROR,
  OUTPUT_SCHEMA_NOT_CLOSED_ERROR,
  PROJECT_SCHEMA_ERROR,
  PROVIDER_OUTPUT_TRUNCATED_ERROR,
  PROVIDER_STREAM_PROTOCOL_ERROR,
  registeredProviderFailure,
  REQUEST_TOO_LARGE_ERROR,
} from "./provider-error-registry.ts";
import { type CreditLimit, isCreditLimitKind } from "./credit-limit.ts";
export { safeJsonParse };
export type { SafeJsonParseResult } from "#veryfront/utils/json.ts";

/** Error shape for parsed provider. */
export interface ParsedProviderError {
  code: string;
  message: string;
  status?: number;
  /** Which credit limit refused the request, when the gateway named one. */
  limit?: CreditLimit;
}

// Re-exported from the dependency-free leaf so this module stays the one place
// provider error consumers import from, while a client-bundled module can take
// the kind set without pulling the provider HTTP loader in behind it.
export { CREDIT_LIMIT_KINDS, isCreditLimitKind } from "./credit-limit.ts";
export type { CreditLimit, CreditLimitKind } from "./credit-limit.ts";

/**
 * Reads `limit.kind` from a gateway problem body. Only a known kind is kept,
 * as a fresh object, so no other provider-controlled field crosses over.
 */
function readCreditLimit(body: Record<string, unknown>): CreditLimit | undefined {
  const limit = getOwnDataProperty(body, "limit");
  if (!isErrorRecord(limit)) return undefined;
  const kind = getOwnDataProperty(limit, "kind");
  return isCreditLimitKind(kind) ? { kind } : undefined;
}

const DEFAULT_EXTERNAL_SERVICE_ERROR = {
  code: "EXTERNAL_SERVICE_ERROR",
  message: "LLM provider service error",
} as const;

const MAX_PROVIDER_ERROR_DEPTH = 64;
const MAX_PROVIDER_ERROR_TEXT_CHARS = 256 * 1024;
const MAX_EMBEDDED_JSON_CANDIDATES = 32;
const arrayIsArray = Array.isArray;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;

function isErrorRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  try {
    return !arrayIsArray(value);
  } catch {
    return false;
  }
}

function getOwnDataProperty(
  value: Record<string, unknown>,
  key: PropertyKey,
): unknown {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && objectHasOwn(descriptor, "value")
      ? descriptor.value
      : undefined;
  } catch {
    return undefined;
  }
}

function parseErrorJson(value: string): unknown | null {
  if (value.length > MAX_PROVIDER_ERROR_TEXT_CHARS) {
    return null;
  }
  const parsed = safeJsonParse(value);
  return parsed.ok ? parsed.value : null;
}

function findJsonObjectEnd(value: string, startIndex: number): number | null {
  const closingTokens: string[] = ["}"];
  let inString = false;
  let escaped = false;

  const consumeStringCharacter = (character: string): void => {
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === '"') {
      inString = false;
    }
  };

  for (let index = startIndex + 1; index < value.length; index++) {
    const character = value[index]!;
    if (inString) {
      consumeStringCharacter(character);
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === "{") {
      closingTokens.push("}");
    } else if (character === "[") {
      closingTokens.push("]");
    } else if (character === "}" || character === "]") {
      if (closingTokens.at(-1) !== character) {
        return null;
      }
      closingTokens.pop();
      if (closingTokens.length === 0) {
        return index + 1;
      }
    }
  }

  return null;
}

function parseEmbeddedErrorJson(value: string): unknown | null {
  const boundedValue = value.slice(0, MAX_PROVIDER_ERROR_TEXT_CHARS);
  let candidateCount = 0;

  for (let startIndex = 0; startIndex < boundedValue.length; startIndex++) {
    if (boundedValue[startIndex] !== "{") {
      continue;
    }
    candidateCount += 1;
    if (candidateCount > MAX_EMBEDDED_JSON_CANDIDATES) {
      return null;
    }

    const endIndex = findJsonObjectEnd(boundedValue, startIndex);
    if (endIndex === null) {
      continue;
    }

    const parsed = parseErrorJson(boundedValue.slice(startIndex, endIndex));
    if (parsed !== null) {
      return parsed;
    }
  }

  return null;
}

function formatCreditProblemMessage(
  balance: unknown,
  required: unknown,
  error: string | null,
  hasSuggestion: boolean,
): string {
  const isRunLimit = error?.toLowerCase().includes("agent run credit limit") ?? false;
  const fallback = isRunLimit ? "Agent run credit limit exceeded" : "Insufficient AI credits";
  const suggestion = isRunLimit
    ? "Start a new reviewed run or reduce the scope of this run."
    : "Purchase additional credits or upgrade your subscription plan.";
  const availableCredits = readRuntimeCost(balance);
  const requiredCredits = readRuntimeCost(required);
  if (availableCredits === undefined || requiredCredits === undefined) {
    return hasSuggestion ? `${fallback}. ${suggestion}` : fallback;
  }

  const summary = error === "AI credit limit exceeded" ? "AI credit limit exceeded" : fallback;
  const availability = isRunLimit ? "remaining" : "available";
  return `${summary}: ${requiredCredits} credits required, ${availableCredits} ${availability}.${
    hasSuggestion ? ` ${suggestion}` : ""
  }`;
}

/** Model ids the policy refusal may echo; anything else gets the fixed wording. */
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

function inferencePolicyError(model: unknown): ParsedProviderError {
  // Without a model the refusal is about something else in the request (the
  // gateway also refuses provider-executed tools under this code).
  if (model === undefined) return { ...INFERENCE_POLICY_DENIED_ERROR };
  if (typeof model !== "string" || !SAFE_MODEL_ID.test(model)) {
    return { ...MODEL_NOT_PERMITTED_ERROR };
  }
  return {
    ...MODEL_NOT_PERMITTED_ERROR,
    message:
      `Model "${model}" is not available under this project's inference policy (EU-only inference).`,
  };
}

/** Parses known problem bodies without exposing provider-controlled text. */
export function parseKnownProblemBody(body: unknown): ParsedProviderError | null {
  return parseKnownProblemBodyInternal(body, false);
}

/** Parses a problem body after the provider runtime marked it as gateway-originated. */
export function parseGatewayProblemBody(body: unknown): ParsedProviderError | null {
  return parseKnownProblemBodyInternal(body, true);
}

function parseKnownProblemBodyInternal(
  body: unknown,
  allowInferencePolicy: boolean,
): ParsedProviderError | null {
  if (!isErrorRecord(body)) {
    return null;
  }

  // The Veryfront Cloud gateway refuses a request's project with this
  // structured code. Its wording is fixed locally, never copied.
  if (getOwnDataProperty(body, "code") === "gateway_project_required") {
    return { ...GATEWAY_PROJECT_REQUIRED_ERROR };
  }

  if (allowInferencePolicy) {
    switch (getOwnDataProperty(body, "code")) {
      case "account-model-denied":
        return { ...ACCOUNT_MODEL_DENIED_ERROR };
      case "policy-model-denied":
        return { ...MODEL_NOT_PERMITTED_ERROR };
      case "key-model-denied":
        return { ...KEY_MODEL_DENIED_ERROR };
    }
  }

  // The gateway refuses a request its EU-only inference policy cannot serve,
  // naming the model when the model is the reason. Retrying cannot succeed,
  // whatever status an older gateway sent (503).
  if (allowInferencePolicy && getOwnDataProperty(body, "code") === "eu_inference_policy") {
    return inferencePolicyError(getOwnDataProperty(body, "model"));
  }

  if (
    allowInferencePolicy &&
    getOwnDataProperty(body, "code") === "ai_provider_spend_check_unavailable"
  ) {
    return { ...AI_PROVIDER_SPEND_CHECK_UNAVAILABLE_ERROR };
  }

  const slugValue = getOwnDataProperty(body, "slug");
  const errorValue = getOwnDataProperty(body, "error");
  const suggestionValue = getOwnDataProperty(body, "suggestion");
  const slug = typeof slugValue === "string" ? slugValue : null;
  const error = typeof errorValue === "string" ? errorValue : null;
  const suggestion = typeof suggestionValue === "string" ? suggestionValue : null;
  const normalizedProblemText = `${error ?? ""} ${suggestion ?? ""}`.toLowerCase();

  if (normalizedProblemText.includes("ai provider spend limit")) {
    const limit = readCreditLimit(body);
    return limit ? { ...AI_PROVIDER_SPEND_LIMIT_ERROR, limit } : AI_PROVIDER_SPEND_LIMIT_ERROR;
  }

  if (slug === "insufficient-credits" || error === "AI credit limit exceeded") {
    const limit = readCreditLimit(body);
    // A gateway spend cap can carry legacy provider amounts in balance and required.
    if (allowInferencePolicy && limit?.kind === "provider_spend") {
      return { ...AI_PROVIDER_SPEND_LIMIT_ERROR, limit };
    }
    return {
      code: "INSUFFICIENT_CREDITS",
      message: formatCreditProblemMessage(
        getOwnDataProperty(body, "balance"),
        getOwnDataProperty(body, "required"),
        error,
        Boolean(suggestion),
      ),
      status: 402,
      ...(limit ? { limit } : {}),
    };
  }

  if (slug === "resource-limit-exceeded") {
    return {
      code: "RESOURCE_LIMIT_EXCEEDED",
      message: "Resource limit exceeded",
      status: 402,
    };
  }

  return null;
}

// ─── Message-text heuristics ─────────────────────────────────────────────────
// The functions below classify provider errors by matching natural-language
// substrings in error messages. This is intentional: providers often do not
// include structured error codes in all response shapes, so text matching is
// the only reliable signal. Keep these as the fallback path — wherever the
// provider DOES return a structured `type` field (e.g. Anthropic's `body.type`)
// the structured code is preferred (handled above in parseKnownProviderBody).
//
// MAINTENANCE: If a provider rewords an error message, the affected check will
// silently fall back to EXTERNAL_SERVICE_ERROR. Update the relevant substring
// list and add a test case when that happens.

/** Returns true when the normalizedMessage indicates a credit or spend limit error. */
export function isCreditLimitMessage(normalizedMessage: string): boolean {
  return (
    normalizedMessage.includes("credit limit") ||
    normalizedMessage.includes("insufficient credits") ||
    normalizedMessage.includes("insufficient-credits") ||
    normalizedMessage.includes("payment required")
  );
}

/**
 * Wordings that identify a rejection as being about the *structured output*
 * schema rather than a tool or function schema. Providers reject open objects
 * in both, with near-identical sentences:
 *
 *   output_config.format.schema: For 'object' type, 'additionalProperties'
 *     must be explicitly set to false                              (Anthropic)
 *   Invalid schema for response_format 'X': ... 'additionalProperties' is
 *     required to be supplied and to be false                         (OpenAI)
 *   Invalid schema for function 'X': ... 'additionalProperties' is
 *     required to be supplied and to be false            (OpenAI, tool schema)
 *
 * Only the first two are about `outputSchema`. Without this discriminator the
 * third is mislabeled and the caller is sent to fix the wrong schema.
 */
const STRUCTURED_OUTPUT_MARKERS = ["output_config", "response_format", "output schema"];

/**
 * Detects a provider rejecting the structured-output schema because an object
 * in it does not set `additionalProperties: false`.
 *
 * The caller's own `outputSchema` is what has to change, so this is worth
 * naming rather than collapsing into a generic service error. Matched on the
 * pieces the wording is built from -- the property name, the closure
 * requirement, and a structured-output marker -- rather than a fixed sentence,
 * which providers reword.
 */
function isOpenObjectSchemaRejection(message: string): boolean {
  const normalizedMessage = message.toLowerCase();
  if (!normalizedMessage.includes("additionalproperties")) return false;
  if (!normalizedMessage.includes("false") && !normalizedMessage.includes("required")) return false;
  return STRUCTURED_OUTPUT_MARKERS.some((marker) => normalizedMessage.includes(marker));
}

function isAssistantPrefillUnsupportedMessage(message: string): boolean {
  const normalizedMessage = message.toLowerCase();
  const mentionsAssistantPrefill = normalizedMessage.includes("assistant message prefill") ||
    normalizedMessage.includes("assistant-message prefill") ||
    (
      normalizedMessage.includes("assistant") &&
      normalizedMessage.includes("prefill")
    );
  const rejectsAssistantPrefill = normalizedMessage.includes("does not support") ||
    normalizedMessage.includes("unsupported") ||
    normalizedMessage.includes("conversation must end with a user message");
  return mentionsAssistantPrefill && rejectsAssistantPrefill;
}

// Match both the provider rejection and the curated text that crosses child-run
// boundaries. Return only curated wording; provider messages may echo secrets.
function isProviderWorkspaceLimitMessage(normalizedMessage: string): boolean {
  return normalizedMessage.includes("workspace api usage limit") &&
    (normalizedMessage.includes("have reached") || normalizedMessage.includes("has been reached"));
}

// Detects provider-side billing errors reported via invalid_request_error messages.
// Requires three independent signals to reduce false positives: the message must
// mention (a) a known provider API, (b) billing/account, and (c) low credit balance.
// If any provider stops including all three signals, this silently returns false —
// the call site falls through to EXTERNAL_SERVICE_ERROR, which is the safe default.
function isProviderBillingMessage(normalizedMessage: string): boolean {
  const mentionsProviderApi = normalizedMessage.includes("anthropic api") ||
    normalizedMessage.includes("openai api") ||
    normalizedMessage.includes("google api") ||
    normalizedMessage.includes("mistral api");
  const mentionsProviderBilling = normalizedMessage.includes("plans & billing") ||
    normalizedMessage.includes("provider billing") ||
    normalizedMessage.includes("provider account");
  const mentionsProviderCredits = normalizedMessage.includes("credit balance is too low") ||
    normalizedMessage.includes("provider credits");

  return mentionsProviderApi && mentionsProviderCredits && mentionsProviderBilling;
}

/**
 * Google's canonical `google.rpc.Code` for a request the API rejected as
 * malformed. Its envelope is `{error:{code,status,message}}` and carries no
 * `type` at all, so without this the whole curated mapping below -- billing,
 * assistant prefill, output schema, context length -- is unreachable for
 * Google, and every one of its 400s reports as a generic service error
 * whatever actually went wrong.
 *
 * Mirrored by the preservation criteria in
 * `src/provider/runtime-loader/provider-http.ts`, which decides whether the
 * body reaches this function at all.
 */
const GOOGLE_INVALID_ARGUMENT_STATUS = "INVALID_ARGUMENT";

/** Whether an error record says the request itself was rejected as invalid. */
function isInvalidRequestEnvelope(body: Record<string, unknown>): boolean {
  return body.type === "invalid_request_error" ||
    body.status === GOOGLE_INVALID_ARGUMENT_STATUS;
}

/**
 * Maps the wording of a rejected request onto a curated error.
 *
 * Shared by every envelope that carries that meaning, whichever key it uses to
 * say so, so a provider is reachable by all of these mappings or none of them
 * -- never the per-mapping patchwork that made the same rejection legible from
 * Anthropic and opaque from Google.
 */
function classifyInvalidRequestMessage(message: string): ParsedProviderError | null {
  const normalizedMessage = message.toLowerCase();
  if (isProviderWorkspaceLimitMessage(normalizedMessage)) {
    return AI_PROVIDER_WORKSPACE_LIMIT_ERROR;
  }
  if (isProviderBillingMessage(normalizedMessage)) {
    return AI_PROVIDER_BILLING_ERROR;
  }
  if (isAssistantPrefillUnsupportedMessage(message)) {
    return MODEL_UNSUPPORTED_ASSISTANT_PREFILL_ERROR;
  }
  if (isOpenObjectSchemaRejection(message)) {
    return OUTPUT_SCHEMA_NOT_CLOSED_ERROR;
  }
  if (normalizedMessage.includes("too long")) {
    return { code: "CONTEXT_LENGTH_EXCEEDED", message: "Conversation is too long" };
  }
  return null;
}

function classifyInvalidRequestBody(
  body: Record<string, unknown> & { message: string },
): ParsedProviderError | null {
  const classified = classifyInvalidRequestMessage(body.message);
  if (classified) {
    return classified;
  }
  // OpenAI uses invalid_json_schema for output formats, while invalid tool
  // schemas use invalid_function_parameters. Keep the upstream text private.
  if (body.code === "invalid_json_schema") {
    return OUTPUT_SCHEMA_INVALID_ERROR;
  }
  return null;
}

/** The code the Veryfront Cloud gateway gives a request too large for the per-minute token limit. */
const REQUEST_TOO_LARGE_TOKENS_CODE = "request_too_large_tokens";

function parseKnownProviderBody(
  body: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  parseProblemBody: typeof parseKnownProblemBody = parseKnownProblemBody,
): ParsedProviderError | null {
  if (depth >= MAX_PROVIDER_ERROR_DEPTH) {
    return null;
  }

  const problemMatch = parseProblemBody(body);
  if (problemMatch) {
    return problemMatch;
  }

  if (!isErrorRecord(body)) {
    return null;
  }

  if (seen.has(body)) {
    return null;
  }
  seen.add(body);

  if (isErrorRecord(body.error)) {
    const nestedError = parseKnownProviderBody(body.error, seen, depth + 1, parseProblemBody);
    if (nestedError) {
      return nestedError;
    }
  }

  if (body.type === "overloaded_error") {
    return {
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
    };
  }

  // Before the rate-limit type: the gateway keeps a refusal of one request too
  // large for the per-minute token limit inside a rate-limit envelope.
  if (body.code === REQUEST_TOO_LARGE_TOKENS_CODE) {
    return { ...REQUEST_TOO_LARGE_ERROR };
  }

  if (body.type === "rate_limit_error") {
    return {
      code: "RATE_LIMITED",
      message: "Too many requests. Please wait a moment and try again.",
      status: 429,
    };
  }

  if (body.type === "api_error") {
    return DEFAULT_EXTERNAL_SERVICE_ERROR;
  }

  if (typeof body.message === "string" && isInvalidRequestEnvelope(body)) {
    return classifyInvalidRequestBody(body as Record<string, unknown> & { message: string });
  }

  return null;
}

function getErrorMessage(error: unknown): string | null {
  if (typeof error === "string") {
    return error;
  }

  if (error instanceof Error) {
    return error.message;
  }

  if (isErrorRecord(error) && typeof error.message === "string") {
    return error.message;
  }

  return null;
}

function extractResponseBody(error: unknown): string | undefined {
  if (!isErrorRecord(error)) {
    return undefined;
  }

  if (typeof error.responseBody === "string") return error.responseBody;

  if (isErrorRecord(error.lastError)) {
    if (typeof error.lastError.responseBody === "string") return error.lastError.responseBody;
  }

  return undefined;
}

/** Error shape for parse provider. */
export function parseProviderError(error: unknown): ParsedProviderError {
  try {
    return parseProviderErrorInner(error, new WeakSet(), 0);
  } catch {
    return DEFAULT_EXTERNAL_SERVICE_ERROR;
  }
}

function classifyTypedProviderFailure(error: unknown): ParsedProviderError | null {
  if (error instanceof ProviderRequestTooLargeError) {
    return { ...REQUEST_TOO_LARGE_ERROR };
  }
  if (error instanceof ProviderRateLimitError) {
    return {
      code: "RATE_LIMITED",
      message: "Too many requests. Please wait a moment and try again.",
      status: 429,
    };
  }
  if (error instanceof ProviderQuotaError) {
    return AI_PROVIDER_BILLING_ERROR;
  }
  if (error instanceof ProviderOutputTruncatedError) {
    return PROVIDER_OUTPUT_TRUNCATED_ERROR;
  }
  if (error instanceof ProviderStreamProtocolError) {
    return PROVIDER_STREAM_PROTOCOL_ERROR;
  }
  if (error instanceof ProviderOverloadedError) {
    return {
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
    };
  }

  return null;
}

function classifyProviderMessage(message: string): ParsedProviderError | null {
  const normalizedMessage = message.toLowerCase();
  if (isAssistantPrefillUnsupportedMessage(message)) {
    return MODEL_UNSUPPORTED_ASSISTANT_PREFILL_ERROR;
  }
  // Also matched here, not only on the structured-body path: the same
  // rejection reaches this function as a bare `Error` whenever the body was
  // never preserved -- an unparsed shape, a truncated read, or a provider
  // whose envelope carries no `invalid_request_error` type at all.
  if (isOpenObjectSchemaRejection(message)) {
    return OUTPUT_SCHEMA_NOT_CLOSED_ERROR;
  }
  if (isProviderWorkspaceLimitMessage(normalizedMessage)) {
    return AI_PROVIDER_WORKSPACE_LIMIT_ERROR;
  }
  if (isProviderBillingMessage(normalizedMessage)) {
    return AI_PROVIDER_BILLING_ERROR;
  }
  if (isCreditLimitMessage(normalizedMessage)) {
    return { code: "INSUFFICIENT_CREDITS", message: "Insufficient AI credits", status: 402 };
  }
  if (normalizedMessage.includes("overload") || normalizedMessage.includes("capacity")) {
    return { code: "OVERLOADED_ERROR", message: "The LLM provider is currently overloaded" };
  }
  // Before the rate-limit wording: a refusal of one request too large for the
  // per-minute token limit mentions that limit too, yet waiting never clears it.
  if (
    normalizedMessage.includes(REQUEST_TOO_LARGE_TOKENS_CODE) ||
    (normalizedMessage.includes("request too large") &&
      normalizedMessage.includes("tokens per min"))
  ) {
    return { ...REQUEST_TOO_LARGE_ERROR };
  }
  if (
    normalizedMessage.includes("rate limit") ||
    normalizedMessage.includes("too many requests") ||
    normalizedMessage.includes("429")
  ) {
    return {
      code: "RATE_LIMITED",
      message: "Too many requests. Please wait a moment and try again.",
      status: 429,
    };
  }
  if (
    normalizedMessage.includes("prompt is too long") ||
    normalizedMessage.includes("too many tokens") ||
    normalizedMessage.includes("context size has been exceeded") ||
    normalizedMessage.includes("context length exceeded")
  ) {
    return { code: "CONTEXT_LENGTH_EXCEEDED", message: "Conversation is too long" };
  }
  if (normalizedMessage.includes("invalid veryfront schema")) {
    return PROJECT_SCHEMA_ERROR;
  }
  return null;
}

function parseProviderMessageBodies(
  message: string,
  parseProblemBody: typeof parseKnownProblemBody,
): ParsedProviderError | null {
  const parsedMessage = parseErrorJson(message);
  const parsedMessageError = parseKnownProviderBody(
    parsedMessage,
    new WeakSet(),
    0,
    parseProblemBody,
  );
  if (parsedMessageError) {
    return parsedMessageError;
  }

  const parsedEmbeddedMessage = parseEmbeddedErrorJson(message);
  const parsedEmbeddedMessageError = parseKnownProviderBody(
    parsedEmbeddedMessage,
    new WeakSet(),
    0,
    parseProblemBody,
  );
  if (parsedEmbeddedMessageError) {
    return parsedEmbeddedMessageError;
  }

  return null;
}

function parseProviderResponseBody(
  responseBody: string | undefined,
  parseProblemBody: typeof parseKnownProblemBody,
): ParsedProviderError | null {
  if (responseBody) {
    const normalizedResponseBody = responseBody.toLowerCase();
    if (normalizedResponseBody.includes("invalid veryfront schema")) {
      return PROJECT_SCHEMA_ERROR;
    }

    const parsedBody = parseErrorJson(responseBody);
    const parsedError = parseKnownProviderBody(parsedBody, new WeakSet(), 0, parseProblemBody);
    if (parsedError) {
      return parsedError;
    }
  }
  return null;
}

function parseNestedProviderError(
  error: unknown,
  seen: WeakSet<object>,
  depth: number,
): ParsedProviderError | null {
  if (isErrorRecord(error)) {
    for (const key of ["lastError", "cause"]) {
      const nested = parseProviderErrorInner(getOwnDataProperty(error, key), seen, depth + 1);
      if (
        nested.code !== DEFAULT_EXTERNAL_SERVICE_ERROR.code ||
        nested.message !== DEFAULT_EXTERNAL_SERVICE_ERROR.message
      ) {
        return nested;
      }
    }
  }
  return null;
}

function classifyProviderErrorMessage(
  error: unknown,
  parseProblemBody: typeof parseKnownProblemBody,
): ParsedProviderError | null {
  const message = getErrorMessage(error);
  if (message) {
    const messageBodyError = parseProviderMessageBodies(message, parseProblemBody);
    if (messageBodyError) return messageBodyError;
    const classifiedMessage = classifyProviderMessage(message);
    if (classifiedMessage) return classifiedMessage;
  }
  return null;
}

/**
 * Name an unrecognised 4xx rejection by its status and the provider's
 * allowlisted protocol fields (`type`, `code`, `param`).
 *
 * A rejected request fails the same way on every retry, and the generic
 * service error hides which request was wrong. The provider's own wording
 * stays private: only fields that `recordProviderErrorDiagnostic` already
 * validated against a fixed allowlist reach the message. Authentication,
 * billing and rate-limit statuses keep their own classifications, and the
 * timing statuses 408 and 425 stay generic service errors.
 */
function classifyProviderRequestRejection(error: unknown): ParsedProviderError | null {
  if (!(error instanceof ProviderError)) return null;
  const status = error.status;
  if (
    typeof status !== "number" || status < 400 || status > 499 ||
    status === 401 || status === 402 || status === 403 || status === 429 ||
    // Timing statuses, not a wrong request: the same request can succeed later.
    status === 408 || status === 425
  ) {
    return null;
  }
  return {
    code: PROVIDER_REQUEST_REJECTED_CODE,
    message: formatProviderRequestRejection(status, error),
    status,
  };
}

function parseProviderErrorInner(
  error: unknown,
  seen: WeakSet<object>,
  depth: number,
): ParsedProviderError {
  if (depth >= MAX_PROVIDER_ERROR_DEPTH) {
    return DEFAULT_EXTERNAL_SERVICE_ERROR;
  }

  const registered = registeredProviderFailure(error);
  if (registered) return registered;

  const typedFailure = classifyTypedProviderFailure(error);
  if (typedFailure) return typedFailure;

  if (isErrorRecord(error)) {
    if (seen.has(error)) {
      return DEFAULT_EXTERNAL_SERVICE_ERROR;
    }
    seen.add(error);
  }

  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  if (providerFailure.found) {
    return parseProviderErrorInner(providerFailure.cause, seen, depth + 1);
  }

  // Native provider status has authority over response text. Gateway refusals
  // belong to platform admission or inference policy, not vendor credentials.
  if (
    error instanceof ProviderError && error.viaVeryfrontGateway !== true &&
    (error.status === 401 || error.status === 403)
  ) {
    return { ...AGENT_PROVIDER_AUTH_ERROR, status: error.status };
  }

  const responseBody = extractResponseBody(error);
  const parseProblemBody = error instanceof ProviderError && error.viaVeryfrontGateway === true
    ? parseGatewayProblemBody
    : parseKnownProblemBody;
  const responseError = parseProviderResponseBody(responseBody, parseProblemBody);
  if (responseError) return responseError;

  const nestedError = parseNestedProviderError(error, seen, depth);
  if (nestedError) return nestedError;

  const parsedDirectError = parseKnownProviderBody(error, new WeakSet(), 0, parseProblemBody);
  if (parsedDirectError) {
    return parsedDirectError;
  }

  const messageError = classifyProviderErrorMessage(error, parseProblemBody);
  if (messageError) return messageError;

  const rejection = classifyProviderRequestRejection(error);
  if (rejection) return rejection;

  return DEFAULT_EXTERNAL_SERVICE_ERROR;
}
