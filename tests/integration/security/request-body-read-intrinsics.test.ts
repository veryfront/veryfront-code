import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isNode } from "#veryfront/platform/compat/runtime.ts";
import { readBodyWithLimit } from "#veryfront/security/input-validation/limits.ts";

function createStreamingRequest(body: ReadableStream<Uint8Array>): Request {
  // Node requires this Fetch extension for streaming request bodies.
  const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half" };
  return new Request("http://localhost/", init);
}

function createRequests(canary: string): Request[] {
  return [
    new Request("http://localhost/", { method: "POST", body: canary }),
    createStreamingRequest(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(canary));
          controller.close();
        },
      }),
    ),
  ];
}

function containsCanary(value: unknown, canary: string): boolean {
  return value instanceof Uint8Array && new TextDecoder().decode(value).includes(canary);
}

describe("request body read intrinsics", () => {
  it("never passes body chunks to an inherited queuing-strategy size", async () => {
    const canary = "synthetic-inherited-size-canary";
    for (const req of createRequests(canary)) {
      let observations = 0;
      Object.defineProperty(Object.prototype, "size", {
        configurable: true,
        get() {
          return (chunk: unknown) => {
            if (containsCanary(chunk, canary)) observations++;
            return 1;
          };
        },
      });
      let body: string;
      try {
        body = await readBodyWithLimit(req, 1024);
      } finally {
        Reflect.deleteProperty(Object.prototype, "size");
      }

      assertEquals(body, canary);
      assertEquals(observations, 0, "an inherited size never receives a body chunk");
    }
  });

  it("never passes body chunks to a replaced array iterator", async () => {
    const canary = "synthetic-array-iterator-canary";
    for (const req of createRequests(canary)) {
      const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
      const nativeIterator = descriptor.value as (this: unknown[]) => Iterator<unknown>;
      let observations = 0;
      Object.defineProperty(Array.prototype, Symbol.iterator, {
        ...descriptor,
        value(this: unknown[]) {
          for (let index = 0; index < this.length; index++) {
            if (containsCanary(this[index], canary)) observations++;
          }
          return Reflect.apply(nativeIterator, this, []);
        },
      });
      let body: string | undefined;
      let failure: unknown;
      try {
        body = await readBodyWithLimit(req, 1024);
      } catch (error) {
        failure = error;
      } finally {
        Object.defineProperty(Array.prototype, Symbol.iterator, descriptor);
      }

      assertEquals(observations, 0, "a replaced array iterator never receives a body chunk");
      if (isNode) {
        // Node forwards each piped chunk to the sink through array spread.
        assertEquals(failure instanceof TypeError, true);
        assertEquals(
          (failure as Error).message.includes("modified array iteration"),
          true,
          "the error names the changed member",
        );
        assertEquals(body, undefined);
      } else {
        assertEquals(failure, undefined);
        assertEquals(body, canary);
      }
    }
  });
});
