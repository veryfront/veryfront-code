import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createDenoServer,
  createDenoServerWithRuntime,
  type DenoNativeHttpServer,
  DenoServer,
  type DenoServeRuntime,
} from "./http-server.ts";
import { getRequestPeerProvenance, isRequestFromLoopbackPeer } from "../shared/request-peer.ts";
import { isTrustedLocalControlRequest } from "#veryfront/security/http/local-control-request.ts";

class FakeNativeServer implements DenoNativeHttpServer {
  readonly shutdownCalls: number[] = [];
  readonly shutdownFailures: Error[] = [];
  readonly finished = Promise.resolve();

  constructor(
    readonly addr: unknown = {
      hostname: "127.0.0.1",
      port: 41_237,
      transport: "tcp",
    },
  ) {}

  shutdown(): Promise<void> {
    this.shutdownCalls.push(this.shutdownCalls.length + 1);
    const error = this.shutdownFailures.shift();
    return error ? Promise.reject(error) : Promise.resolve();
  }
}

type CapturedServeOptions = Parameters<DenoServeRuntime["serve"]>[0];

function createRuntime(nativeServer: FakeNativeServer): {
  runtime: DenoServeRuntime;
  getOptions: () => CapturedServeOptions;
  getServeCalls: () => number;
} {
  let options: CapturedServeOptions | undefined;
  let serveCalls = 0;
  return {
    runtime: {
      serve(input) {
        serveCalls++;
        options = input;
        return nativeServer;
      },
    },
    getOptions: () => {
      if (!options) throw new Error("Deno.serve was not called");
      return options;
    },
    getServeCalls: () => serveCalls,
  };
}

describe("Deno HTTP server lifecycle", () => {
  it("round trips a request target", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);
    const server = await createDenoServerWithRuntime(
      fake.runtime,
      (request) => new Response(request.url),
    );
    try {
      const request = new Request("http://example.test//catalog/items?q=1");
      const response = await fake.getOptions().handler(request, {
        remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 52_000 },
      });
      assertEquals(await response.text(), "http://example.test//catalog/items?q=1");
    } finally {
      await server.stop();
    }
  });

  it("admits a real Deno loopback listener request with native peer provenance", async () => {
    const server = await createDenoServer((request) =>
      new Response(null, {
        status: isTrustedLocalControlRequest(request, { proxyTopologyTrusted: false }) ? 204 : 403,
      }), {
      hostname: "127.0.0.1",
      port: 0,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.addr.port}/_dev`);
      assertEquals(response.status, 204);
    } finally {
      await server.stop();
    }
  });

  it("records the native TCP peer before dispatching the request", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);
    let observed:
      | { provenance: ReturnType<typeof getRequestPeerProvenance>; loopback: boolean }
      | undefined;
    await createDenoServerWithRuntime(fake.runtime, (request) => {
      observed = {
        provenance: getRequestPeerProvenance(request),
        loopback: isRequestFromLoopbackPeer(request),
      };
      return new Response(null, {
        status: isTrustedLocalControlRequest(request, { proxyTopologyTrusted: false }) ? 204 : 403,
      });
    });
    const request = new Request("http://localhost/_dev", {
      headers: { host: "localhost" },
    });

    const response = await fake.getOptions().handler(request, {
      remoteAddr: {
        transport: "tcp",
        hostname: "192.168.1.25",
        port: 52_000,
      },
    });

    assertEquals(observed, {
      provenance: {
        runtime: "deno",
        transport: "tcp",
        hostname: "192.168.1.25",
      },
      loopback: false,
    });
    assertEquals(response.status, 403);

    const localRequest = new Request("http://localhost/_dev", {
      headers: { host: "localhost" },
    });
    const localResponse = await fake.getOptions().handler(localRequest, {
      remoteAddr: {
        transport: "tcp",
        hostname: "::ffff:127.0.0.1",
        port: 52_001,
      },
    });
    assertEquals(localResponse.status, 204);
  });

  it("reports the native bound address and forwards the portable handler", async () => {
    const native = new FakeNativeServer({
      hostname: "::1",
      port: 45_678,
      transport: "tcp",
    });
    const fake = createRuntime(native);
    let listened: { hostname: string; port: number } | undefined;

    const server = await createDenoServerWithRuntime(
      fake.runtime,
      () => new Response("ok"),
      {
        hostname: "localhost",
        port: 0,
        onListen: (address) => {
          listened = address;
        },
      },
    );

    assertEquals(server.addr, { hostname: "::1", port: 45_678 });
    assertEquals(listened, { hostname: "::1", port: 45_678 });
    assertEquals(fake.getOptions().hostname, "localhost");
    assertEquals(fake.getOptions().port, 0);
    assertEquals(
      await (await fake.getOptions().handler(new Request("http://localhost/"))).text(),
      "ok",
    );
    await server.stop();
  });

  it("contains a throwing application handler in a 500 response", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);
    const server = await createDenoServerWithRuntime(
      fake.runtime,
      () => {
        throw new Error("boom");
      },
      { hostname: "localhost", port: 0 },
    );

    try {
      const response = await fake.getOptions().handler(new Request("http://localhost/boom"));
      assertEquals(
        response.status,
        500,
        "a throwing handler must be contained in a 500 response",
      );
      assertEquals(
        await response.text(),
        "Internal Server Error",
        "the contained failure must not leak handler detail",
      );
    } finally {
      await server.stop();
    }
  });

  it("shares concurrent stop calls, remains idempotent, and aborts owned work", async () => {
    const native = new FakeNativeServer();
    let release!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      release = resolve;
    });
    native.shutdown = () => {
      native.shutdownCalls.push(native.shutdownCalls.length + 1);
      return shutdown;
    };
    const controller = new AbortController();
    const server = new DenoServer(
      native,
      { hostname: "127.0.0.1", port: 41_237 },
      controller,
    );

    const first = server.stop();
    const second = server.stop();
    assertStrictEquals(second, first);
    assertEquals(controller.signal.aborted, true);
    await Promise.resolve();
    assertEquals(native.shutdownCalls, [1]);

    release();
    await first;
    await server.stop();
    assertEquals(native.shutdownCalls, [1]);
  });

  it("allows a failed native shutdown to be retried", async () => {
    const native = new FakeNativeServer();
    native.shutdownFailures.push(new Error("first shutdown failed"));
    const server = new DenoServer(
      native,
      { hostname: "127.0.0.1", port: 41_237 },
      new AbortController(),
    );

    await assertRejects(() => server.stop(), Error, "first shutdown failed");
    await server.stop();
    assertEquals(native.shutdownCalls, [1, 2]);
  });

  it("does not call Deno.serve when startup is already aborted", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);
    const controller = new AbortController();
    controller.abort(new DOMException("cancelled", "AbortError"));

    await assertRejects(
      () =>
        createDenoServerWithRuntime(fake.runtime, () => new Response("ok"), {
          signal: controller.signal,
        }),
      DOMException,
      "cancelled",
    );
    assertEquals(fake.getServeCalls(), 0);
  });

  it("names the address when the port is already bound", async () => {
    // Deno.serve() throws synchronously when the address is taken. The raw
    // `AddrInUse: Address already in use (os error 98)` reached Sentry with no
    // hostname or port in it.
    const addrInUse = new Error("Address already in use (os error 98)");
    addrInUse.name = "AddrInUse";

    // The address is the whole point of the fix, so it is asserted directly
    // rather than through the absence of the raw OS string.
    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw addrInUse;
            },
          },
          () => new Response("ok"),
          { hostname: "127.0.0.1", port: 4321 },
        ),
      Error,
      "127.0.0.1:4321",
    ) as Error & { slug?: string; cause?: unknown };

    assertEquals(error.slug, "initialization-error");
    // The original is preserved rather than swallowed: an operator still needs
    // the OS-level signature to correlate with the platform's own logs.
    assertStrictEquals(error.cause, addrInUse);
    // The canonical phrase is a contract, not decoration. `isPortInUseError` in
    // cli/commands/dev/port-fallback.ts classifies a taken port by matching it,
    // and server-start-failure.integration.test.ts asserts the surfaced message
    // still says the port is in use. Dropping it disabled the dev server's port
    // fallback silently -- nothing threw, the retry just stopped happening.
    // Asserted here rather than by importing the CLI, which this layer must not
    // depend on.
    assertStringIncludes(error.message.toLowerCase(), "address already in use");
  });

  it("reports the port alone when the bind host could be private", async () => {
    // A deployment can bind through an internal DNS name, and AGENTS.md:124
    // lists private hostnames among the values that must never reach an error
    // message -- this one is logged and reaches Sentry. The port is the
    // actionable half and is still named.
    const addrInUse = new Error("Address already in use (os error 98)");
    addrInUse.name = "AddrInUse";

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw addrInUse;
            },
          } as unknown as DenoServeRuntime,
          () => new Response("ok"),
          { hostname: "registry.internal", port: 4321 },
        ),
      Error,
      "4321",
    ) as Error;

    assertEquals(error.message.includes("registry.internal"), false);
    assertStringIncludes(error.message.toLowerCase(), "address already in use");
  });

  it("leaves an address-unavailable failure classified as itself", async () => {
    // `isAddressFamilyUnavailableError` in cli/commands/dev/port-fallback.ts
    // tells "this host has no address in that family" apart from "that port is
    // taken", because probing a family a host does not have must not make every
    // port look busy -- an IPv4-only container would never find a free port to
    // fall back to. An earlier revision relabelled AddrNotAvailable as in-use,
    // which inverted that classification exactly.
    const notAvailable = new Error("Cannot assign requested address (os error 99)");
    notAvailable.name = "AddrNotAvailable";

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw notAvailable;
            },
          } as unknown as DenoServeRuntime,
          () => new Response("ok"),
          { hostname: "0.0.0.0", port: 4321 },
        ),
      Error,
      "Cannot assign requested address",
    ) as Error;

    assertStrictEquals(error, notAvailable);
    assertEquals(error.message.toLowerCase().includes("already in use"), false);
  });

  it("classifies a bind hostname that fails DNS resolution", async () => {
    // A deployment bound through a DNS name that does not resolve made
    // Deno.serve() throw the raw getaddrinfo error, which reached Sentry as an
    // unhandled `Error: failed to lookup address information: Name or service
    // not known` with no port and no classification.
    const lookupFailure = new Error(
      "failed to lookup address information: Name or service not known",
    );

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw lookupFailure;
            },
          },
          () => new Response("ok"),
          { hostname: "registry.internal", port: 4321 },
        ),
      Error,
      "4321",
    ) as Error & { slug?: string; cause?: unknown };

    assertEquals(error.slug, "initialization-error");
    // The bind host can be an internal DNS name, which must never reach an
    // error message (AGENTS.md); the port is the reportable half.
    assertEquals(error.message.includes("registry.internal"), false);
    assertStringIncludes(error.message.toLowerCase(), "could not be resolved");
    // The raw OS-level signature is preserved for Sentry correlation rather
    // than swallowed.
    assertStrictEquals(error.cause, lookupFailure);
  });

  it("sanitizes the selected transport getaddrinfo failure without exposing its cause", async () => {
    const hostname = "private-bind-regression.invalid";
    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime({
          serve() {
            throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
              code: "ENOTFOUND",
              syscall: "getaddrinfo",
            });
          },
        }, () =>
          new Response("ok"), { hostname, port: 4321 }),
      Error,
      "could not be resolved",
    );
    assertInstanceOf(error, Error);
    assertEquals("slug" in error && error.slug, "initialization-error");
    assertEquals(error.message.includes(hostname), false);
    assertEquals(String(error.cause).includes(hostname), false);
  });

  it("sanitizes the selected transport address-in-use cause", async () => {
    const hostname = "private-bind-regression.invalid";
    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime({
          serve() {
            throw Object.assign(new Error(`listen EADDRINUSE ${hostname}:4321`), {
              code: "EADDRINUSE",
            });
          },
        }, () =>
          new Response("ok"), { hostname, port: 4321 }),
      Error,
      "Address already in use: port 4321",
    );
    assertInstanceOf(error, Error);
    assertEquals(error.message.includes(hostname), false);
    assertEquals(String(error.cause).includes(hostname), false);
  });

  it("names a loopback bind host that fails DNS resolution", async () => {
    // `localhost` itself can fail to resolve on a broken NSS setup. It is on
    // the loopback allowlist, so unlike an infrastructure hostname it is safe
    // to name -- and naming it is what makes the fault actionable.
    const lookupFailure = new Error(
      "failed to lookup address information: nodename nor servname provided, or not known",
    );

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw lookupFailure;
            },
          },
          () => new Response("ok"),
          { hostname: "localhost", port: 4321 },
        ),
      Error,
      "localhost:4321",
    ) as Error & { slug?: string; cause?: unknown };

    assertEquals(error.slug, "initialization-error");
    assertStringIncludes(error.message.toLowerCase(), "could not be resolved");
    assertStrictEquals(error.cause, lookupFailure);
  });

  it("treats a DNS name that merely starts with 127. as private", async () => {
    // `127.api.prod.internal` is a hostname, not a loopback literal. A `127.`
    // prefix check exposed it -- the same leak the redaction exists to prevent,
    // reintroduced by the shape of the allowlist.
    const addrInUse = new Error("Address already in use (os error 98)");
    addrInUse.name = "AddrInUse";

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw addrInUse;
            },
          } as unknown as DenoServeRuntime,
          () => new Response("ok"),
          { hostname: "127.api.prod.internal", port: 4321 },
        ),
      Error,
      "4321",
    ) as Error;

    assertEquals(error.message.includes("127.api.prod.internal"), false);
    assertEquals(error.message.includes("prod.internal"), false);
  });

  it("brackets an IPv6 bind host so the port stays readable", async () => {
    // `::1` and `4321` joined by a colon reads as another segment of the
    // address rather than as a port.
    const addrInUse = new Error("Address already in use (os error 98)");
    addrInUse.name = "AddrInUse";

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw addrInUse;
            },
          } as unknown as DenoServeRuntime,
          () => new Response("ok"),
          { hostname: "::1", port: 4321 },
        ),
      Error,
      "[::1]:4321",
    ) as Error;

    assertStringIncludes(error.message.toLowerCase(), "address already in use");
  });

  it("rethrows a non-bind serve failure untouched", async () => {
    // The counterpart that keeps the catch honest. Relabelling every serve
    // failure as an address collision would report an unrelated startup fault
    // as the wrong thing, which is worse than the raw error it replaces.
    const unrelated = new Error("permission denied reading TLS key");
    unrelated.name = "PermissionDenied";

    const error = await assertRejects(
      () =>
        createDenoServerWithRuntime(
          {
            serve() {
              throw unrelated;
            },
          },
          () => new Response("ok"),
          { hostname: "127.0.0.1", port: 4321 },
        ),
      Error,
      "permission denied reading TLS key",
    ) as Error & { slug?: string };

    assertStrictEquals(error, unrelated);
    assertEquals(error.slug, undefined);
  });

  it("stops the listener when onListen throws", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);

    await assertRejects(
      () =>
        createDenoServerWithRuntime(fake.runtime, () => new Response("ok"), {
          onListen: () => {
            throw new Error("listen callback failed");
          },
        }),
      Error,
      "listen callback failed",
    );
    assertEquals(native.shutdownCalls, [1]);
  });

  it("fails closed and cleans up an invalid native bound address", async () => {
    const native = new FakeNativeServer({
      hostname: "127.0.0.1",
      port: 0,
      transport: "tcp",
    });
    const fake = createRuntime(native);

    await assertRejects(
      () => createDenoServerWithRuntime(fake.runtime, () => new Response("ok")),
      Error,
      "valid bound TCP address",
    );
    assertEquals(native.shutdownCalls, [1]);
  });

  it("stops startup if onListen aborts the serving signal", async () => {
    const native = new FakeNativeServer();
    const fake = createRuntime(native);
    const controller = new AbortController();

    await assertRejects(
      () =>
        createDenoServerWithRuntime(fake.runtime, () => new Response("ok"), {
          signal: controller.signal,
          onListen: () => {
            controller.abort(new DOMException("cancelled in callback", "AbortError"));
          },
        }),
      DOMException,
      "cancelled in callback",
    );
    assertEquals(native.shutdownCalls, [1]);
  });
});
