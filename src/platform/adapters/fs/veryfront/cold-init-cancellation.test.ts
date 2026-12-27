import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertNotStrictEquals,
  assertRejects,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithAmbientAbortSignal } from "#veryfront/platform/adapters/veryfront-api-client/ambient-abort.ts";
import { createAdapter } from "./adapter.test-helpers.ts";

describe("cold adapter initialization cancellation", () => {
  for (const operation of ["stat", "bounded read"] as const) {
    it(`aborts unused initialization when the ${operation} caller leaves`, async () => {
      const adapter = createAdapter();
      const caller = new AbortController();
      const started = Promise.withResolvers<void>();
      let physicalSignal: AbortSignal | undefined;
      const client = adapter.getClient();
      client.isInitialized = () => false;
      client.initialize = (signal?: AbortSignal) => {
        physicalSignal = signal;
        started.resolve();
        return new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason as Error);
          else {signal?.addEventListener("abort", () => reject(signal.reason as Error), {
              once: true,
            });}
        });
      };

      const pending = runWithAmbientAbortSignal(
        caller.signal,
        () =>
          operation === "stat"
            ? adapter.stat("pages/example.mdx")
            : adapter.readFileBytesWithinLimit("pages/example.mdx", 1024),
      );
      const rejected = assertRejects(() => pending);
      await started.promise;
      assertExists(physicalSignal);
      assertNotStrictEquals(physicalSignal, caller.signal);
      assertEquals(physicalSignal.aborted, false);
      caller.abort(new Error("resolution ended"));
      await rejected;
      assertEquals(physicalSignal.aborted, true);
    });
  }
});
