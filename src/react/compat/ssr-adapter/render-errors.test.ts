import { assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createSSRRenderErrorState } from "./render-errors.ts";

describe("SSR render error state", () => {
  it("does not pull before a consumer reads after readiness", async () => {
    let pulls = 0;
    const source = Object.assign(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(new TextEncoder().encode("ready"));
          controller.close();
        },
      }, { highWaterMark: 0 }),
      { allReady: Promise.resolve() },
    );
    const stream = createSSRRenderErrorState().wrap(source);
    await stream.allReady;
    assertStrictEquals(pulls, 0);
    assertStrictEquals(await new Response(stream).text(), "ready");
    assertStrictEquals(pulls, 1);
  });

  it("preserves a non-Error control result before stream delivery", async () => {
    const failure = { redirect: { destination: "/new" } };
    const state = createSSRRenderErrorState();
    state.fail(failure);
    const outcome = await Promise.resolve().then(() => state.throwIfFailed()).catch((e) => e);
    assertStrictEquals(outcome, failure);
  });

  it("fails a pending stream read and readiness with the first raw value", async () => {
    const failure = { notFound: true };
    let cancelled: unknown;
    const source = Object.assign(
      new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancelled = reason;
        },
      }),
      { allReady: new Promise<void>(() => {}) },
    );
    const state = createSSRRenderErrorState();
    const stream = state.wrap(source);
    const pending = new Response(stream).text();
    state.fail(failure);
    state.fail(new Error("secondary"));
    assertStrictEquals(await pending.catch((e) => e), failure);
    assertStrictEquals(await stream.allReady?.catch((e) => e), failure);
    assertStrictEquals(cancelled, failure);
  });
});
