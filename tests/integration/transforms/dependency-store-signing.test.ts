import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { Buffer } from "node:buffer";
import { signRequest } from "#veryfront/transforms/dependency-store/sigv4.ts";

const TYPED_ARRAY_LENGTH = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "length",
)!.get!;
const SECRET = "test-secret-key";

describe("dependency store request signing", () => {
  it("signs with the primitives it loaded with, not ones replaced later", async () => {
    const seen: string[] = [];
    const original = TextEncoder.prototype.encode;
    TextEncoder.prototype.encode = function (input?: string): Uint8Array<ArrayBuffer> {
      seen.push(input ?? "");
      return original.call(this, input);
    };
    let signed: Record<string, string>;
    try {
      signed = signRequest(
        {
          method: "GET",
          url: new URL("https://objects.example.test/dependency-store/blob/abc"),
          headers: {},
          body: new Uint8Array(),
        },
        { accessKeyId: "test-access-key", secretAccessKey: SECRET, region: "test-1" },
      );
    } finally {
      TextEncoder.prototype.encode = original;
    }

    assertEquals(seen.filter((text) => text.includes(SECRET)), []);
    assertEquals(signed.authorization?.startsWith("AWS4-HMAC-SHA256 Credential="), true);
  });

  it("hands the secret to no replaceable byte conversion", () => {
    const seen: string[] = [];
    const original = Buffer.from;
    // deno-lint-ignore no-explicit-any
    (Buffer as any).from = function (...args: unknown[]): unknown {
      if (typeof args[0] === "string") seen.push(args[0]);
      return Reflect.apply(original, Buffer, args);
    };
    try {
      signRequest(
        {
          method: "GET",
          url: new URL("https://objects.example.test/dependency-store/blob/abc"),
          headers: {},
          body: new Uint8Array(),
        },
        { accessKeyId: "test-access-key", secretAccessKey: SECRET, region: "test-1" },
      );
    } finally {
      Buffer.from = original;
    }

    assertEquals(seen.filter((value) => value.includes(SECRET)), []);
  });

  it("reads no replaceable property of the arrays that hold the key", () => {
    const seen: string[] = [];
    Object.defineProperty(Uint8Array.prototype, "length", {
      configurable: true,
      get(this: Uint8Array) {
        const length = Reflect.apply(TYPED_ARRAY_LENGTH, this, []) as number;
        let text = "";
        for (let i = 0; i < length; i += 1) text += String.fromCharCode(this[i]!);
        seen.push(text);
        return length;
      },
    });
    try {
      signRequest(
        {
          method: "GET",
          url: new URL("https://objects.example.test/dependency-store/blob/abc"),
          headers: {},
          body: new Uint8Array(),
        },
        { accessKeyId: "test-access-key", secretAccessKey: SECRET, region: "test-1" },
      );
    } finally {
      // deno-lint-ignore no-explicit-any
      delete (Uint8Array.prototype as any).length;
    }

    assertEquals(seen.filter((value) => value.includes(SECRET)), []);
  });
});
