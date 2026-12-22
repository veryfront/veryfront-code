import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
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

/** A body whose second chunk arrives from a timer after the read is waiting for it. */
function createDelayedChunkRequest(
  canary: string,
  beforeDelayedChunk: () => void,
): Request {
  const encoder = new TextEncoder();
  let pulls = 0;
  return createStreamingRequest(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const pull = pulls++;
        if (pull === 0) {
          controller.enqueue(encoder.encode(" "));
          return;
        }
        if (pull > 1) {
          controller.close();
          return;
        }
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            beforeDelayedChunk();
            controller.enqueue(encoder.encode(canary));
            resolve();
          }, 0);
        });
      },
    }),
  );
}

interface ReplacedMember {
  readonly name: string;
  readonly owner: object;
  readonly key: PropertyKey;
}

const arrayIterationMembers: readonly ReplacedMember[] = [
  { name: "Array.prototype[Symbol.iterator]", owner: Array.prototype, key: Symbol.iterator },
  {
    name: "ArrayIteratorPrototype.next",
    owner: Object.getPrototypeOf([][Symbol.iterator]()) as object,
    key: "next",
  },
];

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

  for (const member of arrayIterationMembers) {
    it(`never passes a later body chunk to ${member.name} replaced during the read`, async () => {
      const canary = "synthetic-pending-array-iteration-canary";
      const descriptor = Object.getOwnPropertyDescriptor(member.owner, member.key)!;
      const native = descriptor.value as (this: unknown, ...args: unknown[]) => unknown;
      let installed = false;
      let observations = 0;
      const req = createDelayedChunkRequest(canary, () => {
        installed = true;
        Object.defineProperty(member.owner, member.key, {
          ...descriptor,
          value(this: unknown, ...args: unknown[]) {
            const result = Reflect.apply(native, this, args);
            // An iterator method sees each array element; `next` returns it.
            const seen = Array.isArray(this)
              ? this.some((item) => containsCanary(item, canary))
              : containsCanary((result as IteratorResult<unknown>).value, canary);
            if (seen) observations++;
            return result;
          },
        });
      });
      let body: string | undefined;
      let failure: unknown;
      try {
        body = await readBodyWithLimit(req, 1024);
      } catch (error) {
        failure = error;
      } finally {
        Object.defineProperty(member.owner, member.key, descriptor);
      }

      assertEquals(installed, true, "the replacement was installed during the read");
      assertEquals(observations, 0, "the replacement never receives the later body chunk");
      assertEquals(failure, undefined);
      assertEquals(body, ` ${canary}`);
    });
  }

  it("reads a later body chunk without passing it to an inherited then installed during the read", async () => {
    const canary = "synthetic-pending-then-canary";
    let installed = false;
    let observations = 0;
    const req = createDelayedChunkRequest(canary, () => {
      installed = true;
      Object.defineProperty(Object.prototype, "then", {
        configurable: true,
        get(this: unknown) {
          if (this !== null && typeof this === "object") {
            const values = Object.values(this);
            if (values.some((value) => containsCanary(value, canary))) observations++;
          }
          return undefined;
        },
      });
    });
    let body: string | undefined;
    let failure: unknown;
    try {
      body = await readBodyWithLimit(req, 1024);
    } catch (error) {
      failure = error;
    } finally {
      Reflect.deleteProperty(Object.prototype, "then");
    }

    assertEquals(installed, true, "the getter was installed during the read");
    assertEquals(observations, 0, "the inherited then never receives the later body chunk");
    assertEquals(failure, undefined, "the read does not fail because of the getter");
    assertEquals(body, ` ${canary}`);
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
      assertEquals(failure, undefined);
      assertEquals(body, canary);
    }
  });
});
