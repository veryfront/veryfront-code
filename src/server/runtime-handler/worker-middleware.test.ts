import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { MAX_MIDDLEWARE_BODY_BYTES } from "#veryfront/middleware/worker-middleware-protocol.ts";
import { runWorkerMiddleware } from "#veryfront/middleware/worker-middleware-work.ts";
import {
  abandonWorkerHostCalls,
  installWorkerHostCallSender,
  runWithWorkerHostCalls,
  settleWorkerHostCall,
} from "#veryfront/security/sandbox/worker-host-call.ts";
import type { RunProjectWork } from "../handlers/request/api/project-work-runner.ts";
import {
  ProjectMiddlewareUnavailableError,
  runMiddlewareInWorker,
  type WorkerMiddlewareOptions,
} from "./worker-middleware.ts";

const URL_UNDER_TEST = "https://project.test/account";

/** Runs both sides in one process. Only JSON and host calls cross between them. */
function connect(middleware: unknown, crossed: string[] = []): RunProjectWork {
  return async (input, { hostServices, signal }) => {
    const id = crypto.randomUUID();
    installWorkerHostCallSender(({ callId, service, payload }) => {
      crossed.push(service);
      const settled = hostServices![service]!(structuredClone(payload), {
        signal: new AbortController().signal,
      });
      settled.then(
        (value) => settleWorkerHostCall(callId, true, structuredClone(value)),
        () => settleWorkerHostCall(callId, false, undefined),
      );
    });
    const stopped = Promise.withResolvers<never>();
    signal?.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
    try {
      const work = runWithWorkerHostCalls(id, () =>
        runWorkerMiddleware({
          module: { default: middleware },
          moduleId: "test",
          input: JSON.parse(JSON.stringify(input)),
          signal: signal ?? new AbortController().signal,
        }));
      return JSON.parse(JSON.stringify(await Promise.race([work, stopped.promise])));
    } finally {
      abandonWorkerHostCalls(id);
    }
  };
}

function runMiddleware(
  middleware: MiddlewareHandler | MiddlewareHandler[],
  options: Partial<WorkerMiddlewareOptions> & { crossed?: string[] } = {},
): Promise<Response | undefined> {
  const { crossed, ...rest } = options;
  return runMiddlewareInWorker({
    run: connect(middleware, crossed),
    sourceFile: "middleware.ts",
    request: new Request(URL_UNDER_TEST),
    identity: null,
    next: () => Promise.resolve(new Response("page")),
    ...rest,
  });
}

function post(body: BodyInit): Request {
  return new Request(URL_UNDER_TEST, {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
}

describe("middleware in a project worker", () => {
  it("answers without next()", async () => {
    let called = false;
    const response = await runMiddleware((c) => c.text("no", { status: 401 }), {
      next: () => {
        called = true;
        return Promise.resolve(new Response("page"));
      },
    });
    assertEquals([response?.status, await response?.text()], [401, "no"]);
    assertEquals(called, false);
  });

  it("passes the handler's response on without copying it", async () => {
    const crossed: string[] = [];
    const page = new Response("page", { headers: { "x-page": "1" } });
    const response = await runMiddleware((_c, next) => next(), {
      crossed,
      next: () => Promise.resolve(page),
    });
    assertStrictEquals(response, page);
    assertEquals(crossed, ["middleware-next"]);
  });

  it("changes headers and status without copying the body", async () => {
    const crossed: string[] = [];
    const response = await runMiddleware(async (_c, next) => {
      const page = (await next())!;
      page.headers.append("set-cookie", "a=1");
      page.headers.append("set-cookie", "b=2");
      return new Response(page.body, { status: 202, headers: page.headers });
    }, { crossed });
    assertEquals([response?.status, response?.headers.getSetCookie()], [202, ["a=1", "b=2"]]);
    assertEquals(await response?.text(), "page");
    assertEquals(crossed, ["middleware-next"]);
  });

  it("keeps a stream open after the worker is done with the request", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    });
    const response = await runMiddleware(async (_c, next) => {
      const page = (await next())!;
      page.headers.set("x-seen", "1");
      return page;
    }, { next: () => Promise.resolve(new Response(body)) });
    stream.enqueue(new TextEncoder().encode("late"));
    stream.close();
    assertEquals([response?.headers.get("x-seen"), await response?.text()], ["1", "late"]);
  });

  it("sends a body the middleware rewrote", async () => {
    const response = await runMiddleware(async (_c, next) =>
      new Response((await (await next())!.text()).toUpperCase())
    );
    assertEquals(await response?.text(), "PAGE");
  });

  it("refuses to read or return more than the limit", async () => {
    const large = new Uint8Array(MAX_MIDDLEWARE_BODY_BYTES + 1);
    await assertRejects(() =>
      runMiddleware(async (_c, next) => new Response(await (await next())!.text()), {
        next: () => Promise.resolve(new Response(large)),
      })
    );
    await assertRejects(() => runMiddleware(() => new Response(large)));
  });

  it("leaves a request body nobody reads untouched, whatever its size", async () => {
    const crossed: string[] = [];
    const request = post(new Uint8Array(MAX_MIDDLEWARE_BODY_BYTES + 1));
    const { body } = request;
    const response = await runMiddleware((_c, next) => next(), {
      crossed,
      request,
      next: async () => {
        assertStrictEquals(request.body, body);
        return new Response(String((await request.arrayBuffer()).byteLength));
      },
    });
    assertEquals(await response?.text(), String(MAX_MIDDLEWARE_BODY_BYTES + 1));
    assertEquals(crossed, ["middleware-next"]);
  });

  it("lets middleware and the handler both read the request body", async () => {
    const request = post("hello");
    let seen = "";
    const response = await runMiddleware(async (c, next) => {
      seen = await c.req.text();
      return next();
    }, { request, next: async () => new Response(await request.text()) });
    assertEquals([seen, await response?.text()], ["hello", "hello"]);
  });

  it("hides the headers of the platform", async () => {
    const response = await runMiddleware((c) => c.json([...c.req.headers.keys()]), {
      request: new Request(URL_UNDER_TEST, {
        headers: { "x-token": "secret", "x-identity": "a", "x-own": "b" },
      }),
      denyHeaders: ["x-identity"],
    });
    assertEquals(await response?.json(), ["x-own"]);
  });

  it("runs next() once", async () => {
    let calls = 0;
    const next = () => {
      calls++;
      return Promise.resolve(new Response("page"));
    };
    await assertRejects(
      () =>
        runMiddleware(async (_c, step) => {
          await step();
          return step();
        }, { next }),
      Error,
    );
    assertEquals(calls, 1);
  });

  it("returns nothing when neither side answers", async () => {
    assertEquals(
      await runMiddleware((_c, next) => next(), { next: () => Promise.resolve(undefined) }),
      undefined,
    );
  });

  it("releases a response the middleware replaces", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const response = await runMiddleware(async (c, next) => {
      await next();
      return c.text("other");
    }, { next: () => Promise.resolve(new Response(body)) });
    assertEquals(await response?.text(), "other");
    assert(cancelled);
  });

  it("does not count next() against the time limit", async () => {
    const response = await runMiddleware((_c, next) => next(), {
      timeoutMs: 50,
      next: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return new Response("slow page");
      },
    });
    assertEquals(await response?.text(), "slow page");
  });

  it("is unavailable when middleware takes too long", async () => {
    let called = false;
    await assertRejects(
      () =>
        runMiddleware(() => new Promise<never>(() => {}), {
          timeoutMs: 20,
          next: () => {
            called = true;
            return Promise.resolve(undefined);
          },
        }),
      ProjectMiddlewareUnavailableError,
    );
    assertEquals(called, false);
  });

  it("is unavailable when the worker is lost before or after next()", async () => {
    for (const callsNext of [false, true]) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      await assertRejects(
        () =>
          runMiddleware([], {
            next: () => Promise.resolve(new Response(body)),
            run: async (_input, { hostServices }) => {
              if (callsNext) {
                await hostServices!["middleware-next"]!(null, {
                  signal: new AbortController().signal,
                });
              }
              throw new Error("Worker crashed");
            },
          }),
        ProjectMiddlewareUnavailableError,
      );
      assertEquals(cancelled, callsNext);
    }
  });

  it("refuses an answer that names a body it does not have", async () => {
    await assertRejects(
      () =>
        runMiddleware([], {
          run: () => Promise.resolve({ status: 200, statusText: "", headers: [], body: "next" }),
        }),
      TypeError,
    );
    await assertRejects(
      () => runMiddleware([], { run: () => Promise.resolve({ status: 99 }) }),
      TypeError,
    );
  });

  it("releases the handler's body when the answer cannot be used", async () => {
    const heads = [
      { status: 204, statusText: "", headers: [] },
      { status: 200, statusText: "", headers: [["not a name", "1"]] },
    ];
    for (const head of heads) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      await assertRejects(() =>
        runMiddleware([], {
          next: () => Promise.resolve(new Response(body)),
          run: async (_input, { hostServices }) => {
            await hostServices!["middleware-next"]!(null, { signal: new AbortController().signal });
            return { ...head, body: "next" };
          },
        }), TypeError);
      assert(cancelled);
    }
  });

  it("joins the chunks of a body and refuses empty ones", async () => {
    const call = { signal: new AbortController().signal };
    const response = await runMiddleware([], {
      run: async (_input, { hostServices }) => {
        const write = hostServices!["middleware-write"]!;
        await assertRejects(async () => await write(new Uint8Array(), call));
        for (let i = 0; i < 3000; i++) await write(new Uint8Array([i % 256]), call);
        return { status: 200, statusText: "", headers: [], body: "written" };
      },
    });
    assertEquals(
      new Uint8Array(await response!.arrayBuffer()),
      Uint8Array.from({ length: 3000 }, (_, i) => i % 256),
    );
  });

  it("refuses a body stream that holds text", async () => {
    const error = await assertRejects(
      () =>
        runMiddleware(() =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue("text");
                controller.close();
              },
            }),
          )
        ),
      ProjectMiddlewareUnavailableError,
    );
    // Both sides run in one process here, so nothing marks the error as the worker's answer.
    assertInstanceOf((error as Error).cause, TypeError);
  });

  it("ends a failed request only after its handler has", async () => {
    let handled = false;
    await assertRejects(
      () =>
        runMiddleware([], {
          next: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            handled = true;
            return undefined;
          },
          run: (_input, { hostServices }) => {
            void hostServices!["middleware-next"]!(null, { signal: new AbortController().signal });
            return Promise.reject(new Error("Worker crashed"));
          },
        }),
      ProjectMiddlewareUnavailableError,
    );
    assert(handled);
  });
});
