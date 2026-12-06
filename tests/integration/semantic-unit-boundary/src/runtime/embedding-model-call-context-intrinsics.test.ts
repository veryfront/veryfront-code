import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildEmbeddingCallDescriptor,
  readEmbeddingCallDescriptor,
} from "#veryfront/runtime/embedding-model-call-context.ts";

// Moved from src/runtime/embedding-model-call-context.test.ts: this case
// replaces JSON and prototype intrinsics.
const googleBody = JSON.stringify({ content: { parts: [{ text: "Synthetic document" }] } });

describe("runtime/embedding-model-call-context intrinsics", () => {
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
});
