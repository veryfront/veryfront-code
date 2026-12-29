import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { VeryfrontAPIOperations } from "#veryfront/platform/adapters/veryfront-api-client/operations.ts";

function operations() {
  return new VeryfrontAPIOperations("https://api.example.com", "fixture-token", {
    maxRetries: 3,
    initialDelay: 1_000,
    maxDelay: 10_000,
  });
}

describe("project read deadline", () => {
  for (const lookup of ["ref", "domain"] as const) {
    it(`bounds four stalled ${lookup} project reads to 27 seconds including backoff`, async () => {
      using time = new FakeTime(0);
      const starts: number[] = [];
      await withMockFetch((_input, init) => {
        starts.push(Date.now());
        const signal = init?.signal;
        assertExists(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () =>
              reject(
                signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)),
              ),
            { once: true },
          );
        });
      }, async () => {
        const caller = new AbortController();
        let settled = false;
        const result = assertRejects(() =>
          lookup === "ref"
            ? operations().getProject("fixture", caller.signal)
            : operations().lookupProjectByDomain("fixture.example.com", { signal: caller.signal })
        )
          .then(() => {
            settled = true;
          });
        try {
          await time.runMicrotasks();
          for (const delay of [1_000, 2_000, 4_000]) {
            await time.tickAsync(5_000);
            await time.tickAsync(delay);
          }
          await time.tickAsync(5_000);
          await time.runMicrotasks();
          assertEquals(starts, [0, 6_000, 13_000, 22_000]);
          assertEquals(settled, true);
        } finally {
          caller.abort(new Error("fixture cleanup"));
          await result;
        }
      });
    });
  }

  it("keeps the existing deadline for other API operations", async () => {
    using time = new FakeTime(0);
    let signal: AbortSignal | undefined;
    await withMockFetch((_input, init) => {
      signal = init?.signal ?? undefined;
      assertExists(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener(
          "abort",
          () =>
            reject(
              signal!.reason instanceof Error ? signal!.reason : new Error(String(signal!.reason)),
            ),
          { once: true },
        );
      });
    }, async () => {
      const result = assertRejects(() => operations().listProjects());
      await time.tickAsync(5_000);
      assertEquals(signal?.aborted, false);
      // Settle all attempts at the existing 30-second deadline and retry delays.
      await time.tickAsync(25_000);
      for (const delay of [1_000, 2_000, 4_000]) {
        await time.tickAsync(delay);
        await time.tickAsync(30_000);
      }
      await time.runMicrotasks();
      await result;
    });
  });

  it("honours caller cancellation without retrying a project read", async () => {
    using time = new FakeTime(0);
    let calls = 0;
    await withMockFetch((_input, init) => {
      calls++;
      const signal = init?.signal;
      assertExists(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)),
            ),
          { once: true },
        );
      });
    }, async () => {
      const caller = new AbortController();
      const result = assertRejects(
        () => operations().getProject("fixture", caller.signal),
        Error,
        "caller cancelled",
      );
      await time.runMicrotasks();
      caller.abort(new Error("caller cancelled"));
      await result;
      await time.tickAsync(30_000);
      assertEquals(calls, 1);
    });
  });
});
