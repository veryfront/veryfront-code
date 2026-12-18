import { AsyncLocalStorage } from "node:async_hooks";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { completeOnResponseBodyConsumption } from "./response-lifecycle.ts";

function getSetCookies(headers: Headers): string[] {
  const getSetCookie = headers.getSetCookie;
  return typeof getSetCookie === "function"
    ? getSetCookie.call(headers)
    : [headers.get("set-cookie")].filter((value): value is string => value !== null);
}

describe("response body lifecycle", () => {
  it("can fail an unfinished body on abort while still canceling its source", async () => {
    const abort = new AbortController();
    let canceled = false;
    const failure = new Error("Synthetic session stopped");
    const response = completeOnResponseBodyConsumption(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
          },
          cancel() {
            canceled = true;
          },
        }),
      ),
      () => {},
      abort.signal,
      { highWaterMark: 0 },
      { errorOnAbort: true },
    );
    const outcome = response.text().then(() => undefined, (error) => error);
    abort.abort(failure);
    assertStrictEquals(await outcome, failure);
    assertEquals(canceled, true);
  });

  it("reports normal completion, cancellation and source errors separately", async () => {
    for (const expected of ["completed", "canceled", "error"] as const) {
      const outcomes: string[] = [];
      let completions = 0;
      const response = expected === "completed" ? new Response("ok") : new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (expected === "error") controller.error(new Error("synthetic stream failure"));
          },
        }),
      );
      const tracked = completeOnResponseBodyConsumption(response, () => completions++, undefined, {
        highWaterMark: 0,
      }, {
        onOutcome: (outcome) => outcomes.push(outcome),
      });
      if (expected === "canceled") await tracked.body!.cancel();
      else if (expected === "error") await assertRejects(() => tracked.text());
      else assertEquals(await tracked.text(), "ok");
      assertEquals(outcomes, [expected]);
      assertEquals(completions, 1);
    }
  });

  it("completes bodyless responses without changing their identity", () => {
    let completions = 0;
    const outcomes: string[] = [];
    const response = new Response(null, { status: 204 });

    const tracked = completeOnResponseBodyConsumption(
      response,
      () => completions++,
      undefined,
      undefined,
      { onOutcome: (outcome) => outcomes.push(outcome) },
    );

    assertStrictEquals(tracked, response);
    assertEquals(completions, 1);
    assertEquals(outcomes, ["completed"]);
  });

  it("contains synchronous and asynchronous outcome observer failures", async () => {
    for (
      const onOutcome of [
        () => {
          throw new Error("Synthetic observer failure");
        },
        () => Promise.reject(new Error("Synthetic async observer failure")),
      ]
    ) {
      let completions = 0;
      const response = completeOnResponseBodyConsumption(
        new Response("ok"),
        () => completions++,
        undefined,
        undefined,
        { onOutcome },
      );
      assertEquals(await response.text(), "ok");
      assertEquals(completions, 1);
    }
  });

  it("preserves transport fields and completes after the body is consumed", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let completions = 0;
    const headers = new Headers({
      "content-type": "text/plain",
      "x-response-id": "response-1",
    });
    headers.append("set-cookie", "left=1; Path=/; HttpOnly");
    headers.append("set-cookie", "right=2; Path=/; Secure");
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
      }),
      { status: 202, statusText: "Accepted", headers },
    );

    const tracked = completeOnResponseBodyConsumption(response, () => completions++);
    assertEquals(tracked.status, 202);
    assertEquals(tracked.statusText, "Accepted");
    assertEquals(tracked.headers.get("x-response-id"), "response-1");
    assertEquals(getSetCookies(tracked.headers), getSetCookies(response.headers));
    assertEquals(completions, 0);

    const body = tracked.text();
    controller!.enqueue(new TextEncoder().encode("ready"));
    controller!.close();

    assertEquals(await body, "ready");
    assertEquals(completions, 1);
  });

  it("completes once when the consumer cancels the body", async () => {
    let cancellationReason: unknown;
    let completions = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancellationReason = reason;
        },
      }),
    );
    const tracked = completeOnResponseBodyConsumption(response, () => completions++);

    await tracked.body!.cancel("consumer stopped");

    assertEquals(cancellationReason, "consumer stopped");
    assertEquals(completions, 1);
  });

  it("completes when the source body errors", async () => {
    const failure = new Error("stream failed");
    let completions = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(failure);
        },
      }),
    );
    const tracked = completeOnResponseBodyConsumption(response, () => completions++);

    await assertRejects(() => tracked.text(), Error, "stream failed");
    assertEquals(completions, 1);
  });

  it("cancels an unconsumed body when the request is aborted", async () => {
    const abort = new AbortController();
    let cancellationReason: unknown;
    let completions = 0;
    const cancelled = Promise.withResolvers<void>();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancellationReason = reason;
          cancelled.resolve();
        },
      }),
    );
    completeOnResponseBodyConsumption(response, () => completions++, abort.signal);

    const reason = new DOMException("client disconnected", "AbortError");
    abort.abort(reason);
    await cancelled.promise;
    await Promise.resolve();

    assertStrictEquals(cancellationReason, reason);
    assertEquals(completions, 1);
  });

  it("waits for asynchronous source cancellation before completing", async () => {
    const abort = new AbortController();
    const finishCancellation = Promise.withResolvers<void>();
    const cancellationStarted = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    let completions = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancellationStarted.resolve();
          return finishCancellation.promise;
        },
      }),
    );
    completeOnResponseBodyConsumption(response, () => {
      completions++;
      completed.resolve();
    }, abort.signal);

    abort.abort();
    await cancellationStarted.promise;
    await Promise.resolve();
    assertEquals(completions, 0);

    finishCancellation.resolve();
    await completed.promise;
    assertEquals(completions, 1);
  });

  for (
    const { label, options } of [
      { label: "source-close opt-out", options: { completeOnSourceClose: false } },
      { label: "consumption opt-in", options: { waitForConsumption: true } },
      {
        label: "consumption opt-in overrides source-close opt-in",
        options: { waitForConsumption: true, completeOnSourceClose: true },
      },
    ]
  ) {
    it(`defers source closure until consumers finish (${label})`, async () => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let completions = 0;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
          },
        }),
      );
      const tracked = completeOnResponseBodyConsumption(
        response,
        () => completions++,
        undefined,
        { highWaterMark: 0 },
        options,
      );

      controller!.close();
      await Promise.resolve();
      assertEquals(completions, 0);

      assertEquals(await tracked.text(), "");
      assertEquals(completions, 1);
    });

    it(`defers source errors until consumers finish (${label})`, async () => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let completions = 0;
      const failure = new Error("synthetic fallback source failure");
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
          },
        }),
      );
      const tracked = completeOnResponseBodyConsumption(
        response,
        () => completions++,
        undefined,
        { highWaterMark: 0 },
        options,
      );

      controller!.error(failure);
      await Promise.resolve();
      assertEquals(completions, 0);

      await assertRejects(() => tracked.text(), Error, "synthetic fallback source failure");
      assertEquals(completions, 1);
    });
  }

  it("observes source closure even when no consumer reads the wrapper", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const completed = Promise.withResolvers<void>();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
      }),
    );
    completeOnResponseBodyConsumption(response, completed.resolve);

    controller!.close();
    await completed.promise;
  });

  it("runs body callbacks, the abort listener and completion in the wrapping context", async () => {
    const store = new AsyncLocalStorage<string>();
    const seen: Array<[string, string | undefined]> = [];
    const wrap = (name: string, signal?: AbortSignal) =>
      store.run(name, () =>
        completeOnResponseBodyConsumption(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                seen.push([`${name}:pull`, store.getStore()]);
                controller.enqueue(new TextEncoder().encode(name));
                controller.close();
              },
              cancel() {
                seen.push([`${name}:cancel`, store.getStore()]);
              },
            }, { highWaterMark: 0 }),
          ),
          () => seen.push([`${name}:complete`, store.getStore()]),
          signal,
          { highWaterMark: 0 },
          {
            waitForConsumption: true,
            onOutcome: (outcome) => {
              seen.push([`${name}:${outcome}`, store.getStore()]);
            },
          },
        ));

    const read = wrap("read");
    const canceled = wrap("canceled");
    const abort = new AbortController();
    wrap("aborted", abort.signal);

    // The consumer stands in for a transport holding another request's stores.
    await store.run("other", async () => {
      assertEquals(await read.text(), "read");
      await canceled.body!.cancel();
      abort.abort();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assertEquals(seen, [
      ["read:pull", "read"],
      ["read:completed", "read"],
      ["read:complete", "read"],
      ["canceled:cancel", "canceled"],
      ["canceled:canceled", "canceled"],
      ["canceled:complete", "canceled"],
      ["aborted:cancel", "aborted"],
      ["aborted:canceled", "aborted"],
      ["aborted:complete", "aborted"],
    ]);
  });
});
