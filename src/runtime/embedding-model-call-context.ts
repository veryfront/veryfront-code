import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";

/** Exact native request for one supported embedding provider send. */
export type EmbeddingCallDescriptor =
  | {
    provider: "google";
    model: string;
    operation: "embedContent";
    body: string;
    requestSha256: string;
  }
  | {
    provider: "openai";
    model: string;
    operation: "embeddings";
    body: string;
    requestSha256: string;
  };

const MAX_EMBEDDING_BODY_BYTES = 1_048_576;
const ArrayIsArray = Array.isArray;
const OwnKeys = Reflect.ownKeys;
const GetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const Apply = Reflect.apply;
const NumberIsFinite = Number.isFinite;
const NumberIsInteger = Number.isInteger;
const HashPattern = /^[a-f0-9]{64}$/;
const UuidPattern =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !ArrayIsArray(value);
}

function ownData(value: Record<string, unknown>, key: string): unknown {
  const descriptor = Apply(GetOwnPropertyDescriptor, Object, [value, key]) as
    | PropertyDescriptor
    | undefined;
  return descriptor?.enumerable === true && "value" in descriptor ? descriptor.value : undefined;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Apply(OwnKeys, Reflect, [value]) as PropertyKey[];
  if (actual.length !== keys.length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (key === undefined || ownData(value, key) === undefined) return false;
  }
  return true;
}

function canonicalBody(
  provider: "google" | "openai",
  model: string,
  body: string,
): boolean {
  if (
    body.length === 0 || body.length > MAX_EMBEDDING_BODY_BYTES ||
    privateByteLength(encodePrivateText(body)) > MAX_EMBEDDING_BODY_BYTES
  ) return false;
  let parsed: unknown;
  try {
    parsed = privateJsonParse(body);
  } catch {
    return false;
  }
  if (!record(parsed)) return false;
  if (provider === "google") {
    const content = ownData(parsed, "content");
    if (!exactKeys(parsed, ["content"]) || !record(content) || !exactKeys(content, ["parts"])) {
      return false;
    }
    const parts = ownData(content, "parts");
    if (!ArrayIsArray(parts) || parts.length !== 1) return false;
    const part = parts[0];
    if (!record(part) || !exactKeys(part, ["text"])) return false;
    const text = ownData(part, "text");
    return typeof text === "string" && text.length <= MAX_EMBEDDING_BODY_BYTES &&
      privateJsonStringify({ content: { parts: [{ text }] } }) === body;
  }
  if (!exactKeys(parsed, ["model", "input"]) || ownData(parsed, "model") !== model) return false;
  const input = ownData(parsed, "input");
  if (!ArrayIsArray(input) || input.length === 0 || input.length > 2048) return false;
  for (let index = 0; index < input.length; index++) {
    if (typeof input[index] !== "string" || input[index].length > MAX_EMBEDDING_BODY_BYTES) {
      return false;
    }
  }
  return privateJsonStringify({ model, input }) === body;
}

function requestHash(
  provider: "google" | "openai",
  model: string,
  operation: "embedContent" | "embeddings",
  body: string,
): string {
  return privateSha256Hex(privateJsonStringify([
    "embedding-request-v1",
    provider,
    model,
    operation,
    body,
  ]));
}

/** Validate immutable native input, without accepting aliases or extra provider options. */
export function buildEmbeddingCallDescriptor(
  provider: "google" | "openai",
  model: string,
  body: string,
): EmbeddingCallDescriptor {
  if (
    (provider !== "google" && provider !== "openai") || typeof model !== "string" ||
    model.length === 0 || model.length > 256 || typeof body !== "string" ||
    !canonicalBody(provider, model, body)
  ) throw new TypeError("Embedding request binding is invalid");
  if (provider === "google") {
    const operation = "embedContent";
    return {
      provider,
      model,
      operation,
      body,
      requestSha256: requestHash(provider, model, operation, body),
    };
  }
  const operation = "embeddings";
  return {
    provider,
    model,
    operation,
    body,
    requestSha256: requestHash(provider, model, operation, body),
  };
}

/** Read only exact native descriptors whose digest still binds their complete body. */
export function readEmbeddingCallDescriptor(value: unknown): EmbeddingCallDescriptor | undefined {
  try {
    if (
      !record(value) ||
      !exactKeys(value, ["provider", "model", "operation", "body", "requestSha256"])
    ) {
      return undefined;
    }
    const provider = ownData(value, "provider");
    const model = ownData(value, "model");
    const operation = ownData(value, "operation");
    const body = ownData(value, "body");
    const hash = ownData(value, "requestSha256");
    if (
      (provider !== "google" && provider !== "openai") || typeof model !== "string" ||
      typeof body !== "string" || typeof hash !== "string" || !testPrivateRegExp(HashPattern, hash)
    ) return undefined;
    const descriptor = buildEmbeddingCallDescriptor(provider, model, body);
    return descriptor.operation === operation && descriptor.requestSha256 === hash
      ? descriptor
      : undefined;
  } catch {
    return undefined;
  }
}

/** Keep embedding capture on its additive API without changing legacy event batches. */
export function selectRunEventAppendEndpoint(
  events: readonly unknown[],
): "events" | "embedding-contexts" {
  if (!ArrayIsArray(events)) throw new TypeError("Run event batch is invalid");
  let embeddingCount = 0;
  for (let index = 0; index < events.length; index++) {
    const item = Apply(GetOwnPropertyDescriptor, Object, [events, `${index}`]) as
      | PropertyDescriptor
      | undefined;
    if (!item || !("value" in item)) throw new TypeError("Run event batch is invalid");
    const event: unknown = item.value;
    if (
      !record(event) || ownData(event, "type") !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" ||
      ownData(event, "kind") !== "embedding"
    ) continue;
    const modelCallId = ownData(event, "modelCallId");
    const model = ownData(event, "model");
    const embedding = readEmbeddingCallDescriptor(ownData(event, "embedding"));
    if (
      !embeddingEventKeys(event) ||
      typeof modelCallId !== "string" || !testPrivateRegExp(UuidPattern, modelCallId) ||
      !record(model) || !exactKeys(model, ["id", "modelProvider"]) || !embedding ||
      ownData(model, "id") !== embedding.model ||
      ownData(model, "modelProvider") !== embedding.provider
    ) {
      throw new TypeError("Embedding capture event is invalid");
    }
    embeddingCount++;
  }
  if (embeddingCount === 0) return "events";
  if (embeddingCount !== events.length || embeddingCount > 100) {
    throw new TypeError("Embedding capture requires a pure bounded event batch");
  }
  return "embedding-contexts";
}

function embeddingEventKeys(event: Record<string, unknown>): boolean {
  const keys = Apply(OwnKeys, Reflect, [event]) as PropertyKey[];
  if (keys.length < 5 || keys.length > 7) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (
      key !== "type" && key !== "kind" && key !== "modelCallId" && key !== "model" &&
      key !== "embedding" && key !== "elapsedMs" && key !== "emittedAt"
    ) return false;
    const property = Apply(GetOwnPropertyDescriptor, Object, [event, key]) as
      | PropertyDescriptor
      | undefined;
    if (!property || !property.enumerable || !("value" in property)) return false;
  }
  const elapsed = ownData(event, "elapsedMs");
  const emitted = ownData(event, "emittedAt");
  return (elapsed === undefined ||
    (typeof elapsed === "number" && NumberIsFinite(elapsed) && elapsed >= 0)) &&
    (emitted === undefined ||
      (typeof emitted === "number" && NumberIsInteger(emitted) && emitted >= 0));
}
