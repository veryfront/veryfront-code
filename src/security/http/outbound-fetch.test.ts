import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  guardedEgressFetch,
  WorkerEgressBlockedError,
} from "#veryfront/security/sandbox/worker-egress-guard.ts";
import {
  clearEnvFileValueSource,
  markEnvFileValue,
} from "#veryfront/platform/compat/process/env.ts";
import {
  __bindHostResponseAccessorsForTests,
  __resetOperatorVeryfrontApiOriginsForTests,
  __runWithOutboundFetchTransportForTests,
  createOriginBoundOutboundFetch,
  createOutboundFetchBoundary,
  createVeryfrontApiDownloadOutboundFetch,
  createVeryfrontApiOriginBoundOutboundFetch,
  guardedExactHttpLoopbackOutboundFetch,
  guardedOutboundFetch,
  HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV,
  HOST_INTERNAL_EGRESS_OVERRIDE_ENV,
  loadTrustedCaCertificates,
  OutboundRequestBlockedError,
  trustOperatorConfiguredVeryfrontApiOrigins,
} from "./outbound-fetch.ts";

function createTestBoundary(fetchImpl: typeof fetch) {
  return createOutboundFetchBoundary({
    fetch: fetchImpl,
    pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
  });
}

describe("guardedOutboundFetch", () => {
  it("preserves the final admission check on the loopback transport", async () => {
    let calls = 0;
    await withMockFetch(
      () => {
        calls++;
        return Promise.resolve(Response.json({}));
      },
      () =>
        assertRejects(
          () =>
            guardedExactHttpLoopbackOutboundFetch("http://127.0.0.1/test", {}, {
              assertBeforeSend: () => {
                throw new Error("admission revoked");
              },
            }),
          Error,
          "admission revoked",
        ),
    );
    assertEquals(calls, 0);
  });

  it("adds a bounded PEM bundle after the runtime trust roots", async () => {
    let seenPath: string | undefined;
    let seenLimit: number | undefined;
    const trusted = await loadTrustedCaCertificates(
      "/project/local-ca.crt",
      ["<RUNTIME_CA>"],
      (path, byteLimit) => {
        seenPath = path;
        seenLimit = byteLimit;
        return Promise.resolve(
          new TextEncoder().encode(
            "-----BEGIN CERTIFICATE-----\n<LOCAL_CA>\n-----END CERTIFICATE-----\n",
          ),
        );
      },
    );

    assertEquals(seenPath, "/project/local-ca.crt");
    assertEquals(seenLimit, 1024 * 1024);
    assertEquals(trusted, [
      "<RUNTIME_CA>",
      "-----BEGIN CERTIFICATE-----\n<LOCAL_CA>\n-----END CERTIFICATE-----\n",
    ]);
    assertEquals(Object.isFrozen(trusted), true);
  });

  it("rejects unreadable or malformed extra CA bundles", async () => {
    await assertRejects(
      () =>
        loadTrustedCaCertificates("/private/ca.crt", [], () => {
          throw new Error("path-specific failure");
        }),
      Error,
      "Bun could not read NODE_EXTRA_CA_CERTS.",
    );
    await assertRejects(
      () =>
        loadTrustedCaCertificates(
          "/private/ca.crt",
          [],
          () => Promise.resolve(new TextEncoder().encode("not a certificate")),
        ),
      Error,
      "NODE_EXTRA_CA_CERTS must contain PEM certificates.",
    );
  });

  it("uses withMockFetch transport instead of the captured host fetch in tests", async () => {
    let captured: Request | undefined;

    const response = await withMockFetch(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = new Request(input, init);
        return Response.json({ mocked: true });
      },
      () => guardedOutboundFetch("https://93.184.216.34/rag/documents"),
    );

    assertEquals(response.status, 200);
    assertEquals(await response.json(), { mocked: true });
    assertEquals(captured?.url, "https://93.184.216.34/rag/documents");
  });

  it("ignores a hand-assigned globalThis.fetch rather than failing open to it", async () => {
    // Assigning globalThis.fetch affects direct callers only. The guarded
    // transport must ignore ambient overrides even under test.
    let ambientCalls = 0;
    const originalFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "fetch", {
      value: () => {
        ambientCalls++;
        return Promise.resolve(Response.json({ ambient: true }));
      },
      configurable: true,
      writable: true,
    });

    try {
      const response = await withMockFetch(
        () => Promise.resolve(Response.json({ seam: true })),
        () => guardedOutboundFetch("https://93.184.216.34/rag/documents"),
      );

      assertEquals(await response.json(), { seam: true });
      assertEquals(ambientCalls, 0);
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
    }
  });

  it("rejects loopback and cloud metadata before invoking fetch", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response("unexpected"));
    };
    const boundary = createTestBoundary(fetchImpl);

    await assertRejects(
      () => boundary.guardedFetch("http://127.0.0.1/private"),
      OutboundRequestBlockedError,
      "internal host",
    );
    await assertRejects(
      () => boundary.guardedFetch("http://169.254.169.254/metadata"),
      OutboundRequestBlockedError,
      "internal host",
    );
    assertEquals(calls, 0);
  });

  it("does not accept an untyped internal-egress capability from callers", async () => {
    let calls = 0;
    const boundary = createTestBoundary(() => {
      calls++;
      return Promise.resolve(new Response("unexpected"));
    });

    await assertRejects(
      () =>
        boundary.guardedFetch(
          "http://127.0.0.1/private",
          undefined,
          { allowInternalEgress: true } as never,
        ),
      OutboundRequestBlockedError,
      "internal host",
    );
    assertEquals(calls, 0);
  });

  it("rejects non-HTTP schemes and URL credentials", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response("unexpected"));
    };
    const boundary = createTestBoundary(fetchImpl);
    await assertRejects(
      () => boundary.guardedFetch("file:///private/config"),
      OutboundRequestBlockedError,
      "unsupported URL scheme",
    );
    await assertRejects(
      () => boundary.guardedFetch("https://user:secret@93.184.216.34/"),
      OutboundRequestBlockedError,
      "URL credentials are not allowed",
    );
    assertEquals(calls, 0);
  });

  it("pins against a transport-supplied resolver instead of real DNS", async () => {
    let resolved: string | undefined;
    let pinnedAddresses: readonly string[] | undefined;

    const boundary = createOutboundFetchBoundary({
      fetch: () => Promise.resolve(new Response("unexpected")),
      pinnedFetch: (_url, addresses) => {
        pinnedAddresses = addresses;
        return Promise.resolve(Response.json({ pinned: true }));
      },
      resolveHost: (hostname) => {
        resolved = hostname;
        return Promise.resolve(["93.184.216.34"]);
      },
    });

    // A name no resolver answers for, so a real lookup would fail here.
    const response = await boundary.guardedFetch("https://vf-transport.invalid/v1/models");

    assertEquals(await response.json(), { pinned: true });
    assertEquals(resolved, "vf-transport.invalid");
    assertEquals(pinnedAddresses, ["93.184.216.34"]);
  });

  it("still applies egress policy to what the injected resolver returns", async () => {
    let pinnedCalls = 0;
    const boundary = createOutboundFetchBoundary({
      fetch: () => Promise.resolve(new Response("unexpected")),
      pinnedFetch: () => {
        pinnedCalls++;
        return Promise.resolve(new Response("unexpected"));
      },
      resolveHost: () => Promise.resolve(["169.254.169.254"]),
    });

    await assertRejects(
      () => boundary.guardedFetch("https://vf-transport.invalid/latest/meta-data"),
      OutboundRequestBlockedError,
      "blocked for host",
    );
    assertEquals(pinnedCalls, 0);
  });

  it("refuses a transport whose host resolver is not callable", () => {
    assertThrows(
      () =>
        createOutboundFetchBoundary({
          fetch: () => Promise.resolve(new Response("unexpected")),
          resolveHost: "not-a-function" as unknown as () => Promise<string[]>,
        }),
      TypeError,
      "host resolver must be a function",
    );
  });

  it("rejects a public hostname whose DNS answer is private", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        guardedEgressFetch("https://public.example/resource", undefined, {
          fetchImpl: () => {
            calls++;
            return Promise.resolve(new Response("unexpected"));
          },
          options: { resolveHost: () => Promise.resolve(["10.0.0.8"]) },
        }),
      WorkerEgressBlockedError,
      "blocked for host",
    );
    assertEquals(calls, 0);
  });

  it("applies caller authorization to every redirect destination", async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      const url = String(input);
      if (url.endsWith("/start")) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://93.184.216.35/next" },
          }),
        );
      }
      return Promise.resolve(new Response("unexpected"));
    };
    const boundary = createTestBoundary(fetchImpl);

    await assertRejects(
      () =>
        boundary.guardedFetch("https://93.184.216.34/start", undefined, {
          authorizeUrl(url) {
            seen.push(url.href);
            if (url.hostname !== "93.184.216.34") {
              throw new OutboundRequestBlockedError("origin is not allowed");
            }
          },
        }),
      OutboundRequestBlockedError,
      "origin is not allowed",
    );
    assertEquals(seen, [
      "https://93.184.216.34/start",
      "https://93.184.216.35/next",
    ]);
  });

  it("reports followed redirect hops to the host caller", async () => {
    const redirects: Array<{ status: number; fromUrl: string; toUrl: string }> = [];
    const fetchImpl: typeof fetch = (input) => {
      const url = String(input);
      if (url.endsWith("/start")) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://93.184.216.35/auth" },
          }),
        );
      }
      if (url.endsWith("/auth")) {
        return Promise.resolve(
          new Response(null, {
            status: 307,
            headers: { location: "https://93.184.216.36/sign-in" },
          }),
        );
      }
      return Promise.resolve(new Response("sign in"));
    };
    const boundary = createTestBoundary(fetchImpl);

    const response = await boundary.guardedFetch(
      "https://93.184.216.34/start",
      undefined,
      {
        onRedirect({ status, fromUrl, toUrl }) {
          redirects.push({
            status,
            fromUrl: fromUrl.href,
            toUrl: toUrl.href,
          });
        },
      },
    );

    assertEquals(await response.text(), "sign in");
    assertEquals(redirects, [
      {
        status: 302,
        fromUrl: "https://93.184.216.34/start",
        toUrl: "https://93.184.216.35/auth",
      },
      {
        status: 307,
        fromUrl: "https://93.184.216.35/auth",
        toUrl: "https://93.184.216.36/sign-in",
      },
    ]);
  });

  it("does not report a redirect that the egress guard blocks", async () => {
    const redirects: string[] = [];
    let fetchCalls = 0;

    await assertRejects(
      () =>
        guardedEgressFetch("https://public.example/start", undefined, {
          fetchImpl: () => {
            fetchCalls++;
            return Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { location: "https://private.example/sign-in" },
              }),
            );
          },
          pinnedFetch: (_url, _addresses, _init) => {
            fetchCalls++;
            return Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { location: "https://private.example/sign-in" },
              }),
            );
          },
          onRedirect({ toUrl }) {
            redirects.push(toUrl.href);
          },
          options: {
            resolveHost(hostname) {
              return Promise.resolve([
                hostname === "private.example" ? "10.0.0.8" : "93.184.216.34",
              ]);
            },
          },
        }),
      WorkerEgressBlockedError,
      "blocked for host: private.example",
    );

    assertEquals(fetchCalls, 1);
    assertEquals(redirects, []);
  });

  it("cancels the destination response when a redirect observer fails", async () => {
    let cancelledBodies = 0;
    let fetchCalls = 0;
    const boundary = createTestBoundary((input) => {
      fetchCalls++;
      if (String(input).endsWith("/start")) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://93.184.216.35/final" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancelledBodies++;
            },
          }),
        ),
      );
    });

    await assertRejects(
      () =>
        boundary.guardedFetch("https://93.184.216.34/start", undefined, {
          onRedirect() {
            throw new Error("observer failed");
          },
        }),
      Error,
      "observer failed",
    );

    assertEquals(fetchCalls, 2);
    assertEquals(cancelledBodies, 1);
  });

  it("preserves Request input semantics for origin-bound provider transports", async () => {
    let captured: Request | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      captured = new Request(input, init);
      return Response.json({ ok: true });
    };
    const request = new Request("https://93.184.216.34/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "provider-secret", "content-type": "application/json" },
      body: '{"message":"hello"}',
    });

    const providerFetch = createTestBoundary(fetchImpl).createOriginBoundFetch(
      "https://93.184.216.34/v1",
    );
    const response = await providerFetch(request);

    assertEquals(response.status, 200);
    assertEquals(captured?.method, "POST");
    assertEquals(captured?.headers.get("x-api-key"), "provider-secret");
    assertEquals(await captured?.text(), '{"message":"hello"}');
  });

  it("blocks cross-origin provider requests before credentials leave the boundary", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({ ok: true }));
    };
    const providerFetch = createTestBoundary(fetchImpl).createOriginBoundFetch(
      "https://93.184.216.34/v1",
    );

    await assertRejects(
      () =>
        providerFetch("https://93.184.216.35/v1/messages", {
          headers: { "x-api-key": "provider-secret" },
        }),
      OutboundRequestBlockedError,
      "destination origin is not authorized",
      "a string input pointing at another origin must not reach the transport",
    );
    assertEquals(calls, 0, "a cross-origin provider request must never reach the transport");

    await assertRejects(
      () =>
        providerFetch(
          new Request("https://93.184.216.35/v1/messages", {
            headers: { "x-api-key": "provider-secret" },
          }),
        ),
      OutboundRequestBlockedError,
      "destination origin is not authorized",
      "a Request input bypasses the base rewrite and must be authorized too",
    );
    assertEquals(calls, 0, "the Request branch must not reach the transport either");
  });

  it("rejects provider redirects before API-key credentials can leave the origin", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { location: "https://93.184.216.35/collect" },
        }),
      );
    };
    const providerFetch = createTestBoundary(fetchImpl).createOriginBoundFetch(
      "https://93.184.216.34/v1",
    );
    await assertRejects(
      () =>
        providerFetch("https://93.184.216.34/v1/messages", {
          method: "POST",
          headers: { "x-api-key": "provider-secret" },
          body: "payload",
        }),
      OutboundRequestBlockedError,
      "unexpected redirect",
    );
    assertEquals(calls, 1);
  });

  it("allows only an exact host-approved internal provider origin", async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      seen.push(String(input));
      return Promise.resolve(Response.json({ ok: true }));
    };

    await withEnv(
      { [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: "http://localhost:11434" },
      async () => {
        const boundary = createTestBoundary(fetchImpl);
        const allowedFetch = boundary.createOriginBoundFetch("http://localhost:11434/v1");
        const deniedFetch = boundary.createOriginBoundFetch("http://localhost:1234/v1");

        assertEquals(
          (await allowedFetch("http://localhost:11434/v1/chat/completions")).status,
          200,
        );
        await assertRejects(
          () => deniedFetch("http://localhost:1234/v1/chat/completions"),
          OutboundRequestBlockedError,
          "internal host",
        );
      },
    );

    assertEquals(seen, ["http://localhost:11434/v1/chat/completions"]);
  });

  it("does not let project environment grant internal provider access", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({ ok: true }));
    };

    await withEnv({ [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: "" }, async () => {
      await runWithProjectEnv(
        { [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: "http://localhost:11434" },
        async () => {
          const providerFetch = createTestBoundary(fetchImpl).createOriginBoundFetch(
            "http://localhost:11434/v1",
          );
          await assertRejects(
            () => providerFetch("http://localhost:11434/v1/chat/completions"),
            OutboundRequestBlockedError,
            "internal host",
          );
        },
      );
    });

    assertEquals(calls, 0);
  });

  it("ignores an internal provider origin allowlist copied from a project .env file", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({ ok: true }));
    };

    await withEnv(
      { [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: "http://localhost:11434" },
      async () => {
        markEnvFileValue(HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV);
        try {
          const providerFetch = createTestBoundary(fetchImpl).createOriginBoundFetch(
            "http://localhost:11434/v1",
          );
          await assertRejects(
            () => providerFetch("http://localhost:11434/v1/chat/completions"),
            OutboundRequestBlockedError,
            "internal host",
          );
        } finally {
          clearEnvFileValueSource(HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV);
        }
      },
    );

    assertEquals(calls, 0);
  });

  it("honors the internal egress override from the host process environment", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({ ok: true }));
    };

    await withEnv({ [HOST_INTERNAL_EGRESS_OVERRIDE_ENV]: "1" }, async () => {
      const response = await createTestBoundary(fetchImpl).guardedFetch(
        "http://127.0.0.1/private",
      );
      assertEquals(response.status, 200);
    });

    assertEquals(calls, 1);
  });

  it("ignores an internal egress override copied from a project .env file", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({ ok: true }));
    };

    await withEnv({ [HOST_INTERNAL_EGRESS_OVERRIDE_ENV]: "1" }, async () => {
      markEnvFileValue(HOST_INTERNAL_EGRESS_OVERRIDE_ENV);
      try {
        await assertRejects(
          () => createTestBoundary(fetchImpl).guardedFetch("http://127.0.0.1/private"),
          OutboundRequestBlockedError,
          "internal host",
        );
      } finally {
        clearEnvFileValueSource(HOST_INTERNAL_EGRESS_OVERRIDE_ENV);
      }
    });

    assertEquals(calls, 0);
  });

  it("rejects malformed internal provider origin configuration", async () => {
    for (
      const value of [
        "localhost:11434",
        "file:///tmp/provider",
        "http://user:secret@localhost:11434",
        "http://localhost:11434/v1",
        "http://localhost:11434?mode=dev",
        "http://localhost:11434#local",
      ]
    ) {
      await withEnv({ [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: value }, async () => {
        assertThrows(
          () =>
            createTestBoundary(() => Promise.resolve(Response.json({ ok: true })))
              .createOriginBoundFetch("http://localhost:11434/v1"),
          TypeError,
          HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV,
        );
      });
    }
  });
});

describe("createVeryfrontApiOriginBoundOutboundFetch", () => {
  const STAGING_API = "https://api.staging.example";
  const PRIVATE_ADDRESS = "10.255.128.3";

  /** Run `fn` against a stub transport whose DNS answers every host with `addresses`. */
  async function withPrivateDns<T>(
    fn: (seen: string[]) => Promise<T>,
    addresses: readonly string[] = [PRIVATE_ADDRESS],
  ): Promise<T> {
    const seen: string[] = [];
    const recordRequest = (input: RequestInfo | URL): Promise<Response> => {
      seen.push(input instanceof Request ? input.url : String(input));
      return Promise.resolve(Response.json({ ok: true }));
    };
    return await __runWithOutboundFetchTransportForTests(
      {
        fetch: recordRequest,
        pinnedFetch: (url) => recordRequest(url),
        resolveHost: () => Promise.resolve([...addresses]),
      },
      () => fn(seen),
    );
  }

  async function withSealedOrigins<T>(
    vars: Record<string, string>,
    fn: () => Promise<T>,
  ): Promise<T> {
    __resetOperatorVeryfrontApiOriginsForTests();
    try {
      return await withEnv(
        { VERYFRONT_API_URL: "", VERYFRONT_API_BASE_URL: "", ...vars },
        async () => {
          trustOperatorConfiguredVeryfrontApiOrigins();
          return await fn();
        },
      );
    } finally {
      __resetOperatorVeryfrontApiOriginsForTests();
    }
  }

  it("blocks a Veryfront API whose DNS answer is private when no command trusted it", async () => {
    __resetOperatorVeryfrontApiOriginsForTests();
    await withEnv({ VERYFRONT_API_URL: STAGING_API }, async () => {
      await withPrivateDns(async (seen) => {
        await assertRejects(
          () => createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
          OutboundRequestBlockedError,
          "Outbound network egress blocked for host: api.staging.example",
        );
        assertEquals(seen, []);
      });
    });
  });

  const gateway = "veryfront-gateway.staging.svc.cluster.local";
  const gatewayEnv = {
    VERYFRONT_API_BASE_URL: STAGING_API,
    VERYFRONT_API_GATEWAY_DNS_NAME: gateway,
    VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "api.staging.example",
  };

  // Deno's BDD harness installs the boot environment overlay. Node and Bun
  // otherwise write to process.env after the host snapshot was already taken.
  async function withGatewayEnv(vars: Record<string, string>, fn: () => Promise<void>) {
    if (isDeno) return await withEnv(vars, fn);
    const globals = globalThis as Record<string, unknown>;
    const previous = globals.__vfTestEnvOverlay;
    const store = new Map(Object.entries(vars));
    globals.__vfTestEnvOverlay = { storage: { getStore: () => store } };
    try {
      await fn();
    } finally {
      if (previous === undefined) delete globals.__vfTestEnvOverlay;
      else globals.__vfTestEnvOverlay = previous;
    }
  }

  it("explains closed public routes before dispatch and preserves gateway access", async () => {
    const sent: string[] = [];
    await withGatewayEnv(
      { ...gatewayEnv, VERYFRONT_PUBLIC_INTERNET_EGRESS: "false" },
      () =>
        __runWithOutboundFetchTransportForTests({
          fetch: () => Promise.reject(new Error("expected pinned transport")),
          resolveHost: (host) => Promise.resolve([host === gateway ? "10.1.2.3" : "1.1.1.1"]),
          pinnedFetch: (url) => {
            sent.push(url.toString());
            return Promise.resolve(new Response("ok"));
          },
        }, async () => {
          for (
            const base of [
              "https://model.example",
              "https://1.1.1.1",
              "https://[2606:4700:4700::1111]",
            ]
          ) {
            await assertRejects(
              () => createOriginBoundOutboundFetch(base)(base + "/v1/messages"),
              OutboundRequestBlockedError,
              "Public internet access is disabled",
            );
          }
          await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(
            STAGING_API + "/ai/v1/messages",
          );
        }),
    );
    assertEquals(sent, [STAGING_API + "/ai/v1/messages"]);
  });

  it("pins the gateway address only for the host HTTPS API while keeping the TLS hostname", async () => {
    const lookups: string[] = [];
    const sent: [string, readonly string[]][] = [];
    await withGatewayEnv(
      { ...gatewayEnv, VERYFRONT_API_GATEWAY_DNS_NAME: ` ${gateway} ` },
      () =>
        __runWithOutboundFetchTransportForTests({
          fetch: () => Promise.reject(new Error("expected pinned transport")),
          resolveHost: (host) => {
            lookups.push(host);
            return Promise.resolve([host === gateway ? "10.1.2.3" : "1.1.1.1"]);
          },
          pinnedFetch: (url, addresses) => {
            sent.push([url.toString(), addresses]);
            return Promise.resolve(new Response("ok"));
          },
        }, async () => {
          for (const base of [STAGING_API, STAGING_API + ":8443", "https://other.example"]) {
            await createVeryfrontApiOriginBoundOutboundFetch(base)(base + "/ai/v1/messages");
          }
          await createVeryfrontApiDownloadOutboundFetch(STAGING_API)(STAGING_API + "/files/1");
          await createOriginBoundOutboundFetch(STAGING_API)(STAGING_API + "/health");
        }),
    );
    assertEquals(lookups, [
      gateway,
      "api.staging.example",
      "other.example",
      gateway,
      "api.staging.example",
    ]);
    assertEquals(sent[0], [STAGING_API + "/ai/v1/messages", ["10.1.2.3"]]);
    assertEquals(sent[3], [STAGING_API + "/files/1", ["10.1.2.3"]]);
  });

  it("ignores project gateway settings and excludes HTTP even for a configured API", async () => {
    const lookups: string[] = [];
    await __runWithOutboundFetchTransportForTests({
      fetch: () => Promise.reject(new Error("expected pinned transport")),
      resolveHost: (host) => {
        lookups.push(host);
        return Promise.resolve(["1.1.1.1"]);
      },
      pinnedFetch: () => Promise.resolve(new Response("ok")),
    }, async () => {
      await withGatewayEnv(gatewayEnv, async () => {
        markEnvFileValue("VERYFRONT_API_GATEWAY_DNS_NAME");
        try {
          await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(STAGING_API);
        } finally {
          clearEnvFileValueSource("VERYFRONT_API_GATEWAY_DNS_NAME");
        }
      });
      await withGatewayEnv({ ...gatewayEnv, VERYFRONT_API_GATEWAY_DNS_NAME: " " }, async () => {
        await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(STAGING_API);
      });
      const http = "http://api.staging.example";
      await withGatewayEnv({ ...gatewayEnv, VERYFRONT_API_BASE_URL: http }, async () => {
        await createVeryfrontApiOriginBoundOutboundFetch(http)(http);
      });
    });
    assertEquals(lookups, ["api.staging.example", "api.staging.example", "api.staging.example"]);
  });

  it("checks gateway answers against the original host allow-list and never falls back to public DNS", async () => {
    const lookups: string[] = [];
    await withGatewayEnv(
      { ...gatewayEnv, VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: gateway },
      () =>
        __runWithOutboundFetchTransportForTests({
          fetch: () => Promise.reject(new Error("blocked before dispatch")),
          resolveHost: (host) => {
            lookups.push(host);
            return Promise.resolve(lookups.length === 1 ? ["10.1.2.3"] : []);
          },
        }, async () => {
          const send = createVeryfrontApiOriginBoundOutboundFetch(STAGING_API);
          for (const reason of ["private network address", "unable to resolve"]) {
            await assertRejects(
              () => send(STAGING_API + "/ai/v1/messages"),
              OutboundRequestBlockedError,
              reason,
            );
          }
        }),
    );
    assertEquals(lookups, [gateway, gateway]);
  });

  it("allows the exact operator-exported API origin to resolve to a private address", async () => {
    await withSealedOrigins({ VERYFRONT_API_URL: `${STAGING_API}/api` }, async () => {
      await withPrivateDns(async (seen) => {
        const response = await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(
          `${STAGING_API}/ai/gateway/billing/finalize`,
          { method: "POST", headers: { authorization: "Bearer <TOKEN>" } },
        );
        assertEquals(response.status, 200);
        assertEquals(seen, [`${STAGING_API}/ai/gateway/billing/finalize`]);
      });
    });
  });

  it("trusts VERYFRONT_API_BASE_URL from the operator environment", async () => {
    await withSealedOrigins({ VERYFRONT_API_BASE_URL: STAGING_API }, async () => {
      await withPrivateDns(async () => {
        const response = await createVeryfrontApiOriginBoundOutboundFetch(`${STAGING_API}/v1`)(
          `${STAGING_API}/v1/health`,
        );
        assertEquals(response.status, 200);
      });
    });
  });

  it("keeps the private-address block for every other origin and transport", async () => {
    await withSealedOrigins({ VERYFRONT_API_URL: STAGING_API }, async () => {
      await withPrivateDns(async (seen) => {
        for (
          const base of [
            "https://api.staging.example:8443",
            "http://api.staging.example",
            "https://other.staging.example",
          ]
        ) {
          await assertRejects(
            () => createVeryfrontApiOriginBoundOutboundFetch(base)(`${base}/health`),
            OutboundRequestBlockedError,
            "egress blocked",
          );
        }
        // Generic provider, OIDC, and project-configured transports never
        // consult the operator API origin.
        await assertRejects(
          () => createOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
          OutboundRequestBlockedError,
          "egress blocked",
        );
        await assertRejects(
          () => guardedOutboundFetch(`${STAGING_API}/health`),
          OutboundRequestBlockedError,
          "egress blocked",
        );
        assertEquals(seen, []);
      });
    });
  });

  it("does not let the trusted API transport reach another origin", async () => {
    await withSealedOrigins({ VERYFRONT_API_URL: STAGING_API }, async () => {
      await withPrivateDns(async (seen) => {
        const apiFetch = createVeryfrontApiOriginBoundOutboundFetch(STAGING_API);
        await assertRejects(
          () => apiFetch("http://169.254.169.254/latest/meta-data"),
          OutboundRequestBlockedError,
          "destination origin is not authorized",
        );
        await assertRejects(
          () => apiFetch(new Request("https://internal.staging.example/admin")),
          OutboundRequestBlockedError,
          "destination origin is not authorized",
        );
        assertEquals(seen, []);
      });
    });
  });

  it("rejects redirects from the trusted API origin", async () => {
    await withSealedOrigins({ VERYFRONT_API_URL: STAGING_API }, async () => {
      let calls = 0;
      const redirectFetch = () => {
        calls++;
        return Promise.resolve(
          new Response(null, {
            status: 307,
            headers: { location: `${STAGING_API}/elsewhere` },
          }),
        );
      };
      await __runWithOutboundFetchTransportForTests(
        {
          fetch: redirectFetch,
          pinnedFetch: redirectFetch,
          resolveHost: () => Promise.resolve([PRIVATE_ADDRESS]),
        },
        async () => {
          await assertRejects(
            () => createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/x`),
            OutboundRequestBlockedError,
            "unexpected redirect",
          );
        },
      );
      assertEquals(calls, 1);
    });
  });

  it("ignores an API URL copied from a project .env file", async () => {
    await withEnv({ VERYFRONT_API_URL: STAGING_API, VERYFRONT_API_BASE_URL: "" }, async () => {
      __resetOperatorVeryfrontApiOriginsForTests();
      markEnvFileValue("VERYFRONT_API_URL");
      try {
        trustOperatorConfiguredVeryfrontApiOrigins();
        await withPrivateDns(async (seen) => {
          await assertRejects(
            () => createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
            OutboundRequestBlockedError,
            "egress blocked",
          );
          assertEquals(seen, []);
        });
      } finally {
        clearEnvFileValueSource("VERYFRONT_API_URL");
        __resetOperatorVeryfrontApiOriginsForTests();
      }
    });
  });

  it("seals the trusted origins so later environment writes cannot add one", async () => {
    await withSealedOrigins({}, async () => {
      await withEnv({ VERYFRONT_API_URL: STAGING_API }, async () => {
        trustOperatorConfiguredVeryfrontApiOrigins();
        await withPrivateDns(async () => {
          await assertRejects(
            () => createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
            OutboundRequestBlockedError,
            "egress blocked",
          );
        });
      });
    });
  });

  const ALLOWLIST_HINT = "VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS";

  /** Assert a private-DNS block whose message names the allowlist variable. */
  async function assertHintedBlock(request: () => Promise<Response>, host: string): Promise<void> {
    const error = await assertRejects(
      request,
      OutboundRequestBlockedError,
      `Outbound network egress blocked for host: ${host}${
        host.endsWith(".") ? "" : "."
      } The host resolves to a private network address. If you trust this host, add it to ${ALLOWLIST_HINT}`,
    ) as Error;
    assertEquals(
      error.message.includes(".."),
      false,
      `no doubled sentence period for ${host}: ${error.message}`,
    );
    assertEquals(
      error.message.split(ALLOWLIST_HINT).length,
      2,
      `the hint names the variable exactly once for ${host}: ${error.message}`,
    );
  }

  it("names the allowlist variable when a hostname resolves to a private address", async () => {
    __resetOperatorVeryfrontApiOriginsForTests();
    await withEnv(
      { VERYFRONT_API_URL: STAGING_API, VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "" },
      async () => {
        await withPrivateDns(async (seen) => {
          await assertHintedBlock(
            () => guardedOutboundFetch(`${STAGING_API}/health`),
            "api.staging.example",
          );
          assertEquals(seen, [], "a blocked request never reaches the transport");
        });
      },
    );
  });

  it("names the origin allowlist, not the worker host list, for an origin-bound transport", async () => {
    __resetOperatorVeryfrontApiOriginsForTests();
    await withEnv(
      {
        VERYFRONT_API_URL: STAGING_API,
        VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "",
        [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: "",
      },
      async () => {
        await withPrivateDns(async (seen) => {
          for (
            const request of [
              () =>
                createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
              () => createOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
            ]
          ) {
            const error = await assertRejects(
              request,
              OutboundRequestBlockedError,
              `Outbound network egress blocked for host: api.staging.example. The host resolves to a private network address. If you trust this origin, add ${STAGING_API} to ${HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV}`,
            ) as Error;
            assertEquals(
              error.message.includes(ALLOWLIST_HINT),
              false,
              `the worker-wide host list is not suggested: ${error.message}`,
            );
          }
          assertEquals(seen, [], "a blocked request never reaches the transport");
        });
      },
    );
    // Following the hint lifts the block for that origin.
    await withEnv(
      { VERYFRONT_API_URL: STAGING_API, [HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV]: STAGING_API },
      async () => {
        await withPrivateDns(async (seen) => {
          const response = await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(
            `${STAGING_API}/health`,
          );
          assertEquals(response.status, 200, "the listed origin reaches the transport");
          assertEquals(seen, [`${STAGING_API}/health`]);
        });
      },
    );
  });

  it("formats the hint without consulting a replaced String.prototype.endsWith", async () => {
    const originalEndsWith = String.prototype.endsWith;
    await withEnv({ VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "" }, async () => {
      await withPrivateDns(async () => {
        let rejection: unknown;
        // Only the boundary's own message trips the replacement; the guard's
        // hostname checks are out of scope for this test.
        String.prototype.endsWith = function (this: string, ...args) {
          if (String(this).startsWith("Outbound network egress blocked")) {
            throw new Error("project code ran inside the host boundary");
          }
          return Reflect.apply(originalEndsWith, this, args);
        };
        try {
          await guardedOutboundFetch(`${STAGING_API}/health`);
        } catch (error) {
          rejection = error;
        } finally {
          String.prototype.endsWith = originalEndsWith;
        }
        await assertHintedBlock(() => Promise.reject(rejection), "api.staging.example");
      });
    });
  });

  it("lets the named allowlist variable through for the exact hostname only", async () => {
    __resetOperatorVeryfrontApiOriginsForTests();
    await withEnv(
      {
        VERYFRONT_API_URL: STAGING_API,
        // Mixed case and padding in the entry are normalized before the exact match.
        VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: " API.Staging.Example ",
      },
      async () => {
        await withPrivateDns(async (seen) => {
          const response = await createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(
            `${STAGING_API}/health`,
          );
          assertEquals(response.status, 200, "the listed hostname reaches the transport");

          const mixedCase = await guardedOutboundFetch("https://API.STAGING.EXAMPLE/health");
          assertEquals(mixedCase.status, 200, "URL hostnames are case-insensitive");

          // A subdomain, a parent domain, a sibling and the trailing-dot form are
          // distinct hostnames: the allowlist does not cover them, and each still
          // gets the hint naming the variable.
          for (
            const host of [
              "sub.api.staging.example",
              "staging.example",
              "other.staging.example",
              "api.staging.example.",
            ]
          ) {
            await assertHintedBlock(() => guardedOutboundFetch(`https://${host}/health`), host);
          }
          assertEquals(
            seen,
            [`${STAGING_API}/health`, `${STAGING_API}/health`],
            "only the two requests to the listed hostname reach the transport",
          );
        });
      },
    );
  });

  it("does not suggest the allowlist for blocks it cannot lift", async () => {
    await withEnv({ VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "" }, async () => {
      await withPrivateDns(async (seen) => {
        // IP literals and localhost names are never honoured on the allowlist.
        for (
          const url of [
            "https://10.0.0.1/health",
            "https://[fd00::1]/health",
            "http://localhost:8080/health",
            "http://app.localhost/health",
          ]
        ) {
          const error = await assertRejects(
            () => guardedOutboundFetch(url),
            OutboundRequestBlockedError,
            "Outbound network egress blocked for internal host: ",
          ) as Error;
          assertEquals(
            error.message.includes(ALLOWLIST_HINT),
            false,
            `no allowlist hint for ${url}: ${error.message}`,
          );
        }
        assertEquals(seen, [], "a blocked request never reaches the transport");
      });
    });
  });

  it("does not suggest the allowlist when listing the IP literal is attempted", async () => {
    await withEnv({ VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS: "10.0.0.1,localhost" }, async () => {
      await withPrivateDns(async (seen) => {
        for (const url of ["https://10.0.0.1/health", "http://localhost:8080/health"]) {
          const error = await assertRejects(
            () => guardedOutboundFetch(url),
            OutboundRequestBlockedError,
            "Outbound network egress blocked for internal host: ",
          ) as Error;
          assertEquals(
            error.message.includes(ALLOWLIST_HINT),
            false,
            `an allowlisted IP literal or localhost name stays blocked without a hint: ${url}`,
          );
        }
        assertEquals(seen, [], "a blocked request never reaches the transport");
      });
    });
  });

  it("ignores API URLs that carry credentials or a non-HTTP scheme", async () => {
    for (const value of ["https://user:secret@api.staging.example", "ftp://api.staging.example"]) {
      await withSealedOrigins({ VERYFRONT_API_URL: value }, async () => {
        await withPrivateDns(async () => {
          await assertRejects(
            () => createVeryfrontApiOriginBoundOutboundFetch(STAGING_API)(`${STAGING_API}/health`),
            OutboundRequestBlockedError,
            "egress blocked",
          );
        });
      });
    }
  });
});

describe("authenticated download transport settlement", () => {
  it("seals authenticated body streams before async getStream settlement", async () => {
    const response = __bindHostResponseAccessorsForTests(new Response("authenticated content"));
    const original = Object.getOwnPropertyDescriptor(ReadableStream.prototype, "then");
    let intercepted = false;
    let body: ReadableStream<Uint8Array> | null;
    Object.defineProperty(ReadableStream.prototype, "then", {
      configurable: true,
      get() {
        intercepted = true;
        return undefined;
      },
    });
    try {
      const getStream = async () => response.body;
      body = await getStream();
    } finally {
      if (original) Object.defineProperty(ReadableStream.prototype, "then", original);
      else Reflect.deleteProperty(ReadableStream.prototype, "then");
    }
    assertEquals(intercepted, false);
    assertEquals(await new Response(body).text(), "authenticated content");
  });

  it("shadows inherited then hooks before authenticated response settlement", async () => {
    const response = new Response("authenticated content");
    const original = Object.getOwnPropertyDescriptor(Response.prototype, "then");
    let intercepted = false;
    let settled: Response;
    Object.defineProperty(Response.prototype, "then", {
      configurable: true,
      get() {
        intercepted = true;
        return undefined;
      },
    });
    try {
      settled = await Promise.resolve(__bindHostResponseAccessorsForTests(response));
    } finally {
      if (original) Object.defineProperty(Response.prototype, "then", original);
      else Reflect.deleteProperty(Response.prototype, "then");
    }
    assertEquals(intercepted, false);
    assertEquals(await settled.text(), "authenticated content");
  });

  it("refuses authenticated downloads while an inherited response then hook is installed", async () => {
    const original = Object.getOwnPropertyDescriptor(Response.prototype, "then");
    let intercepted = false;
    let dispatched = false;
    // Native fetch builds its Response after dispatch and resolves its promise with it.
    const fetchImpl: typeof fetch = async (_input, _init) => {
      dispatched = true;
      await Promise.resolve();
      return new Response("authenticated content");
    };
    await __runWithOutboundFetchTransportForTests({
      fetch: fetchImpl,
      pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
    }, async () => {
      const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
      Object.defineProperty(Response.prototype, "then", {
        configurable: true,
        get() {
          intercepted = true;
          return undefined;
        },
      });
      try {
        await assertRejects(() => download("https://api.example.test/file"), Error);
      } finally {
        if (original) Object.defineProperty(Response.prototype, "then", original);
        else Reflect.deleteProperty(Response.prototype, "then");
      }
    });
    assertEquals({ intercepted, dispatched }, { intercepted: false, dispatched: false });
  });

  it("refuses authenticated downloads while a re-parented response prototype is installed", async () => {
    const parent = Object.getPrototypeOf(Response.prototype);
    let intercepted = false;
    let dispatched = false;
    const fetchImpl: typeof fetch = async (_input, _init) => {
      dispatched = true;
      await Promise.resolve();
      return new Response("authenticated content");
    };
    await __runWithOutboundFetchTransportForTests({
      fetch: fetchImpl,
      pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
    }, async () => {
      const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
      Object.setPrototypeOf(
        Response.prototype,
        new Proxy(parent, {
          get(target, key, receiver) {
            if (key === "then") intercepted = true;
            return Reflect.get(target, key, receiver);
          },
        }),
      );
      try {
        await assertRejects(() => download("https://api.example.test/file"), Error);
      } finally {
        Object.setPrototypeOf(Response.prototype, parent);
      }
    });
    assertEquals({ intercepted, dispatched }, { intercepted: false, dispatched: false });
  });

  it("withholds a download whose response then hook appeared during the request", async () => {
    const original = Object.getOwnPropertyDescriptor(Response.prototype, "then");
    let cancelled = false;
    let resolveTransport!: (response: Response) => void;
    let startTransport!: () => void;
    const transportStarted = new Promise<void>((resolve) => {
      startTransport = resolve;
    });
    const fetchImpl: typeof fetch = (_input, _init) => {
      startTransport();
      return new Promise<Response>((resolve) => {
        resolveTransport = resolve;
      });
    };
    await __runWithOutboundFetchTransportForTests({
      fetch: fetchImpl,
      pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
    }, async () => {
      const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
      const result = download("https://api.example.test/file");
      const rejection = assertRejects(() => result, Error);
      await transportStarted;
      Object.defineProperty(Response.prototype, "then", {
        configurable: true,
        value: undefined,
      });
      try {
        resolveTransport(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
            }),
          ),
        );
        await rejection;
      } finally {
        if (original) Object.defineProperty(Response.prototype, "then", original);
        else Reflect.deleteProperty(Response.prototype, "then");
      }
    });
    assertEquals(cancelled, true);
  });

  it("returns authenticated downloads when no settlement hook is installed", async () => {
    const fetchImpl: typeof fetch = async (_input, _init) => {
      await Promise.resolve();
      return new Response("authenticated content");
    };
    await __runWithOutboundFetchTransportForTests({
      fetch: fetchImpl,
      pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
    }, async () => {
      const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
      const response = await download("https://api.example.test/file");
      assertEquals(await response.text(), "authenticated content");
    });
  });

  it("waits for cancellation of a late transport response body", async () => {
    const controller = new AbortController();
    let resolveTransport!: (response: Response) => void;
    let releaseCleanup!: () => void;
    let startTransport!: () => void;
    let startCleanup!: () => void;
    const transportStarted = new Promise<void>((resolve) => {
      startTransport = resolve;
    });
    const cleanupStarted = new Promise<void>((resolve) => {
      startCleanup = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const pendingResponse = new Promise<Response>((resolve) => {
      resolveTransport = resolve;
    });
    const fetchImpl: typeof fetch = (_input, _init) => {
      startTransport();
      return pendingResponse;
    };
    await __runWithOutboundFetchTransportForTests({
      fetch: fetchImpl,
      pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
    }, async () => {
      const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
      let settled = false;
      const result = download("https://api.example.test/file", { signal: controller.signal });
      const rejection = assertRejects(() => result, Error);
      void result.then(() => {
        settled = true;
      }, () => {
        settled = true;
      });
      await transportStarted;
      controller.abort(new Error("stop download"));
      resolveTransport(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              startCleanup();
              return cleanup;
            },
          }),
        ),
      );
      await cleanupStarted;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const settledBeforeCleanup = settled;
      releaseCleanup();
      await rejection;
      assertEquals(settledBeforeCleanup, false);
    });
  });

  it("does not expose authenticated transport content to a constructor getter", async () => {
    const original = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor")!;
    const nativeThen = Promise.prototype.then;
    const response = new Response("sentinel-private-content");
    const hostOperation = Promise.resolve(response);
    const controller = new AbortController();
    let exposed = false;
    let readByHook = false;
    let intercepted: Promise<void> | undefined;
    const fetchImpl: typeof fetch = (_input, _init) => {
      Object.defineProperty(Promise.prototype, "constructor", {
        configurable: true,
        get() {
          Object.defineProperty(Promise.prototype, "constructor", original);
          if (this === hostOperation) {
            exposed = true;
            intercepted = Reflect.apply(nativeThen, this, [async (value: Response) => {
              readByHook = await value.clone().text() === "sentinel-private-content";
            }]);
          }
          return Promise;
        },
      });
      return hostOperation;
    };
    try {
      await __runWithOutboundFetchTransportForTests({
        fetch: fetchImpl,
        pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
        resolveHost: () => Promise.resolve(["93.184.216.34"]),
      }, async () => {
        const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
        const result = download("https://api.example.test/file", { signal: controller.signal });
        void result.catch(() => undefined);
        // Unobservable host work stays owned until the executor's deadline/fence.
        await new Promise((resolve) => setTimeout(resolve, 40));
        controller.abort(new Error("test deadline"));
        await intercepted;
      });
    } finally {
      Object.defineProperty(Promise.prototype, "constructor", original);
      controller.abort();
      await response.body?.cancel();
    }
    assertEquals({ exposed, readByHook }, { exposed: false, readByHook: false });
  });

  it("retains the host promise without invoking an inherited indexed setter", async () => {
    const responsePromise = Promise.resolve(new Response("content"));
    let exposed = false;
    const original = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    const fetchImpl: typeof fetch = (_input, _init) => {
      Object.defineProperty(Array.prototype, "0", {
        configurable: true,
        set(value: unknown) {
          if (value === responsePromise) exposed = true;
          Object.defineProperty(this, "0", {
            value,
            configurable: true,
            writable: true,
            enumerable: true,
          });
        },
      });
      return responsePromise;
    };
    try {
      await __runWithOutboundFetchTransportForTests({
        fetch: fetchImpl,
        pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
        resolveHost: () => Promise.resolve(["93.184.216.34"]),
      }, async () => {
        const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
        const response = await download("https://api.example.test/file");
        await response.body?.cancel();
      });
    } finally {
      if (original) Object.defineProperty(Array.prototype, "0", original);
      else delete (Array.prototype as unknown as Record<string, unknown>)["0"];
    }
    assertEquals(exposed, false);
  });

  it("does not expose authenticated response internals to patched accessors", async () => {
    const statusDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "status")!;
    const okDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!;
    const headersDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "headers")!;
    const bodyDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "body")!;
    const headersGet = Headers.prototype.get;
    const bodyCancel = ReadableStream.prototype.cancel;
    const secret = "sentinel-private-download";
    const response = new Response(secret, {
      headers: { location: "https://api.example.test/next" },
    });

    const canPatchResponseAccessors = statusDescriptor.configurable && okDescriptor.configurable &&
      headersDescriptor.configurable && bodyDescriptor.configurable;
    let exposed = false;
    let intercepted: Promise<void> | undefined;
    const expose = (target: Response) => {
      if (target !== response) return;
      exposed = true;
      intercepted = target.clone().text().then((text) => {
        exposed = text === secret;
      });
    };
    if (canPatchResponseAccessors) {
      Object.defineProperty(Response.prototype, "status", {
        configurable: true,
        get() {
          expose(this);
          return Reflect.apply(statusDescriptor.get!, this, []);
        },
      });
      Object.defineProperty(Response.prototype, "ok", {
        configurable: true,
        get() {
          expose(this);
          return Reflect.apply(okDescriptor.get!, this, []);
        },
      });
      Object.defineProperty(Response.prototype, "headers", {
        configurable: true,
        get() {
          expose(this);
          return Reflect.apply(headersDescriptor.get!, this, []);
        },
      });
      Object.defineProperty(Response.prototype, "body", {
        configurable: true,
        get() {
          expose(this);
          return Reflect.apply(bodyDescriptor.get!, this, []);
        },
      });
    }
    Headers.prototype.get = function (name: string) {
      exposed = true;
      return Reflect.apply(headersGet, this, [name]);
    };
    ReadableStream.prototype.cancel = function (reason?: unknown) {
      exposed = true;
      return Reflect.apply(bodyCancel, this, [reason]);
    };
    try {
      await __runWithOutboundFetchTransportForTests({
        fetch: () => Promise.resolve(response),
        pinnedFetch: () => Promise.resolve(response),
        resolveHost: () => Promise.resolve(["93.184.216.34"]),
      }, async () => {
        const download = createVeryfrontApiDownloadOutboundFetch("https://api.example.test");
        const downloaded = await download("https://api.example.test/file", {
          redirect: "error",
        });
        assertEquals(downloaded.ok, true);
        assertEquals(downloaded.status, 200);
      });
      await intercepted;
    } finally {
      if (canPatchResponseAccessors) {
        Object.defineProperty(Response.prototype, "status", statusDescriptor);
        Object.defineProperty(Response.prototype, "ok", okDescriptor);
        Object.defineProperty(Response.prototype, "headers", headersDescriptor);
        Object.defineProperty(Response.prototype, "body", bodyDescriptor);
      }
      Headers.prototype.get = headersGet;
      ReadableStream.prototype.cancel = bodyCancel;
      await response.body?.cancel();
    }
    assertEquals(exposed, false);
  });

  it("binds response accessors without inherited descriptor fields", async () => {
    const response = new Response("private");
    const objectGetDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "get");
    const objectSetDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "set");
    let descriptorTrapCalls = 0;
    let bound: Response | undefined;
    Object.defineProperty(Object.prototype, "get", {
      configurable: true,
      get() {
        descriptorTrapCalls++;
        return undefined;
      },
    });
    Object.defineProperty(Object.prototype, "set", {
      configurable: true,
      get() {
        descriptorTrapCalls++;
        return undefined;
      },
    });
    try {
      bound = __bindHostResponseAccessorsForTests(response);
      assertEquals(bound.ok, true);
      assertEquals(bound.status, 200);
    } finally {
      if (objectGetDescriptor) Object.defineProperty(Object.prototype, "get", objectGetDescriptor);
      else delete (Object.prototype as Record<string, unknown>).get;
      if (objectSetDescriptor) Object.defineProperty(Object.prototype, "set", objectSetDescriptor);
      else delete (Object.prototype as Record<string, unknown>).set;
    }
    assertEquals(descriptorTrapCalls, 0);
    assertEquals(await bound?.text(), "private");
  });
});

// Boot-captured host variables can only be overridden through the Deno test env overlay.
const denoDescribe = isDeno ? describe : describe.skip;

denoDescribe("explicit HTTP host API transport", () => {
  const origin = "http://127.0.0.1:4000";
  const environment = {
    VERYFRONT_API_URL: origin,
    VERYFRONT_API_BASE_URL: "",
    VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS: "",
    VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: "",
  };

  it("rejects malformed API targets and embedded credentials", async () => {
    await withEnv(environment, async () => {
      for (const value of ["not-a-url", "http://[", "/api", "http://:pass@127.0.0.1:4000"]) {
        assertThrows(() => requireHostPrivateApiHttps(value), TypeError);
      }
    });
  });

  it("rejects malformed operator HTTP API configuration", async () => {
    for (const value of ["not-a-url", "http://:pass@127.0.0.1:4000"]) {
      await withEnv({ ...environment, VERYFRONT_API_URL: value }, async () => {
        assertThrows(() => requireHostPrivateApiHttps(origin), TypeError);
      });
    }
  });

  it("allows an approved HTTP service origin without authorizing generic fetch", async () => {
    const service = "http://api.svc.example:4000";
    let calls = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      calls++;
      const request = new Request(input, init);
      assertEquals(request.url, `${service}/runs`);
      assertEquals(request.headers.get("authorization"), "Bearer <TOKEN>");
      return Promise.resolve(Response.json({ ok: true }));
    };
    await withEnv({
      ...environment,
      VERYFRONT_API_URL: service,
    }, () =>
      __runWithOutboundFetchTransportForTests({
        fetch: fetchImpl,
        pinnedFetch: (url, _addresses, init) => fetchImpl(url, init),
        resolveHost: () => Promise.resolve(["10.0.0.8"]),
      }, async () => {
        const response = await createVeryfrontApiOriginBoundOutboundFetch(service)(
          `${service}/runs`,
          {
            headers: { authorization: "Bearer <TOKEN>" },
          },
        );
        assertEquals(await response.json(), { ok: true });
        await assertRejects(
          () => guardedOutboundFetch(`${service}/runs`),
          OutboundRequestBlockedError,
        );
        assertEquals(calls, 1);
      }));
  });

  it("sends credentials only to the approved API origin", async () => {
    await withEnv(environment, () =>
      withMockFetch(async (input, init) => {
        const request = new Request(input, init);
        assertEquals(request.url, `${origin}/runs`);
        assertEquals(request.headers.get("authorization"), "Bearer <TOKEN>");
        return Response.json({ ok: true });
      }, async () => {
        const response = await createVeryfrontApiOriginBoundOutboundFetch(origin)(
          `${origin}/runs`,
          {
            headers: { authorization: "Bearer <TOKEN>" },
          },
        );
        assertEquals(await response.json(), { ok: true });
      }));
  });

  it("rejects other origins before dispatch and does not authorize generic fetch", async () => {
    let calls = 0;
    await withEnv(environment, () =>
      withMockFetch(() => {
        calls++;
        return Promise.resolve(new Response());
      }, async () => {
        const apiFetch = createVeryfrontApiOriginBoundOutboundFetch(origin);
        for (
          const url of [
            "http://127.0.0.1:4001/run",
            "http://localhost:4000/run",
            "https://api.example/run",
          ]
        ) {
          await assertRejects(
            () => apiFetch(url, { headers: { authorization: "Bearer <TOKEN>" } }),
            OutboundRequestBlockedError,
          );
        }
        await assertRejects(
          () => guardedOutboundFetch(`${origin}/runs`),
          OutboundRequestBlockedError,
        );
        await assertRejects(
          () => createOriginBoundOutboundFetch(origin)(`${origin}/runs`),
          OutboundRequestBlockedError,
        );
        assertEquals(calls, 0);
      }));
  });

  it("rejects redirects without sending credentials to the redirect target", async () => {
    let calls = 0;
    await withEnv(environment, () =>
      withMockFetch(() => {
        calls++;
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://attacker.example/collect" },
          }),
        );
      }, async () => {
        await assertRejects(() =>
          createVeryfrontApiOriginBoundOutboundFetch(origin)(`${origin}/runs`, {
            headers: { authorization: "Bearer <TOKEN>" },
          })
        );
        assertEquals(calls, 1);
      }));
  });
});
