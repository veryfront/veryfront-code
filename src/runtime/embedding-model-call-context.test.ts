import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import {
  buildEmbeddingCallDescriptor,
  readEmbeddingCallDescriptor,
  selectRunEventAppendEndpoint,
} from "./embedding-model-call-context.ts";

const googleBody = JSON.stringify({ content: { parts: [{ text: "Synthetic document" }] } });
const openAiBody = JSON.stringify({ model: "text-embedding-3-small", input: ["first", "second"] });

describe("runtime/embedding-model-call-context", () => {
  it("binds the exact native provider body and input order", () => {
    for (
      const [provider, model, body, operation] of [
        ["google", "gemini-embedding-001", googleBody, "embedContent"],
        ["openai", "text-embedding-3-small", openAiBody, "embeddings"],
      ] as const
    ) {
      const descriptor = buildEmbeddingCallDescriptor(provider, model, body);
      assertEquals<unknown>(descriptor, {
        provider,
        model,
        operation,
        body,
        requestSha256: privateSha256Hex(JSON.stringify([
          "embedding-request-v1",
          provider,
          model,
          operation,
          body,
        ])),
      });
      assertEquals(readEmbeddingCallDescriptor(descriptor), descriptor);
    }
    const reordered = buildEmbeddingCallDescriptor(
      "openai",
      "text-embedding-3-small",
      JSON.stringify({ model: "text-embedding-3-small", input: ["second", "first"] }),
    );
    assertEquals(
      reordered.requestSha256 ===
        buildEmbeddingCallDescriptor("openai", "text-embedding-3-small", openAiBody).requestSha256,
      false,
    );
  });

  it("refuses unknown, cross-provider, changed and accessor descriptor fields", () => {
    const descriptor = buildEmbeddingCallDescriptor("google", "gemini-embedding-001", googleBody);
    for (
      const invalid of [
        { ...descriptor, provider: "anthropic" },
        { ...descriptor, operation: "embeddings" },
        { ...descriptor, model: "" },
        { ...descriptor, model: "x".repeat(257) },
        { ...descriptor, requestSha256: "f".repeat(64) },
        { ...descriptor, requestSha256: descriptor.requestSha256.toUpperCase() },
        { ...descriptor, extra: true },
        { ...descriptor, body: JSON.stringify({ content: { parts: [{ text: "changed" }] } }) },
        { ...descriptor, [Symbol("hidden")]: true },
      ]
    ) assertEquals(readEmbeddingCallDescriptor(invalid), undefined);
    let reads = 0;
    const accessor = Object.defineProperty({ ...descriptor }, "body", {
      enumerable: true,
      get() {
        reads++;
        return googleBody;
      },
    });
    assertEquals(readEmbeddingCallDescriptor(accessor), undefined);
    assertEquals(reads, 0);
  });

  it("refuses noncanonical JSON, unsupported options, wrong models and empty batches", () => {
    for (
      const body of [
        ` ${googleBody}`,
        '{"content":{"parts":[{"text":"first","text":"second"}]}}',
        JSON.stringify({ content: { parts: [{ text: "first" }, { text: "second" }] } }),
        JSON.stringify({ content: { parts: [{ text: "first" }] }, taskType: "RETRIEVAL_DOCUMENT" }),
        JSON.stringify({ content: { parts: [{ text: 1 }] } }),
      ]
    ) assertThrows(() => buildEmbeddingCallDescriptor("google", "gemini-embedding-001", body));
    for (
      const body of [
        JSON.stringify({ input: ["first"], model: "text-embedding-3-small" }),
        JSON.stringify({ model: "other", input: ["first"] }),
        JSON.stringify({ model: "text-embedding-3-small", input: [] }),
        JSON.stringify({ model: "text-embedding-3-small", input: [1] }),
        JSON.stringify({ model: "text-embedding-3-small", input: Array(2049).fill("x") }),
        JSON.stringify({ model: "text-embedding-3-small", input: ["first"], dimensions: 256 }),
      ]
    ) assertThrows(() => buildEmbeddingCallDescriptor("openai", "text-embedding-3-small", body));
  });

  it("does not delegate canonical capture or hashing to mutable JSON and array hooks", () => {
    const expected = buildEmbeddingCallDescriptor("google", "gemini-embedding-001", googleBody);
    const parse = JSON.parse;
    const stringify = JSON.stringify;
    const arrayToJson = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    const objectToJson = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let hooks = 0;
    try {
      JSON.parse = () => {
        hooks++;
        throw new Error("Project parser was invoked");
      };
      JSON.stringify = () => {
        hooks++;
        throw new Error("Project serializer was invoked");
      };
      Object.defineProperty(Array.prototype, "toJSON", {
        configurable: true,
        value() {
          hooks++;
          throw new Error("Project array hook was invoked");
        },
      });
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value() {
          hooks++;
          throw new Error("Project object hook was invoked");
        },
      });
      const built = buildEmbeddingCallDescriptor("google", "gemini-embedding-001", googleBody);
      if (
        built.requestSha256 !== expected.requestSha256 ||
        readEmbeddingCallDescriptor(built) === undefined
      ) {
        throw new Error("Private embedding capture changed");
      }
    } finally {
      JSON.parse = parse;
      JSON.stringify = stringify;
      if (arrayToJson) Object.defineProperty(Array.prototype, "toJSON", arrayToJson);
      else Reflect.deleteProperty(Array.prototype, "toJSON");
      if (objectToJson) Object.defineProperty(Object.prototype, "toJSON", objectToJson);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    assertEquals(hooks, 0);
  });

  it("enforces the UTF-8 byte budget without truncation", () => {
    const body = JSON.stringify({ content: { parts: [{ text: "🙂".repeat(300_000) }] } });
    assertThrows(() => buildEmbeddingCallDescriptor("google", "gemini-embedding-001", body));
  });
});

describe("embedding capture append routing", () => {
  const event = () => ({
    type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
    kind: "embedding",
    modelCallId: "11111111-1111-4111-8111-111111111111",
    model: { id: "gemini-embedding-001", modelProvider: "google" },
    embedding: buildEmbeddingCallDescriptor("google", "gemini-embedding-001", googleBody),
  });
  it("routes only pure embedding batches to the additive endpoint", () => {
    assertEquals(selectRunEventAppendEndpoint([event()]), "embedding-contexts");
    assertEquals(
      selectRunEventAppendEndpoint([{ ...event(), elapsedMs: 1.5, emittedAt: 123 }]),
      "embedding-contexts",
    );
    assertEquals(
      selectRunEventAppendEndpoint(Array.from({ length: 100 }, event)),
      "embedding-contexts",
    );
    assertEquals(selectRunEventAppendEndpoint([]), "events");
    assertEquals(
      selectRunEventAppendEndpoint([{ type: "RUNTIME_EVENT_RECORDED", kind: "embedding" }]),
      "events",
    );
    assertEquals(
      selectRunEventAppendEndpoint([{
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        modelCallId: "chat",
      }]),
      "events",
    );
  });
  it("refuses mixed, oversized and changed embedding batches before transport", () => {
    assertThrows(() => selectRunEventAppendEndpoint([event(), { type: "TEXT_MESSAGE_CONTENT" }]));
    assertThrows(() => selectRunEventAppendEndpoint([{ type: "TEXT_MESSAGE_CONTENT" }, event()]));
    assertThrows(() => selectRunEventAppendEndpoint(Array.from({ length: 101 }, event)));
    assertThrows(() => selectRunEventAppendEndpoint([{ ...event(), extra: true }]));
    assertThrows(() => selectRunEventAppendEndpoint([{ ...event(), modelCallId: "not-a-uuid" }]));
    assertThrows(() =>
      selectRunEventAppendEndpoint([{
        ...event(),
        model: { id: "changed", modelProvider: "google" },
      }])
    );
    assertThrows(() =>
      selectRunEventAppendEndpoint([{
        ...event(),
        embedding: { ...event().embedding, requestSha256: "f".repeat(64) },
      }])
    );
    assertThrows(() => selectRunEventAppendEndpoint([{ ...event(), elapsedMs: -1 }]));
    assertThrows(() => selectRunEventAppendEndpoint([{ ...event(), emittedAt: 1.5 }]));
    assertThrows(() => selectRunEventAppendEndpoint([{ ...event(), elapsedMs: Infinity }]));
    assertThrows(() =>
      selectRunEventAppendEndpoint([
        Object.defineProperty(event(), "elapsedMs", {
          enumerable: true,
          get() {
            throw new Error("must not read");
          },
        }),
      ])
    );
    assertThrows(() => selectRunEventAppendEndpoint(new Array(1)));
  });
});
