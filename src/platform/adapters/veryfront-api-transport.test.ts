import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  installMockFetch,
  observeFetchRequestInit,
  restoreMockFetch,
  withMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { MAX_VERYFRONT_API_RETRIES } from "#veryfront/utils/config-resource-limits.ts";
import {
  createCanonicalVeryfrontApiTransport,
  createVeryfrontApiTransport,
  MAX_VERYFRONT_API_SUCCESS_BODY_BYTES,
  readVeryfrontApiProblem,
  type TransportRetryConfig,
  withResponseHeaderObserver,
} from "./veryfront-api-transport.ts";

function rejectAbort(signal: AbortSignal, reject: (reason: Error) => void): void {
  const reason: unknown = signal.reason;
  assertInstanceOf(reason, Error);
  reject(reason);
}

const baseConfig = {
  baseUrl: "https://api.example.com",
  getToken: () => "token",
};

describe("Project API failure diagnostics", () => {
  function captureFailures() {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (
        (entry.message === "Request timed out" || entry.message === "Project API fetch failed") &&
        entry.context
      ) {
        records.push({ message: entry.message, ...entry.context });
      }
    });
    return { records, unsubscribe };
  }

  function transport(maxRetries: number) {
    return createCanonicalVeryfrontApiTransport(baseConfig.baseUrl, () => "private-login", {
      maxRetries,
      initialDelay: 0,
      maxDelay: 0,
    });
  }

  it("reports each release listing deadline at the phase that stalled", async () => {
    const { records, unsubscribe } = captureFailures();
    let calls = 0;
    try {
      await withMockFetch((_url, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            assertExists(signal);
            signal.addEventListener("abort", () => rejectAbort(signal, reject), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("private-content"));
              },
            }),
          ),
        );
      }, async () => {
        await assertRejects(
          () =>
            transport(1).request(
              "/projects/private-project/releases/private-release/files?cursor=private-value",
              {
                timeoutMs: 50,
              },
            ),
          VeryfrontError,
          "failed after 1 retries",
        );
      });
      assertEquals(calls, 2);
      assertEquals(records.map((r) => [r.operation, r.attempt, r.phase, r.timeoutMs]), [
        ["listReleaseFiles", 1, "headers", 50],
        ["listReleaseFiles", 2, "body", 50],
      ]);
      assertEquals(typeof records[0]!.dispatchMs, "number");
      assertEquals(records[0]!.bodyMs, undefined);
      assertEquals(typeof records[1]!.bodyMs, "number");
      assertEquals(typeof records[1]!.deadlineLagMs, "number");
      assertEquals(JSON.stringify(records).includes("private-"), false);
    } finally {
      unsubscribe();
    }
  });

  it("reports a rejected project fetch once and preserves the exhausted retry failure", async () => {
    const { records, unsubscribe } = captureFailures();
    let calls = 0;
    try {
      await withMockFetch(() => {
        calls++;
        return Promise.reject(new TypeError("fetch failed"));
      }, async () => {
        await assertRejects(
          () => transport(3).request("/projects/private-project"),
          VeryfrontError,
          "failed after 3 retries: fetch failed",
        );
      });
      assertEquals(calls, 4);
      assertEquals(records.map((r) => [r.operation, r.phase, r.attempt]), [[
        "getProject",
        "headers",
        4,
      ]]);
      assertEquals(typeof records[0]!.elapsedMs, "number");
      assertEquals(JSON.stringify(records).includes("private-"), false);
    } finally {
      unsubscribe();
    }
  });

  it("leaves caller cancellation out of project failures", async () => {
    const { records, unsubscribe } = captureFailures();
    const caller = new AbortController();
    try {
      await withMockFetch(() => {
        const reason = new Error("caller cancelled");
        caller.abort(reason);
        return Promise.reject(reason);
      }, async () => {
        await assertRejects(
          () => transport(1).request("/projects/p", { signal: caller.signal }),
          Error,
          "caller cancelled",
        );
      });
      assertEquals(records, []);
    } finally {
      unsubscribe();
    }
  });

  it("does not mistake an upstream AbortError or an HTTP 503 for a deadline", async () => {
    const { records, unsubscribe } = captureFailures();
    try {
      await withMockFetch(
        () => Promise.reject(new DOMException("upstream", "AbortError")),
        async () => {
          await assertRejects(() => transport(0).request("/projects/p"), VeryfrontError);
        },
      );
      assertEquals(records.map((r) => r.phase), ["headers"]);
      assertEquals(records[0]!.message, "Project API fetch failed");
      assertEquals(records[0]!.deadlineLagMs, undefined);
      await withMockFetch(() => Promise.resolve(new Response(null, { status: 503 })), async () => {
        await assertRejects(() => transport(0).request("/projects/p"), VeryfrontError, "503");
      });
      assertEquals(records.length, 1);
    } finally {
      unsubscribe();
    }
  });
});

describe("Veryfront API transport retry boundaries", () => {
  it("ignores an unrelated onResponseHeaders property on public request options", async () => {
    const options = {
      method: "GET",
      onResponseHeaders() {
        throw new Error("unrelated callback");
      },
    };
    await withMockFetch(() => Promise.resolve(Response.json({ data: [] })), async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      assertEquals(await transport.request("/projects/p/releases/r/files", options), { data: [] });
    });
  });

  it("does not resend a decoded response if its header observer fails", async () => {
    let calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.resolve(Response.json({ data: [] }));
    }, async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 1, initialDelay: 0, maxDelay: 0 },
        shouldRetry: () => true,
      });
      const init = withResponseHeaderObserver({}, () => {
        throw new Error("observer failed");
      });
      await assertRejects(
        () => transport.request("/projects/p/releases/r/files", init),
        Error,
        "observer failed",
      );
      assertEquals(calls, 1);
    });
  });

  it("removes competing API keys when the host selects bearer authentication", async () => {
    await withMockFetch((_url, init) => {
      const headers = new Headers(observeFetchRequestInit(init).headers);
      assertEquals(headers.get("Authorization"), "Bearer token");
      assertEquals(headers.get("X-API-Key"), null);
      return Promise.resolve(Response.json({ data: [] }));
    }, async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        authMode: "bearer",
        defaultHeaders: { "X-API-Key": "default-key" },
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      assertEquals(
        await transport.request("/runs", {
          headers: { "X-API-Key": "request-key" },
        }),
        { data: [] },
      );
    });
  });

  it("rejects unsupported authentication modes before reading credentials", () => {
    let reads = 0;
    assertThrows(
      () =>
        createVeryfrontApiTransport({
          ...baseConfig,
          getToken: () => {
            reads++;
            return "token";
          },
          authMode: "unsupported" as "bearer",
          retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        }),
      TypeError,
      "authMode",
    );
    assertEquals(reads, 0);
  });

  it("supports anonymous requests without reading or forwarding credentials", async () => {
    await withMockFetch((_url, init) => {
      assertEquals(new Headers(observeFetchRequestInit(init).headers).get("Authorization"), null);
      assertEquals(new Headers(observeFetchRequestInit(init).headers).get("X-API-Key"), null);
      return Promise.resolve(Response.json({ data: [] }));
    }, async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        authMode: "none",
        getToken: () => {
          throw new Error("anonymous requests must not read credentials");
        },
        defaultHeaders: { Authorization: "Bearer stale", "X-API-Key": "stale" },
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      assertEquals(await transport.request("/runs/event-types"), { data: [] });
    });
  });

  it("decodes a 204 response without trying to parse an empty JSON body", async () => {
    await withMockFetch(() => Promise.resolve(new Response(null, { status: 204 })), async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      assertEquals(await transport.request("/runs/run-1", { method: "DELETE" }), undefined);
    });
  });

  it("rejects retry policies that exceed ten total attempts", () => {
    assertThrows(
      () =>
        createVeryfrontApiTransport({
          ...baseConfig,
          retry: { maxRetries: 10, initialDelay: 0, maxDelay: 0 },
        }),
      RangeError,
      "maxRetries",
    );

    assertThrows(
      () =>
        createCanonicalVeryfrontApiTransport(
          "https://api.example.com",
          () => "token",
          { maxRetries: 10, initialDelay: 0, maxDelay: 0 },
        ),
      RangeError,
      "maxRetries",
    );
  });

  it("rejects a missing retry policy at direct JavaScript boundaries", () => {
    assertThrows(
      () =>
        createVeryfrontApiTransport({
          ...baseConfig,
          retry: undefined as unknown as TransportRetryConfig,
        }),
      RangeError,
      "retry config is required",
    );
  });

  it("rejects unsafe delays and inverted delay ranges", () => {
    for (
      const retry of [
        { maxRetries: 0, initialDelay: Number.NaN, maxDelay: 0 },
        { maxRetries: 0, initialDelay: 0, maxDelay: Number.POSITIVE_INFINITY },
        { maxRetries: 0, initialDelay: 2, maxDelay: 1 },
      ]
    ) {
      assertThrows(
        () => createVeryfrontApiTransport({ ...baseConfig, retry }),
        RangeError,
      );
    }
  });

  it("accepts nine retries as the ten-total-attempt boundary", () => {
    createVeryfrontApiTransport({
      ...baseConfig,
      retry: {
        maxRetries: MAX_VERYFRONT_API_RETRIES,
        initialDelay: 0,
        maxDelay: 0,
      },
    });
    createCanonicalVeryfrontApiTransport(
      baseConfig.baseUrl,
      baseConfig.getToken,
      {
        maxRetries: MAX_VERYFRONT_API_RETRIES,
        initialDelay: 0,
        maxDelay: 0,
      },
    );
  });

  it("composes caller cancellation with request timeout without retrying", async () => {
    const controller = new AbortController();
    let attempts = 0;
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });

    try {
      installMockFetch(
        ((_input: RequestInfo | URL, init?: RequestInit) => {
          attempts += 1;
          const signal = init?.signal;
          requestStarted?.();
          return new Promise<Response>((_resolve, reject) => {
            if (!signal) {
              reject(new Error("request did not receive an AbortSignal"));
              return;
            }
            if (signal.aborted) {
              rejectAbort(signal, reject);
              return;
            }
            signal.addEventListener("abort", () => rejectAbort(signal, reject), {
              once: true,
            });
          });
        }) as typeof fetch,
      );

      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 9, initialDelay: 0, maxDelay: 0 },
      });
      const pending = transport.request("/files", {
        signal: controller.signal,
      });
      await started;
      controller.abort(new DOMException("cancelled", "AbortError"));

      const error = await assertRejects(() => pending);
      assertInstanceOf(error, DOMException);
      assertEquals(error.name, "AbortError");
      assertEquals(attempts, 1);
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects pre-cancelled requests before reading credentials or fetching", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("cancelled", "AbortError"));
    let tokenReads = 0;
    let fetchCalls = 0;

    try {
      installMockFetch(
        (() => {
          fetchCalls += 1;
          return Promise.resolve(new Response("{}"));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        baseUrl: baseConfig.baseUrl,
        getToken: () => {
          tokenReads += 1;
          return "token";
        },
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      const error = await assertRejects(() =>
        transport.request("/files", { signal: controller.signal })
      );
      assertInstanceOf(error, DOMException);
      assertEquals(error.name, "AbortError");
      assertEquals(tokenReads, 0);
      assertEquals(fetchCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("captures the request token once so retries cannot observe a mid-flight token change", async () => {
    let tokenReads = 0;
    const authorizations: Array<string | null> = [];

    try {
      installMockFetch(
        ((_input: RequestInfo | URL, init?: RequestInit) => {
          authorizations.push(new Headers(init?.headers).get("authorization"));
          return Promise.resolve(
            authorizations.length === 1
              ? new Response(null, { status: 500, statusText: "Upstream failure" })
              : Response.json({ ok: true }),
          );
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        baseUrl: baseConfig.baseUrl,
        getToken: () => `token-${++tokenReads}`,
        retry: { maxRetries: 2, initialDelay: 0, maxDelay: 0 },
      });

      assertEquals(
        await transport.request("/files"),
        { ok: true },
        "the retried request must resolve with the successful attempt",
      );
      assertEquals(
        tokenReads,
        1,
        "the token provider must be read exactly once per request, not once per attempt",
      );
      assertEquals(
        authorizations,
        ["Bearer token-1", "Bearer token-1"],
        "every retry attempt must reuse the token captured for the request",
      );
    } finally {
      restoreMockFetch();
    }
  });
});

/** The problem document the API sends with an error response. */
function problemResponse(): Response {
  return new Response(
    JSON.stringify({
      type: "https://api.veryfront.com/errors/resource-not-found",
      title: "Resource Not Found",
      status: 404,
      detail: "Integration slack-mirror not found",
      instance: "/integrations/slack-mirror",
      slug: "resource-not-found",
      category: "RESOURCE",
      suggestion: "Verify the resource ID exists and you have access to it.",
    }),
    { status: 404, headers: { "Content-Type": "application/problem+json" } },
  );
}

/** Collect everything the logger writes while `run` executes. */
async function withCapturedConsole(run: () => Promise<void>): Promise<string[]> {
  const original = {
    debug: console.debug,
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(args.map((argument) => String(argument)).join(" "));
  };
  console.debug = capture;
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  try {
    await run();
  } finally {
    console.debug = original.debug;
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
  return lines;
}

describe("Veryfront API error problem details", () => {
  for (const status of [429, 503]) {
    it(`keeps the canonical retry wrapper when a ${status} response names a problem`, async () => {
      let attempts = 0;
      const transport = createCanonicalVeryfrontApiTransport(
        baseConfig.baseUrl,
        baseConfig.getToken,
        {
          maxRetries: 2,
          initialDelay: 0,
          maxDelay: 0,
        },
      );
      await withMockFetch(() => {
        attempts++;
        return Promise.resolve(Response.json(
          { slug: "service-busy", status, detail: "Resource name" },
          { status, statusText: "Busy" },
        ));
      }, async () => {
        const error = await assertRejects(() => transport.request("/files"));
        assertInstanceOf(error, VeryfrontError);
        assertEquals(attempts, 3);
        assertEquals(error.status, 500);
        assertEquals(
          error.message,
          `API request failed after 2 retries: API request failed: ${status} Busy`,
        );
      });
    });
  }

  it("exposes the slug, title, detail and status the server reported", async () => {
    await withMockFetch(() => Promise.resolve(problemResponse()), async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      const error = await assertRejects(() =>
        transport.request("/integrations/slack-mirror", { errorResponseMode: "problem" })
      );
      assertInstanceOf(error, VeryfrontError);
      const problem = readVeryfrontApiProblem(error);
      assertEquals(problem?.slug, "resource-not-found");
      assertEquals(problem?.title, "Resource Not Found");
      assertEquals(problem?.detail, "Integration slack-mirror not found");
      assertEquals(problem?.status, 404);
      assertEquals(problem?.instance, "/integrations/slack-mirror");
      assertEquals(
        problem?.suggestion,
        "Verify the resource ID exists and you have access to it.",
      );
      // The status line alone never said which problem it was.
      assertStringIncludes(error.message, "Integration slack-mirror not found");
    });
  });

  it("uses the last type segment when the problem omits its slug", async () => {
    await withMockFetch(
      () => Promise.resolve(Response.json({ type: "/errors/resource-not-found" }, { status: 404 })),
      async () => {
        const transport = createVeryfrontApiTransport({
          ...baseConfig,
          retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        });
        const error = await assertRejects(() =>
          transport.request("/files", { errorResponseMode: "problem" })
        );
        assertEquals(readVeryfrontApiProblem(error)?.slug, "resource-not-found");
        assertEquals(readVeryfrontApiProblem(error)?.status, 404);
      },
    );
  });

  it("keeps the problem out of diagnostics when the error body is excluded", async () => {
    await withMockFetch(() => Promise.resolve(problemResponse()), async () => {
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });
      const error = await assertRejects(() =>
        transport.request("/integrations/slack-mirror", {
          errorResponseMode: "problem",
          includeErrorBodyInDiagnostics: false,
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(readVeryfrontApiProblem(error), undefined);
      assertEquals(
        error.message.includes("slack-mirror not found"),
        false,
        "the upstream body must stay out of the message a caller excluded it from",
      );
    });
  });

  it("reports no problem for a body that does not name one", async () => {
    for (const body of ["", "<html>502</html>", '["resource-not-found"]', '{"detail":"nope"}']) {
      await withMockFetch(
        () => Promise.resolve(new Response(body, { status: 503 })),
        async () => {
          const transport = createVeryfrontApiTransport({
            ...baseConfig,
            retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
          });
          const error = await assertRejects(() =>
            transport.request("/runs", { errorResponseMode: "problem" })
          );
          assertEquals(readVeryfrontApiProblem(error), undefined);
        },
      );
    }
  });

  it("logs by default and stays silent in problem mode", async () => {
    const request = (errorResponseMode: "default" | "problem") =>
      withMockFetch(() => Promise.resolve(problemResponse()), async () => {
        const transport = createVeryfrontApiTransport({
          ...baseConfig,
          retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        });
        await assertRejects(() =>
          transport.request("/integrations/slack-mirror", { errorResponseMode })
        );
      });
    const logged = await withCapturedConsole(() => request("default"));
    assertEquals(
      logged.some((line) => line.includes("Request failed")),
      true,
      "a caller that never sees the error still needs the transport to report it",
    );
    const silent = await withCapturedConsole(() => request("problem"));
    assertEquals(
      silent.some((line) => line.includes("Request failed")),
      false,
      "a caller that handles the error must not also get console noise",
    );
  });
});

describe("Veryfront API transport authority and response boundaries", () => {
  it("rejects invalid success-body limits before reading credentials or fetching", async () => {
    let tokenReads = 0;
    let fetchCalls = 0;

    try {
      installMockFetch(
        (() => {
          fetchCalls += 1;
          return Promise.resolve(Response.json({ ok: true }));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        baseUrl: baseConfig.baseUrl,
        getToken: () => {
          tokenReads += 1;
          return "secret";
        },
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      for (
        const maxResponseBytes of [
          0,
          1.5,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          MAX_VERYFRONT_API_SUCCESS_BODY_BYTES + 1,
        ]
      ) {
        await assertRejects(
          () => transport.request("/files", { maxResponseBytes }),
          RangeError,
          "maxResponseBytes",
        );
      }
      assertEquals(tokenReads, 0);
      assertEquals(fetchCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("bounds and cancels successful response bodies before parsing", async () => {
    let cancellations = 0;
    let fetchCalls = 0;

    try {
      installMockFetch(
        (() => {
          fetchCalls += 1;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"ok":true}'));
            },
            cancel() {
              cancellations += 1;
            },
          });
          return Promise.resolve(new Response(body));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 3, initialDelay: 0, maxDelay: 0 },
        wrapFinalError: (error) => error,
      });

      await assertRejects(
        () => transport.request("/files", { maxResponseBytes: 4 }),
        Error,
        "successful response exceeded 4 bytes",
      );
      assertEquals(fetchCalls, 1);
      assertEquals(cancellations, 1);
    } finally {
      restoreMockFetch();
    }
  });

  it("accepts a successful JSON body exactly at the configured byte limit", async () => {
    try {
      installMockFetch((() => Promise.resolve(new Response("null"))) as typeof fetch);
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      assertEquals(
        await transport.request("/files", { maxResponseBytes: 4 }),
        null,
      );
    } finally {
      restoreMockFetch();
    }
  });

  it("snapshots the success-body limit before asynchronous fetch work", async () => {
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    try {
      installMockFetch(
        (async () => {
          await fetchGate;
          return new Response('{"ok":true}');
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        wrapFinalError: (error) => error,
      });
      const init = { maxResponseBytes: 4 };

      const pending = transport.request("/files", init);
      init.maxResponseBytes = 1_024;
      releaseFetch();

      await assertRejects(
        () => pending,
        Error,
        "successful response exceeded 4 bytes",
      );
    } finally {
      restoreMockFetch();
    }
  });

  it("snapshots nested bounded-field options before asynchronous fetch work", async () => {
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    try {
      installMockFetch(
        (async () => {
          await fetchGate;
          return new Response('{"content":"abcdef"}');
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        wrapFinalError: (error) => error,
      });
      const boundedField = { fieldName: "content", maximumBytes: 5 };
      const init = {
        maxResponseBytes: 14,
        jsonStringFieldWithinLimit: boundedField,
      };

      const pending = transport.request("/files", init);
      boundedField.maximumBytes = 6;
      init.maxResponseBytes = 1_024;
      releaseFetch();

      await assertRejects(() => pending, RangeError, "exceeds 5 UTF-8 bytes");
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects invalid UTF-8 success bodies without retrying", async () => {
    let fetchCalls = 0;
    try {
      installMockFetch(
        (() => {
          fetchCalls += 1;
          return Promise.resolve(new Response(new Uint8Array([0xff])));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 3, initialDelay: 0, maxDelay: 0 },
        wrapFinalError: (error) => error,
      });

      await assertRejects(
        () => transport.request("/files", { maxResponseBytes: 1 }),
        Error,
        "not valid UTF-8",
      );
      assertEquals(fetchCalls, 1);
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects and cancels oversized declared success bodies", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        cancelled = true;
      },
    });

    try {
      installMockFetch(
        (() =>
          Promise.resolve(
            new Response(body, { headers: { "content-length": "100" } }),
          )) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        shouldRetry: () => false,
        wrapFinalError: (error) => error,
      });

      await assertRejects(
        () => transport.request("/files", { maxResponseBytes: 4 }),
        Error,
        "successful response exceeded 4 bytes",
      );
      assertEquals(cancelled, true);
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects invalid or credential-bearing API base URLs at construction", () => {
    for (
      const baseUrl of [
        "not a URL",
        "ftp://api.example.com",
        "https://user:secret@api.example.com",
        "https://api.example.com?token=secret",
        "https://api.example.com#fragment",
      ]
    ) {
      assertThrows(
        () =>
          createVeryfrontApiTransport({
            ...baseConfig,
            baseUrl,
            retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
          }),
        TypeError,
      );
    }
  });

  it("rejects cross-origin absolute requests before reading credentials or fetching", async () => {
    let tokenReads = 0;
    let fetchCalls = 0;

    try {
      installMockFetch(
        (() => {
          fetchCalls += 1;
          return Promise.resolve(new Response("{}"));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        baseUrl: baseConfig.baseUrl,
        getToken: () => {
          tokenReads += 1;
          return "secret";
        },
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      await assertRejects(
        () => transport.request("https://attacker.example/files"),
        TypeError,
        "origin",
      );
      assertEquals(tokenReads, 0);
      assertEquals(fetchCalls, 0);
    } finally {
      restoreMockFetch();
    }
  });

  it("allows same-origin absolute requests and normalizes relative base paths", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];

    try {
      installMockFetch(
        ((input: RequestInfo | URL, init?: RequestInit) => {
          requests.push({
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return Promise.resolve(Response.json({ ok: true }));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        baseUrl: "https://api.example.com/root/",
        getToken: () => "secret",
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      await transport.request("/v1/files");
      await transport.request("https://api.example.com/v1/projects");

      assertEquals(requests, [
        {
          url: "https://api.example.com/root/v1/files",
          authorization: "Bearer secret",
        },
        {
          url: "https://api.example.com/v1/projects",
          authorization: "Bearer secret",
        },
      ]);
    } finally {
      restoreMockFetch();
    }
  });

  it("rejects redirects by default for credentialed API requests", async () => {
    const redirectPolicies: Array<RequestRedirect | undefined> = [];

    try {
      installMockFetch(
        ((_input: RequestInfo | URL, init?: RequestInit) => {
          redirectPolicies.push(init?.redirect);
          return Promise.resolve(Response.json({ ok: true }));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      await transport.request("/files");

      assertEquals(redirectPolicies, ["error"]);
    } finally {
      restoreMockFetch();
    }
  });

  it("uses explicit redirect policies when callers opt in", async () => {
    const redirectPolicies: Array<RequestRedirect | undefined> = [];

    try {
      installMockFetch(
        ((_input: RequestInfo | URL, init?: RequestInit) => {
          redirectPolicies.push(init?.redirect);
          return Promise.resolve(Response.json({ ok: true }));
        }) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      });

      await transport.request("/explicit-follow", { redirect: "follow" });
      await transport.request("/explicit-manual", { redirect: "manual" });

      assertEquals(redirectPolicies, ["follow", "manual"]);
    } finally {
      restoreMockFetch();
    }
  });

  it("bounds and cancels upstream error bodies while redacting diagnostic URLs", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(16 * 1024)));
      },
      cancel() {
        cancelled = true;
      },
    });

    try {
      installMockFetch(
        (() =>
          Promise.resolve(
            new Response(body, {
              status: 500,
              statusText: "Upstream failure",
            }),
          )) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        shouldRetry: () => false,
        wrapFinalError: (error) => error,
      });

      const error = await assertRejects(() =>
        transport.request(
          "https://api.example.com/files?access_token=secret&cursor=public",
        )
      );
      assertInstanceOf(error, Error);
      const context = (error as {
        context?: {
          details?: {
            url?: string;
            responseText?: string;
            responseTruncated?: boolean;
          };
        };
      }).context;
      assertEquals(
        context?.details?.url,
        "https://api.example.com/files?access_token=[REDACTED]&cursor=public",
      );
      assertEquals(context?.details?.responseText?.length, 8 * 1024);
      assertEquals(context?.details?.responseTruncated, true);
      assertEquals(cancelled, true);
    } finally {
      restoreMockFetch();
    }
  });

  it("omits the upstream error body when diagnostics opt out", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(16 * 1024)));
      },
      cancel() {
        cancelled = true;
      },
    });

    try {
      installMockFetch(
        (() =>
          Promise.resolve(
            new Response(body, {
              status: 500,
              statusText: "Upstream failure",
            }),
          )) as typeof fetch,
      );
      const transport = createVeryfrontApiTransport({
        ...baseConfig,
        retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        shouldRetry: () => false,
        wrapFinalError: (error) => error,
      });

      const error = await assertRejects(() =>
        transport.request(
          "https://api.example.com/files?access_token=secret&cursor=public",
          { includeErrorBodyInDiagnostics: false },
        )
      );
      assertInstanceOf(error, Error);
      const context = (error as {
        context?: {
          details?: {
            url?: string;
            responseText?: string;
            responseTruncated?: boolean;
          };
        };
      }).context;
      assertEquals(
        context?.details?.responseText,
        undefined,
        "opting out must keep the upstream body out of the error context",
      );
      assertEquals(
        context?.details?.url,
        "https://api.example.com/files?access_token=[REDACTED]&cursor=public",
        "the redacted URL must still be reported",
      );
      assertEquals(
        context?.details?.responseTruncated,
        true,
        "truncation must still be reported when the body is withheld",
      );
      assertEquals(cancelled, true, "the upstream body stream must still be cancelled");
    } finally {
      restoreMockFetch();
    }
  });

  it("authorizes every egress hop when an outbound policy is configured", async () => {
    const authorizedOrigin = "https://93.184.216.34";
    const retry = { maxRetries: 0, initialDelay: 0, maxDelay: 0 };
    const outboundPolicy = {
      authorizeUrl(url: URL) {
        if (url.origin !== authorizedOrigin) {
          throw new Error(`blocked: ${url.origin}`);
        }
      },
    };

    const authorized: Request[] = [];
    await withMockFetch(
      (input: URL | Request | string, init?: RequestInit) => {
        authorized.push(new Request(input, init));
        return Promise.resolve(Response.json({ ok: true }));
      },
      async () => {
        const transport = createVeryfrontApiTransport({
          baseUrl: authorizedOrigin,
          getToken: () => "secret",
          retry,
          outboundPolicy,
          wrapFinalError: (error) => error,
        });
        assertEquals(
          await transport.request("/files"),
          { ok: true },
          "an authorized origin must complete through the guarded transport",
        );
      },
    );
    assertEquals(
      authorized.length,
      1,
      "the authorized request must reach the outbound transport exactly once",
    );
    assertEquals(
      authorized[0]?.headers.get("authorization"),
      "Bearer secret",
      "the guarded path must forward the bearer credential",
    );

    await withMockFetch(
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: `${authorizedOrigin}/elsewhere` },
          }),
        ),
      async () => {
        const transport = createVeryfrontApiTransport({
          baseUrl: authorizedOrigin,
          getToken: () => "secret",
          retry,
          outboundPolicy,
          wrapFinalError: (error) => error,
        });
        await assertRejects(
          () => transport.request("/files"),
          Error,
          "redirect",
          "the guarded path must refuse redirects for credentialed requests",
        );
      },
    );

    const blocked: Request[] = [];
    await withMockFetch(
      (input: URL | Request | string, init?: RequestInit) => {
        blocked.push(new Request(input, init));
        return Promise.resolve(Response.json({ ok: true }));
      },
      async () => {
        const transport = createVeryfrontApiTransport({
          baseUrl: "https://93.184.216.35",
          getToken: () => "secret",
          retry,
          outboundPolicy,
          wrapFinalError: (error) => error,
        });
        await assertRejects(
          () => transport.request("/files"),
          Error,
          "blocked",
          "an unauthorized origin must be refused by the outbound policy",
        );
      },
    );
    assertEquals(
      blocked.length,
      0,
      "the bearer credential must never leave the process for an unauthorized origin",
    );
  });
});
