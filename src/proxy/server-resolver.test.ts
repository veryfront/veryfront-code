import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert";
import { DedicatedServerLookupUnavailable, ServerResolver } from "./server-resolver.ts";

// Minimal HTTP server for testing — bind to 127.0.0.1 to avoid IPv6 flakiness
function createMockApi(
  handler: (req: Request) => Response | Promise<Response>,
): { url: string; close: () => Promise<void> } {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    handler,
  );
  const addr = server.addr as Deno.NetAddr;
  return {
    url: `http://${addr.hostname}:${addr.port}`,
    close: () => server.shutdown(),
  };
}

Deno.test("ServerResolver", async (t) => {
  await t.step("returns dedicated server URL when environment has running server", async () => {
    const api = createMockApi(() =>
      Response.json({
        server: {
          id: "srv-1",
          short_id: "4281039506",
          hostname: "veryfront-server-4281039506.veryfront-production.svc.cluster.local",
          status: "running",
        },
      })
    );
    const resolver = new ServerResolver(api.url, "", "");
    try {
      const result = await resolver.resolve("env-001");
      assertEquals(
        result,
        "http://veryfront-server-4281039506.veryfront-production.svc.cluster.local",
      );
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("returns null when no dedicated server", async () => {
    const api = createMockApi(() => Response.json({ server: null }));
    const resolver = new ServerResolver(api.url, "", "");
    try {
      const result = await resolver.resolve("env-002");
      assertEquals(result, null);
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("returns null when environmentId is undefined", async () => {
    const resolver = new ServerResolver("http://unused", "", "");
    try {
      const result = await resolver.resolve(undefined);
      assertEquals(result, null);
    } finally {
      resolver.close();
    }
  });

  await t.step("caches result and reuses on second call", async () => {
    let callCount = 0;
    const api = createMockApi(() => {
      callCount++;
      return Response.json({
        server: {
          id: "srv-1",
          short_id: "1234567890",
          hostname: "veryfront-server-1234567890.ns.svc.cluster.local",
          status: "running",
        },
      });
    });
    const resolver = new ServerResolver(api.url, "", "", 5_000);
    try {
      await resolver.resolve("env-cached");
      await resolver.resolve("env-cached");
      assertEquals(callCount, 1, "should only call API once due to cache");
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("expires cached results at the configured monotonic deadline", async () => {
    let now = 100;
    let callCount = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30,
      {
        now: () => now,
        fetchImpl: () => {
          callCount++;
          return Promise.resolve(Response.json({ server: null }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-expiry"), null);
      now = 129;
      assertEquals(await resolver.resolve("env-expiry"), null);
      assertEquals(callCount, 1);
      now = 130;
      assertEquals(await resolver.resolve("env-expiry"), null);
      assertEquals(callCount, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("returns null and does not throw when API is unreachable", async () => {
    const resolver = new ServerResolver("http://localhost:1", "", "");
    try {
      const result = await resolver.resolve("env-unreachable");
      assertEquals(result, null);
    } finally {
      resolver.close();
    }
  });

  await t.step("returns null when API returns non-OK status", async () => {
    const api = createMockApi(() => new Response("Internal Server Error", { status: 500 }));
    const resolver = new ServerResolver(api.url, "", "");
    try {
      const result = await resolver.resolve("env-500");
      assertEquals(result, null);
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("sends basic auth when credentials are configured", async () => {
    let receivedAuth = "";
    const api = createMockApi((req) => {
      receivedAuth = req.headers.get("authorization") || "";
      return Response.json({ server: null });
    });
    const resolver = new ServerResolver(api.url, "admin", "secret123");
    try {
      await resolver.resolve("env-auth");
      assertEquals(receivedAuth, `Basic ${btoa("admin:secret123")}`);
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("deduplicates concurrent requests for same environment", async () => {
    let callCount = 0;
    const api = createMockApi(async () => {
      callCount++;
      await new Promise((r) => setTimeout(r, 50)); // simulate latency
      return Response.json({ server: null });
    });
    const resolver = new ServerResolver(api.url, "", "");
    try {
      // Fire 3 concurrent requests for the same environment
      const [r1, r2, r3] = await Promise.all([
        resolver.resolve("env-dedup"),
        resolver.resolve("env-dedup"),
        resolver.resolve("env-dedup"),
      ]);
      assertEquals(r1, null);
      assertEquals(r2, null);
      assertEquals(r3, null);
      assertEquals(callCount, 1, "should deduplicate to single API call");
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("deduplicates transient failures without rejecting followers", async () => {
    let callCount = 0;
    const api = createMockApi(async () => {
      callCount++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response("Service Unavailable", { status: 503 });
    });
    const resolver = new ServerResolver(api.url, "", "");
    try {
      assertEquals(
        await Promise.all([
          resolver.resolve("env-shared-error"),
          resolver.resolve("env-shared-error"),
          resolver.resolve("env-shared-error"),
        ]),
        [null, null, null],
      );
      assertEquals(callCount, 1);
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("does not cache transient API errors (retries on next request)", async () => {
    let callCount = 0;
    const api = createMockApi(() => {
      callCount++;
      if (callCount === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return Response.json({
        server: {
          id: "srv-1",
          short_id: "9999999999",
          hostname: "veryfront-server-9999999999.ns.svc.cluster.local",
          status: "running",
        },
      });
    });
    const resolver = new ServerResolver(api.url, "", "", 30_000);
    try {
      // First call: API returns 503 → should return null (fallback) but NOT cache
      const r1 = await resolver.resolve("env-transient");
      assertEquals(r1, null);

      // Second call: API now healthy → should hit API again (not use cached null)
      const r2 = await resolver.resolve("env-transient");
      assertEquals(
        r2,
        "http://veryfront-server-9999999999.ns.svc.cluster.local",
      );
      assertEquals(callCount, 2, "should call API twice (error was not cached)");
    } finally {
      resolver.close();
      await api.close();
    }
  });

  await t.step("preserves a path-prefixed API base", async () => {
    let requestedUrl = "";
    const resolver = new ServerResolver(
      "https://api.example.com/control/",
      "",
      "",
      0,
      {
        fetchImpl: (input) => {
          requestedUrl = input.toString();
          return Promise.resolve(Response.json({ server: null }));
        },
      },
    );
    try {
      await resolver.resolve("env-path");
      const requested = new URL(requestedUrl);
      assertEquals(
        requested.pathname,
        "/control/internal/environment-server",
      );
      assertEquals(requested.searchParams.get("environmentId"), "env-path");
    } finally {
      resolver.close();
    }
  });

  await t.step("rejects unsafe construction and environment identifiers", async () => {
    assertThrows(
      () => new ServerResolver("file:///tmp/api", "", ""),
      TypeError,
      "HTTP(S)",
    );
    assertThrows(
      () => new ServerResolver("https://api.exam\tple.com", "", ""),
      TypeError,
      "invalid",
    );
    assertThrows(
      () => new ServerResolver("https://api.example.com", "user", ""),
      TypeError,
      "configured together",
    );
    // A colon in the user would splice the basic-auth principal.
    assertThrows(
      () => new ServerResolver("https://api.example.com", "ad:min", "pw"),
      TypeError,
      "Dedicated server API user is invalid",
    );
    assertThrows(
      () => new ServerResolver("https://api.example.com", " admin ", "pw"),
      TypeError,
      "Dedicated server API user is invalid",
    );
    // Control characters must never reach the Authorization header value.
    assertThrows(
      () => new ServerResolver("https://api.example.com", "admin", "pw\u0000"),
      TypeError,
      "Dedicated server API password is invalid",
    );
    assertThrows(
      () => new ServerResolver("https://api.example.com", "", "", -1),
      RangeError,
      "cache TTL",
    );
    assertThrows(
      () =>
        new ServerResolver(
          "https://api.example.com",
          "",
          "",
          1_000,
          { maxEntry: 1 } as never,
        ),
      TypeError,
      "unknown option",
    );
    let optionReads = 0;
    const accessorOptions = Object.defineProperty({}, "maxEntries", {
      get() {
        optionReads++;
        return 1;
      },
    });
    assertThrows(
      () =>
        new ServerResolver(
          "https://api.example.com",
          "",
          "",
          1_000,
          accessorOptions,
        ),
      TypeError,
      "data property",
    );
    assertEquals(optionReads, 0);

    const resolver = new ServerResolver("https://api.example.com", "", "");
    try {
      await assertRejects(
        () => resolver.resolve(" environment"),
        TypeError,
        "environment ID",
      );
    } finally {
      resolver.close();
    }
  });

  await t.step("rejects malformed and inactive server targets", async () => {
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        fetchImpl: (_input) => {
          calls++;
          return Promise.resolve(Response.json({
            server: {
              id: "srv-1",
              short_id: "short-1",
              hostname: calls === 1
                ? "internal.example.com/path"
                : calls === 2
                ? "internal.example.com"
                : "127.1",
              status: calls === 2 ? "stopped" : "running",
            },
          }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-invalid-host"), null);
      assertEquals(await resolver.resolve("env-stopped"), null);
      assertEquals(await resolver.resolve("env-stopped"), null);
      assertEquals(await resolver.resolve("env-ambiguous-host"), null);
      assertEquals(calls, 3, "the inactive result should be cached");
    } finally {
      resolver.close();
    }
  });

  await t.step("does not cache malformed control-plane answers", async () => {
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        fetchImpl: () => {
          calls++;
          return Promise.resolve(Response.json({
            server: calls === 1
              ? {
                id: "srv-1",
                short_id: "short-1",
                hostname: "server.internal",
                status: "run\u0000ning",
              }
              : null,
          }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-malformed-status"), null);
      assertEquals(await resolver.resolve("env-malformed-status"), null);
      assertEquals(calls, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("bounds and type-checks control-plane response bodies", async () => {
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        fetchImpl: () => {
          calls++;
          if (calls === 1) {
            return Promise.resolve(
              new Response("{}", {
                headers: { "content-type": "text/plain" },
              }),
            );
          }
          return Promise.resolve(
            new Response("x".repeat(64 * 1_024 + 1), {
              headers: { "content-type": "application/json" },
            }),
          );
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-content-type"), null);
      assertEquals(await resolver.resolve("env-oversized"), null);
      assertEquals(calls, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("bounds cache entries with LRU eviction", async () => {
    const calls = new Map<string, number>();
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        maxEntries: 2,
        fetchImpl: (input) => {
          const requestUrl = new URL(input.toString());
          const environmentId = requestUrl.searchParams.get("environmentId")!;
          calls.set(environmentId, (calls.get(environmentId) ?? 0) + 1);
          return Promise.resolve(Response.json({
            server: {
              id: `server-${environmentId}`,
              short_id: `short-${environmentId}`,
              hostname: `${environmentId}.internal`,
              status: "running",
            },
          }));
        },
      },
    );
    try {
      await resolver.resolve("env-1");
      await resolver.resolve("env-2");
      await resolver.resolve("env-1");
      await resolver.resolve("env-3");
      await resolver.resolve("env-2");

      assertEquals(calls.get("env-1"), 1);
      assertEquals(calls.get("env-2"), 2);
      assertEquals(calls.get("env-3"), 1);
    } finally {
      resolver.close();
    }
  });

  await t.step("bounds distinct in-flight lookups", async () => {
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        maxInflight: 1,
        fetchImpl: async () => {
          calls++;
          markFetchStarted();
          await fetchGate;
          return Response.json({ server: null });
        },
      },
    );
    try {
      const first = resolver.resolve("env-first");
      await fetchStarted;
      assertEquals(await resolver.resolve("env-overflow"), null);
      assertEquals(calls, 1);
      releaseFetch();
      assertEquals(await first, null);
    } finally {
      resolver.close();
    }
  });

  await t.step("retains lookup capacity until an error body cancellation settles", async () => {
    const cancellationGate = Promise.withResolvers<void>();
    const cancellationStarted = Promise.withResolvers<void>();
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        maxInflight: 1,
        fetchImpl: () => {
          calls++;
          if (calls > 1) return Promise.resolve(Response.json({ server: null }));
          return Promise.resolve(
            new Response(
              new ReadableStream({
                cancel() {
                  cancellationStarted.resolve();
                  return cancellationGate.promise;
                },
              }),
              { status: 500 },
            ),
          );
        },
      },
    );
    try {
      const first = resolver.resolve("env-hostile-body");
      await cancellationStarted.promise;

      let firstSettled = false;
      void first.then(() => {
        firstSettled = true;
      });
      await Promise.resolve();
      assertEquals(firstSettled, false);
      assertEquals(await resolver.resolve("env-at-capacity"), null);
      assertEquals(calls, 1);

      cancellationGate.resolve();
      assertEquals(await first, null);
      assertEquals(await resolver.resolve("env-after-cancellation"), null);
      assertEquals(calls, 2);
    } finally {
      cancellationGate.resolve();
      resolver.close();
    }
  });

  await t.step("bounds a fetch implementation that ignores cancellation", async () => {
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        maxInflight: 1,
        requestTimeoutMs: 5,
        fetchImpl: () => {
          calls++;
          return new Promise<Response>(() => {});
        },
      },
    );
    try {
      const startedAt = performance.now();
      assertEquals(await resolver.resolve("env-timeout"), null);
      assertEquals(performance.now() - startedAt < 250, true);
      assertEquals(await resolver.resolve("env-capacity"), null);
      assertEquals(calls, 1);
    } finally {
      resolver.close();
    }
  });

  await t.step("retains detached capacity until a late response cancellation settles", async () => {
    const lateResponse = Promise.withResolvers<Response>();
    const cancellationGate = Promise.withResolvers<void>();
    const cancellationStarted = Promise.withResolvers<void>();
    let calls = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        maxInflight: 1,
        requestTimeoutMs: 5,
        fetchImpl: () => {
          calls++;
          if (calls === 1) return lateResponse.promise;
          return Promise.resolve(Response.json({ server: null }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-timeout"), null);
      assertEquals(await resolver.resolve("env-still-detached"), null);
      assertEquals(calls, 1);

      lateResponse.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancellationStarted.resolve();
              return cancellationGate.promise;
            },
          }),
        ),
      );
      await cancellationStarted.promise;
      assertEquals(await resolver.resolve("env-cancelling-late-body"), null);
      assertEquals(calls, 1);

      cancellationGate.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assertEquals(await resolver.resolve("env-after-late-cancellation"), null);
      assertEquals(calls, 2);
    } finally {
      cancellationGate.resolve();
      resolver.close();
    }
  });

  await t.step("shares capacity between live and cancellation-ignoring work", async () => {
    let calls = 0;
    let markSecondStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        maxInflight: 2,
        requestTimeoutMs: 5,
        fetchImpl: () => {
          calls++;
          if (calls === 2) markSecondStarted();
          return new Promise<Response>(() => {});
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-detached"), null);
      const live = resolver.resolve("env-live");
      await secondStarted;
      assertEquals(await resolver.resolve("env-over-capacity"), null);
      assertEquals(calls, 2);
      resolver.close();
      assertEquals(await live, null);
    } finally {
      resolver.close();
    }
  });

  await t.step("applies the request deadline while reading the response body", async () => {
    let calls = 0;
    let cancellations = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      0,
      {
        requestTimeoutMs: 5,
        fetchImpl: () => {
          calls++;
          if (calls > 1) {
            return Promise.resolve(Response.json({ server: null }));
          }
          return Promise.resolve(
            new Response(
              new ReadableStream({
                pull: () => new Promise<void>(() => {}),
                cancel: () => {
                  cancellations++;
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          );
        },
      },
    );
    try {
      const startedAt = performance.now();
      assertEquals(await resolver.resolve("env-body-timeout"), null);
      assertEquals(performance.now() - startedAt < 250, true);
      assertEquals(cancellations, 1);
      assertEquals(await resolver.resolve("env-after-timeout"), null);
      assertEquals(calls, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step(
    "routes to a dedicated server soon after it starts running",
    async () => {
      let now = 1_000;
      let status = "pending";
      let callCount = 0;
      const resolver = new ServerResolver(
        "https://api.example.com",
        "",
        "",
        30_000,
        {
          now: () => now,
          fetchImpl: () => {
            callCount++;
            return Promise.resolve(Response.json({
              server: {
                id: "server-starting",
                short_id: "short-starting",
                hostname: "starting.internal",
                status,
              },
            }));
          },
        },
      );
      try {
        assertEquals(await resolver.resolve("env-starting"), null);
        // Requests during startup share one lookup per short window.
        assertEquals(await resolver.resolve("env-starting"), null);
        assertEquals(callCount, 1);

        status = "running";
        now += 1_000;
        assertEquals(await resolver.resolve("env-starting"), "http://starting.internal");
        assertEquals(callCount, 2);

        // A running answer keeps the full cache TTL.
        now += 29_999;
        assertEquals(await resolver.resolve("env-starting"), "http://starting.internal");
        assertEquals(callCount, 2);
      } finally {
        resolver.close();
      }
    },
  );

  await t.step("keeps the full cache TTL for environments without a server", async () => {
    let now = 1_000;
    let callCount = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        now: () => now,
        fetchImpl: () => {
          callCount++;
          return Promise.resolve(Response.json({ server: null }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-shared"), null);
      now += 29_999;
      assertEquals(await resolver.resolve("env-shared"), null);
      assertEquals(callCount, 1);
    } finally {
      resolver.close();
    }
  });

  await t.step("invalidate drops a cached answer for one environment", async () => {
    let server: Record<string, string> | null = null;
    let callCount = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        now: () => 1_000,
        fetchImpl: () => {
          callCount++;
          return Promise.resolve(Response.json({ server }));
        },
      },
    );
    try {
      assertEquals(await resolver.resolve("env-assigned"), null);
      assertEquals(await resolver.resolve("env-other"), null);
      assertEquals(callCount, 2);

      server = {
        id: "server-new",
        short_id: "short-new",
        hostname: "new.internal",
        status: "running",
      };
      resolver.invalidate("env-assigned");
      assertEquals(await resolver.resolve("env-assigned"), "http://new.internal");
      assertEquals(callCount, 3);
      // Other environments keep their cached answer.
      assertEquals(await resolver.resolve("env-other"), null);
      assertEquals(callCount, 3);
      resolver.invalidate(undefined);
    } finally {
      resolver.close();
    }
  });

  await t.step("invalidate fences the cache write of an in-flight lookup", async () => {
    let resolveFetch!: (response: Response) => void;
    let callCount = 0;
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        now: () => 1_000,
        fetchImpl: () => {
          callCount++;
          if (callCount === 1) {
            return new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          }
          return Promise.resolve(Response.json({
            server: {
              id: "server-new",
              short_id: "short-new",
              hostname: "new.internal",
              status: "running",
            },
          }));
        },
      },
    );
    try {
      const stale = resolver.resolve("env-inflight");
      while (callCount === 0) await Promise.resolve();
      resolver.invalidate("env-inflight");
      resolveFetch(Response.json({ server: null }));
      assertEquals(await stale, null);
      assertEquals(await resolver.resolve("env-inflight"), "http://new.internal");
      assertEquals(callCount, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("close aborts a lookup whose environment was invalidated", async () => {
    const signals: AbortSignal[] = [];
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        fetchImpl: (_input, init) => {
          const signal = init?.signal as AbortSignal;
          signals.push(signal);
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      },
    );
    const invalidated = resolver.resolve("env-invalidated");
    while (signals.length < 1) await Promise.resolve();
    resolver.invalidate("env-invalidated");
    // A replacement lookup takes the same key.
    const replacement = resolver.resolve("env-invalidated");
    while (signals.length < 2) await Promise.resolve();

    resolver.close();

    assertEquals(signals.map((signal) => signal.aborted), [true, true]);
    assertEquals(await invalidated, null);
    assertEquals(await replacement, null);
  });

  await t.step("close aborts pending work and fences late cache writes", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchResult = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const resolver = new ServerResolver(
      "https://api.example.com",
      "",
      "",
      30_000,
      {
        fetchImpl: () => fetchResult,
      },
    );
    const lookup = resolver.resolve("env-close");
    await Promise.resolve();
    resolver.close();

    assertEquals(await lookup, null);
    resolveFetch(Response.json({
      server: {
        id: "server-late",
        short_id: "short-late",
        hostname: "late.internal",
        status: "running",
      },
    }));
    await assertRejects(
      () => resolver.resolve("env-close"),
      Error,
      "closed",
    );
  });
});

Deno.test("strict dedicated assignment resolution", async (t) => {
  const strict = { requireAssignment: true };
  await t.step(
    "framework routing requires a fresh assignment with its own server identity",
    async () => {
      let calls = 0;
      const hostname = "veryfront-server-2847395106.veryfront-server-2847395106.svc.cluster.local";
      const fetchImpl = () =>
        Promise.resolve(Response.json(
          ++calls === 1
            ? {
              assignment: "running",
              server: { id: "srv", short_id: "2847395106", hostname, status: "running" },
            }
            : { assignment: "unavailable", server: null },
        ));
      for (const options of [{}, { ...strict, cacheAssignments: true }]) {
        const resolver = new ServerResolver("https://api.example.test", "", "", 0, {
          ...options,
          fetchImpl,
        });
        try {
          await assertRejects(
            () => resolver.resolveFrameworkAssignment("env"),
            DedicatedServerLookupUnavailable,
          );
        } finally {
          resolver.close();
        }
      }
      assertEquals(calls, 0);
      const resolver = new ServerResolver("https://api.example.test", "", "", 0, {
        ...strict,
        fetchImpl,
      });
      try {
        const targetUrl = `http://${hostname}`;
        assertEquals(
          await Promise.all([
            resolver.resolve("env"),
            resolver.resolveFrameworkAssignment("env"),
          ]),
          [targetUrl, { shortId: "2847395106", targetUrl }],
        );
        assertEquals(calls, 1);
        await assertRejects(
          () => resolver.resolveFrameworkAssignment("env"),
          DedicatedServerLookupUnavailable,
        );
        assertEquals(calls, 2);
      } finally {
        resolver.close();
      }
    },
  );
  await t.step("strict assignment option must be boolean", () => {
    assertThrows(
      () =>
        new ServerResolver("https://api.example.com", "", "", 0, {
          requireAssignment: "yes" as never,
        }),
      TypeError,
    );
  });
  await t.step("explicitly unassigned environment uses shared routing", async () => {
    const api = createMockApi(() => Response.json({ server: null, assignment: "none" }));
    const resolver = new ServerResolver(api.url, "", "", 30_000, strict);
    try {
      assertEquals(await resolver.resolve("env-unassigned"), null);
    } finally {
      resolver.close();
      await api.close();
    }
  });
  await t.step("assigned but unavailable fails closed", async () => {
    const api = createMockApi(() => Response.json({ server: null, assignment: "unavailable" }));
    const resolver = new ServerResolver(api.url, "", "", 0, strict);
    try {
      await assertRejects(() => resolver.resolve("env-pending"), Error);
    } finally {
      resolver.close();
      await api.close();
    }
  });
  await t.step("legacy null, malformed assignment and transport error fail closed", async () => {
    for (
      const body of [{ server: null }, { server: null, assignment: "unknown" }, {
        server: { status: "running" },
        assignment: "none",
      }]
    ) {
      const api = createMockApi(() => Response.json(body));
      const resolver = new ServerResolver(api.url, "", "", 0, strict);
      try {
        await assertRejects(() => resolver.resolve("env-unknown"), Error);
      } finally {
        resolver.close();
        await api.close();
      }
    }
    const resolver = new ServerResolver("http://localhost:1", "", "", 0, strict);
    try {
      await assertRejects(() => resolver.resolve("env-transport"), Error);
    } finally {
      resolver.close();
    }
  });
  await t.step("strict no-assignment is not cached across a new assignment", async () => {
    let assigned = false;
    let calls = 0;
    const api = createMockApi(() => {
      calls++;
      return assigned
        ? Response.json({
          assignment: "running",
          server: {
            id: "srv-later",
            short_id: "4281039506",
            hostname: "veryfront-server-4281039506.owned.svc.cluster.local",
            status: "running",
          },
        })
        : Response.json({ server: null, assignment: "none" });
    });
    const resolver = new ServerResolver(api.url, "", "", 30_000, strict);
    try {
      assertEquals(await resolver.resolve("env-later"), null);
      assigned = true;
      assertEquals(
        await resolver.resolve("env-later"),
        "http://veryfront-server-4281039506.owned.svc.cluster.local",
      );
      assertEquals(calls, 2);
    } finally {
      resolver.close();
      await api.close();
    }
  });
  await t.step("strict running assignment is rechecked before the next request", async () => {
    let available = true;
    let calls = 0;
    const api = createMockApi(() => {
      calls++;
      return available
        ? Response.json({
          assignment: "running",
          server: {
            id: "srv-current",
            short_id: "4281039506",
            hostname: "veryfront-server-4281039506.owned.svc.cluster.local",
            status: "running",
          },
        })
        : Response.json({ server: null, assignment: "unavailable" });
    });
    const resolver = new ServerResolver(api.url, "", "", 30_000, strict);
    try {
      assertEquals(
        await resolver.resolve("env-current"),
        "http://veryfront-server-4281039506.owned.svc.cluster.local",
      );
      available = false;
      await assertRejects(() => resolver.resolve("env-current"), Error);
      assertEquals(calls, 2);
    } finally {
      resolver.close();
      await api.close();
    }
  });
  await t.step("strict lookup capacity refuses instead of sharing", async () => {
    const gate = Promise.withResolvers<Response>();
    const resolver = new ServerResolver("https://api.example.com", "", "", 0, {
      ...strict,
      maxInflight: 1,
      requestTimeoutMs: 30,
      fetchImpl: () => gate.promise,
    });
    try {
      const first = resolver.resolve("env-first");
      await Promise.resolve();
      await assertRejects(() => resolver.resolve("env-second"), Error);
      gate.resolve(Response.json({ server: null, assignment: "none" }));
      assertEquals(await first, null);
    } finally {
      gate.resolve(Response.json({ server: null, assignment: "none" }));
      resolver.close();
    }
  });
  await t.step("strict close rejects an in-flight assignment lookup", async () => {
    const gate = Promise.withResolvers<Response>();
    const resolver = new ServerResolver("https://api.example.com", "", "", 0, {
      ...strict,
      fetchImpl: () => gate.promise,
    });
    try {
      const pending = resolver.resolve("env-closing");
      await Promise.resolve();
      resolver.close();
      gate.resolve(Response.json({
        assignment: "running",
        server: {
          id: "srv-closing",
          short_id: "4281039506",
          hostname: "veryfront-server-4281039506.owned.svc.cluster.local",
          status: "running",
        },
      }));
      await assertRejects(() => pending, Error);
    } finally {
      gate.resolve(Response.json({ server: null, assignment: "none" }));
      resolver.close();
    }
  });
  await t.step("strict close converts a late lookup failure to unavailable", async () => {
    const gate = Promise.withResolvers<Response>();
    const resolver = new ServerResolver("https://api.example.com", "", "", 0, {
      ...strict,
      fetchImpl: () => gate.promise,
    });
    try {
      const pending = resolver.resolve("env-closing-error");
      await Promise.resolve();
      resolver.close();
      gate.reject(new Error("late transport failure"));
      await assertRejects(() => pending, Error);
    } finally {
      resolver.close();
    }
  });
  await t.step("running assignment resolves only the dedicated URL", async () => {
    const api = createMockApi(() =>
      Response.json({
        assignment: "running",
        server: {
          id: "srv-1",
          short_id: "4281039506",
          hostname: "veryfront-server-4281039506.owned.svc.cluster.local",
          status: "running",
        },
      })
    );
    const resolver = new ServerResolver(api.url, "", "", 0, strict);
    try {
      assertEquals(
        await resolver.resolve("env-assigned"),
        "http://veryfront-server-4281039506.owned.svc.cluster.local",
      );
    } finally {
      resolver.close();
      await api.close();
    }
  });
});

Deno.test("cached dedicated assignment resolution", async (t) => {
  const HOUR = 60 * 60 * 1_000;
  const DEDICATED = "http://veryfront-server-1.owned.svc.cluster.local";
  const running = {
    assignment: "running",
    server: {
      id: "srv-1",
      short_id: "1",
      hostname: "veryfront-server-1.owned.svc.cluster.local",
      status: "running",
    },
  };
  const none = { assignment: "none", server: null };
  const unavailable = { assignment: "unavailable", server: null };

  /** A resolver whose control plane gives `answer()`, on a clock the test moves. */
  function createCached(options: { maxInflight?: number } = {}) {
    const state = { now: 0, calls: 0, answer: (): Response | Promise<Response> => fail() };
    const resolver = new ServerResolver("https://api.example.com", "", "", 30_000, {
      requireAssignment: true,
      cacheAssignments: true,
      now: () => state.now,
      fetchImpl: async () => {
        state.calls++;
        return await state.answer();
      },
      ...options,
    });
    return { state, resolver };
  }
  const fail = (): Response => new Response("down", { status: 500 });
  const refuses = (resolver: ServerResolver, id = "env") =>
    assertRejects(() => resolver.resolve(id), DedicatedServerLookupUnavailable);

  await t.step("needs required assignments", () => {
    for (const cacheAssignments of [true, "yes" as never]) {
      assertThrows(
        () => new ServerResolver("https://api.example.com", "", "", 0, { cacheAssignments }),
        TypeError,
      );
    }
  });

  await t.step("caches running and unassigned answers", async () => {
    for (const [answer, target] of [[running, DEDICATED], [none, null]] as const) {
      const { state, resolver } = createCached();
      try {
        state.answer = () => Response.json(answer);
        assertEquals(await resolver.resolve("env"), target);
        state.now = 29_999;
        assertEquals(await resolver.resolve("env"), target);
        assertEquals(state.calls, 1);
        state.now = 30_000;
        assertEquals(await resolver.resolve("env"), target);
        assertEquals(state.calls, 2);
      } finally {
        resolver.close();
      }
    }
  });

  await t.step("refuses an unavailable server and looks again after a second", async () => {
    const { state, resolver } = createCached();
    try {
      state.answer = () => Response.json(unavailable);
      await refuses(resolver);
      await refuses(resolver);
      assertEquals(state.calls, 1);
      state.now = 1_000;
      state.answer = () => Response.json(running);
      assertEquals(await resolver.resolve("env"), DEDICATED);
    } finally {
      resolver.close();
    }
  });

  await t.step("uses the shared pool until the first server has started", async () => {
    const { state, resolver } = createCached();
    try {
      state.answer = () => Response.json({ assignment: "starting", server: null });
      assertEquals(await resolver.resolve("env"), null);
      assertEquals(await resolver.resolve("env"), null);
      assertEquals(state.calls, 1);
      state.now = 1_000;
      state.answer = () => Response.json(running);
      assertEquals(await resolver.resolve("env"), DEDICATED);
      // A server that has run once is never replaced by the shared pool.
      state.now = 31_000;
      state.answer = () => Response.json(unavailable);
      await refuses(resolver);
    } finally {
      resolver.close();
    }
  });

  await t.step("a failed lookup does not delay the switch to the first server", async () => {
    const { state, resolver } = createCached();
    try {
      state.answer = () => Response.json({ assignment: "starting", server: null });
      assertEquals(await resolver.resolve("env"), null);
      state.now = 1_000;
      state.answer = fail;
      assertEquals(await resolver.resolve("env"), null);
      assertEquals(await resolver.resolve("env"), null);
      assertEquals(state.calls, 2, "a failed lookup is not repeated at once");
      state.now = 2_000;
      state.answer = () => Response.json(running);
      assertEquals(await resolver.resolve("env"), DEDICATED);
    } finally {
      resolver.close();
    }
  });

  await t.step("strict routing refuses while the first server starts", async () => {
    const resolver = new ServerResolver("https://api.example.com", "", "", 0, {
      requireAssignment: true,
      fetchImpl: () => Promise.resolve(Response.json({ assignment: "starting", server: null })),
    });
    try {
      await refuses(resolver);
    } finally {
      resolver.close();
    }
  });

  await t.step("uses the last confirmed answer while lookups fail", async () => {
    for (
      const [answer, target, limit] of [
        [running, DEDICATED, HOUR],
        [none, null, 5 * 60_000],
      ] as const
    ) {
      const { state, resolver } = createCached();
      try {
        state.answer = () => Response.json(answer);
        await resolver.resolve("env");
        state.now = 30_000;
        state.answer = fail;
        assertEquals(await resolver.resolve("env"), target);
        assertEquals(await resolver.resolve("env"), target);
        assertEquals(state.calls, 2, "a failed lookup is not repeated at once");
        state.now = limit - 1;
        assertEquals(await resolver.resolve("env"), target);
        state.now = limit;
        await refuses(resolver);
      } finally {
        resolver.close();
      }
    }
  });

  await t.step("an answer cut off by the connection keeps the last confirmed server", async () => {
    const { state, resolver } = createCached();
    try {
      state.answer = () => Response.json(running);
      await resolver.resolve("env");
      state.now = 30_000;
      state.answer = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
            },
            pull(controller) {
              controller.error(new TypeError("connection closed"));
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      assertEquals(await resolver.resolve("env"), DEDICATED);
      assertEquals(state.calls, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("refuses when lookups fail and nothing was confirmed", async () => {
    const { state, resolver } = createCached();
    try {
      await refuses(resolver);
      await refuses(resolver);
      assertEquals(state.calls, 1, "a failed lookup is not repeated at once");
      state.now = 1_000;
      state.answer = () => Promise.reject(new TypeError("connection refused"));
      await refuses(resolver);
      assertEquals(state.calls, 2);
    } finally {
      resolver.close();
    }
  });

  await t.step("an unavailable or unknown answer replaces the last confirmed one", async () => {
    for (
      const answer of [
        () => new Response("{", { headers: { "content-type": "application/json" } }),
        () => new Response("<html>", { headers: { "content-type": "text/html" } }),
        unavailable,
        { assignment: "starting", server: running.server },
        { server: null },
        { ...running, server: { ...running.server, status: "provisioning" } },
        { ...running, server: { status: "running" } },
        { assignment: "none", server: running.server },
      ]
    ) {
      const { state, resolver } = createCached();
      try {
        state.answer = () => Response.json(none);
        assertEquals(await resolver.resolve("env"), null);
        state.now = 30_000;
        state.answer = typeof answer === "function" ? answer : () => Response.json(answer);
        await refuses(resolver);
        state.now = 40_000;
        state.answer = fail;
        await refuses(resolver);
      } finally {
        resolver.close();
      }
    }
  });

  await t.step("after an invalidation a failed lookup reuses only a server", async () => {
    for (const [answer, target] of [[running, DEDICATED], [none, null]] as const) {
      const { state, resolver } = createCached();
      try {
        state.answer = () => Response.json(answer);
        assertEquals(await resolver.resolve("env"), target);
        resolver.invalidate("env");
        state.answer = fail;
        if (target) assertEquals(await resolver.resolve("env"), target);
        else await refuses(resolver);
        assertEquals(state.calls, 2);
        resolver.invalidate("env");
        state.answer = () => Response.json(running);
        assertEquals(await resolver.resolve("env"), DEDICATED);
        assertEquals(state.calls, 3);
      } finally {
        resolver.close();
      }
    }
  });

  await t.step("invalidation fences the answer of a lookup in flight", async () => {
    const { state, resolver } = createCached();
    const gate = Promise.withResolvers<Response>();
    try {
      state.answer = () => gate.promise;
      const early = resolver.resolve("env");
      await Promise.resolve();
      resolver.invalidate("env");
      state.answer = () => Response.json(running);
      assertEquals(await resolver.resolve("env"), DEDICATED);
      gate.resolve(Response.json(none));
      assertEquals(await early, DEDICATED, "the old answer is not served");
      assertEquals(await resolver.resolve("env"), DEDICATED);
      assertEquals(state.calls, 2);
    } finally {
      gate.resolve(Response.json(none));
      resolver.close();
    }
  });

  await t.step("looking again after an invalidation does not take a second slot", async () => {
    const { state, resolver } = createCached({ maxInflight: 1 });
    const gate = Promise.withResolvers<Response>();
    try {
      state.answer = () => gate.promise;
      const early = resolver.resolve("env");
      await Promise.resolve();
      resolver.invalidate("env");
      state.answer = () => Response.json(running);
      gate.resolve(Response.json(none));
      assertEquals(await early, DEDICATED);
      assertEquals(state.calls, 2);
    } finally {
      gate.resolve(Response.json(none));
      resolver.close();
    }
  });

  await t.step("lookup capacity uses the last confirmed answer or refuses", async () => {
    const { state, resolver } = createCached({ maxInflight: 1 });
    const gate = Promise.withResolvers<Response>();
    try {
      state.answer = () => Response.json(running);
      await resolver.resolve("env");
      state.now = 30_000;
      state.answer = () => gate.promise;
      const busy = resolver.resolve("env-busy");
      await Promise.resolve();
      assertEquals(await resolver.resolve("env"), DEDICATED);
      await refuses(resolver, "env-unknown");
      gate.resolve(Response.json(none));
      assertEquals(await busy, null);
    } finally {
      gate.resolve(Response.json(none));
      resolver.close();
    }
  });
});
