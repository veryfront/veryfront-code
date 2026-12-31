import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  bindSettledResponseBody,
  captureAsyncContext,
  markResponseBodyContextBound,
} from "./request-async-scope.ts";

describe("response body async context", () => {
  it("re-enters a captured context across an asynchronous callback", async () => {
    const storage = new AsyncLocalStorage<string>();
    const run = storage.run("request", captureAsyncContext);
    assertEquals(
      await storage.run("transport", () =>
        run(async () => {
          await Promise.resolve();
          return storage.getStore();
        })),
      "request",
    );
    assertEquals(storage.getStore(), undefined);
  });
  it("preserves bodyless responses and non-response values", async () => {
    for (const value of [null, undefined, "value", new Response(null, { status: 204 })]) {
      assertStrictEquals(
        await bindSettledResponseBody(Promise.resolve(value), captureAsyncContext()),
        value,
      );
    }
  });
  it("reads the stream in the supplied context and preserves response metadata", async () => {
    const storage = new AsyncLocalStorage<string>();
    const contexts: (string | undefined)[] = [];
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        contexts.push(storage.getStore());
        controller.enqueue(new TextEncoder().encode("body"));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const response = new Response(source, {
      status: 201,
      statusText: "Created",
      headers: { "x-app": "value" },
    });
    const run = storage.run("request", captureAsyncContext);
    const bound = await bindSettledResponseBody(Promise.resolve(response), run) as Response;
    assertEquals(bound.status, 201);
    assertEquals(bound.statusText, "Created");
    assertEquals(bound.headers.get("x-app"), "value");
    assertEquals(await storage.run("transport", () => bound.text()), "body");
    assertEquals(contexts, ["request"]);
  });
  it("cancels the source in context and propagates stream failures", async () => {
    const reason = new Error("cancel");
    let received: unknown;
    let entered = false;
    const response = new Response(
      new ReadableStream({
        cancel(value) {
          received = value;
        },
      }, { highWaterMark: 0 }),
    );
    const bound = await bindSettledResponseBody(Promise.resolve(response), (callback) => {
      entered = true;
      return callback();
    }) as Response;
    await bound.body!.cancel(reason);
    assertEquals(entered, true);
    assertStrictEquals(received, reason);
    const failure = new Error("read failed");
    const broken = new Response(
      new ReadableStream({
        pull() {
          throw failure;
        },
      }, { highWaterMark: 0 }),
    );
    const failed = await bindSettledResponseBody(
      Promise.resolve(broken),
      captureAsyncContext(),
    ) as Response;
    await assertRejects(() => failed.text(), Error, "read failed");
  });
  it("leaves already bound and locked streams unchanged", async () => {
    const marked = new Response("marked");
    markResponseBodyContextBound(marked.body!);
    assertStrictEquals(
      await bindSettledResponseBody(Promise.resolve(marked), captureAsyncContext()),
      marked,
    );
    await marked.body!.cancel();
    const locked = new Response("locked");
    const reader = locked.body!.getReader();
    try {
      assertStrictEquals(
        await bindSettledResponseBody(Promise.resolve(locked), captureAsyncContext()),
        locked,
      );
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });
});
