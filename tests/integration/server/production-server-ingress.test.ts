import { createManagedBrokerHandler } from "#veryfront/agent/service/managed-broker-handler.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import {
  options as brokerOptions,
  signedRequest,
} from "#veryfront/agent/service/broker-ingress.test-helpers.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { installCredentialProbes } from "#veryfront/security/http/credential-probes.test-helpers.ts";
import type { BootstrapResult } from "#veryfront/server/bootstrap.ts";
import { startProductionServerWithDependencies } from "#veryfront/server/production-server.ts";

const API_TOKEN = "vf-combined-proxy-token-5d02";
const INFERENCE_TOKEN = "vf-combined-inference-token-e81c";

function createBootstrap(adapter: RuntimeAdapter): BootstrapResult {
  return {
    adapter,
    config: { fs: { veryfront: { proxyMode: true } } },
    usingFSAdapter: false,
    fsAdapterType: "MockRuntimeAdapter",
    extensionLoader: {} as BootstrapResult["extensionLoader"],
  };
}

describe("production server ingress", () => {
  for (const scenario of ["bootstrap", "posture", "interceptor"] as const) {
    it(`retires project broker when startup fails before handler ownership (${scenario})`, async () => {
      const adapter = createMockAdapter();
      let closes = 0;
      const boot = createBootstrap(adapter);
      boot.config = {};
      const previousProxy = Deno.env.get("PROXY_MODE");
      if (scenario === "interceptor") Deno.env.set("PROXY_MODE", "1");
      try {
        await assertRejects(() =>
          startProductionServerWithDependencies({
            projectDir: "/refused-project-broker",
            port: 0,
            adapter,
            ...(scenario === "posture" ? { bootstrapResult: boot } : {}),
            ...(scenario === "interceptor" ? { requestInterceptor: (req: Request) => req } : {}),
            unhandledRejectionGuard: false,
            projectRuns: {
              handle: () => Promise.resolve(new Response()),
              close: () => {
                closes++;
                return Promise.resolve();
              },
            },
          }, { bootstrap: () => Promise.reject(new Error("synthetic bootstrap refusal")) })
        );
        assertEquals(closes, 1);
      } finally {
        if (previousProxy === undefined) Deno.env.delete("PROXY_MODE");
        else Deno.env.set("PROXY_MODE", previousProxy);
      }
    });
  }

  it("forwards the host-owned project broker before source loading and retires it on stop", async () => {
    const previous = Deno.env.get("VERYFRONT_TRUST_FORWARDED_HEADERS");
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const adapter = createMockAdapter();
    let served: Parameters<RuntimeAdapter["serve"]>[0] | undefined;
    let calls = 0, closes = 0;
    adapter.serve = (handler, options) => {
      served = handler;
      options.onListen?.({ hostname: "127.0.0.1", port: 0 });
      return Promise.resolve({
        stop: () => Promise.resolve(),
        addr: { hostname: "127.0.0.1", port: 0 },
      });
    };
    const server = await startProductionServerWithDependencies({
      projectDir: "/production-project-run-broker",
      port: 0,
      adapter,
      bootstrapResult: createBootstrap(adapter),
      unhandledRejectionGuard: false,
      projectRuns: {
        handle(_req, context) {
          calls++;
          assertEquals(context.projectId, "project-id");
          return Promise.resolve(Response.json({ success: true }));
        },
        close() {
          closes++;
          return Promise.resolve();
        },
      },
    }, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });
    try {
      await server.ready;
      if (!served) throw new Error("Listener missing");
      adapter.fs.readFile = () => {
        throw new Error("Project source must not load");
      };
      const response = await served(
        new Request("https://project.example.test/api/control-plane/runs/run-test/execute", {
          method: "POST",
          headers: {
            "x-project-id": "project-id",
            "x-project-slug": "project",
            "x-token": "synthetic-token",
          },
          body: "{}",
        }),
      );
      if (!(response instanceof Response)) throw new Error("Expected response");
      assertEquals(response.status, 200);
      assertEquals(calls, 1);
      await response.body?.cancel();
      await server.stop();
      assertEquals(closes, 1);
    } finally {
      await server.stop();
      if (previous === undefined) Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      else Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", previous);
    }
  });

  it("passes deployment-owned managed routes through the production listener", async () => {
    const signed = await signedRequest();
    const adapter = createMockAdapter();
    let served: Parameters<RuntimeAdapter["serve"]>[0] | undefined;
    adapter.serve = (handler, options) => {
      served = handler;
      options.onListen?.({ hostname: "127.0.0.1", port: options.port ?? 0 });
      return Promise.resolve({
        stop: () => Promise.resolve(),
        addr: { hostname: "127.0.0.1", port: options.port ?? 0 },
      });
    };
    let prepared = false;
    let brokerReady = false;
    const broker = createManagedBrokerHandler({
      responseMode: "sse",
      broker: { start: () => Promise.reject(new Error("Must not allocate")) },
      resolveIngressOptions: () => brokerOptions(signed.publicKeyPem),
      prepare: () => {
        prepared = true;
        return Promise.reject(new BrokerIngressError(503, "BROKER_UNAVAILABLE"));
      },
    });
    const server = await startProductionServerWithDependencies({
      projectDir: "/production-agent-broker",
      port: 0,
      adapter,
      bootstrapResult: createBootstrap(adapter),
      unhandledRejectionGuard: false,
      managedAgents: {
        handlers: {
          signedStream: broker,
          durableStart: broker,
          agUi: broker,
          cancel: broker,
          resume: broker,
        },
        readiness: () => brokerReady,
      },
    }, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });
    try {
      await server.ready;
      if (!served) throw new Error("Production listener was not installed");
      const response = await served(signed.request);
      if (!(response instanceof Response)) throw new Error("Expected a response");
      assertEquals(response.status, 503);
      assertEquals(await response.json(), { errorCode: "BROKER_UNAVAILABLE" });
      assertEquals(prepared, true);
      const probe = (path: string) => served!(new Request(`http://localhost${path}`));
      assertEquals((await probe("/readyz") as Response).status, 503);
      assertEquals((await probe("/healthz") as Response).status, 200);
      brokerReady = true;
      assertEquals((await probe("/readyz") as Response).status, 200);
      brokerReady = false;
      assertEquals((await probe("/readyz") as Response).status, 503);
    } finally {
      await broker.close();
      await server.stop();
    }
  });

  it("joins each managed handler once before production stop resolves", async () => {
    const adapter = createMockAdapter();
    let served: Parameters<RuntimeAdapter["serve"]>[0] | undefined;
    let listenerStops = 0;
    adapter.serve = (handler, options) => {
      served = handler;
      options.onListen?.({ hostname: "127.0.0.1", port: options.port ?? 0 });
      return Promise.resolve({
        stop: () => {
          listenerStops++;
          return Promise.resolve();
        },
        addr: { hostname: "127.0.0.1", port: options.port ?? 0 },
      });
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closes = 0;
    const owned = {
      handle: () => new Response("accepted", { status: 202 }),
      close() {
        closes++;
        entered.resolve();
        return release.promise;
      },
    };
    const server = await startProductionServerWithDependencies({
      projectDir: "/production-agent-shutdown",
      port: 0,
      adapter,
      bootstrapResult: createBootstrap(adapter),
      unhandledRejectionGuard: false,
      managedAgents: {
        handlers: {
          signedStream: owned,
          durableStart: owned,
          agUi: owned,
          cancel: owned,
          resume: owned,
        },
        readiness: () => true,
      },
    }, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });
    let stopped = false;
    try {
      await server.ready;
      const pending = server.stop().then(() => {
        stopped = true;
      });
      // An absent close hook invocation fails promptly rather than hanging this proof.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered.promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Managed handlers were not closed")), 500);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      assertEquals(stopped, false);
      assertEquals(closes, 1);
      assertEquals(
        (await served!(
          new Request("http://localhost/api/control-plane/runs/run-1/stream", { method: "POST" }),
        ) as Response).status,
        503,
      );
      release.resolve();
      await pending;
      await server.stop();
      assertEquals(closes, 1);
      assertEquals(listenerStops, 1);
    } finally {
      release.resolve();
      await server.stop();
    }
  });

  // The probes pin what Deno 2.7.7 calls through the live prototypes.
  it("takes run credentials off the request before the combined-mode interceptor", {
    ignore: !isDeno,
  }, async () => {
    const adapter = createMockAdapter();
    let servedHandler: Parameters<RuntimeAdapter["serve"]>[0] | undefined;
    adapter.serve = (handler, options) => {
      servedHandler = handler;
      options.onListen?.({ hostname: "127.0.0.1", port: options.port ?? 0 });
      return Promise.resolve({
        stop: () => Promise.resolve(),
        addr: { hostname: "127.0.0.1", port: options.port ?? 0 },
      });
    };
    // The interceptor stands in for the in-process proxy, so it reads with
    // the originals rather than through the probes.
    const headersGet = Headers.prototype.get;
    const requestHeaders = Object.getOwnPropertyDescriptor(Request.prototype, "headers")!.get!;
    const seenByInterceptor: (string | null)[] = [];
    const server = await startProductionServerWithDependencies({
      projectDir: "/combined-mode",
      port: 0,
      adapter,
      bootstrapResult: createBootstrap(adapter),
      unhandledRejectionGuard: false,
      requestInterceptor: (request) => {
        const headers = Reflect.apply(requestHeaders, request, []) as Headers;
        seenByInterceptor.push(Reflect.apply(headersGet, headers, ["x-token"]) as string | null);
        return new Request(request.url, {
          headers: { "x-project-slug": "demo", "x-token": "proxy-resolved-token" },
        });
      },
    }, {
      bootstrap: () => Promise.reject(new Error("unexpected bootstrap")),
      // The CLI's local combined mode, the one setup the interceptor is for.
      isLocalCliProxyMode: () => true,
    });

    const request = new Request("http://localhost/page", {
      headers: { "x-token": API_TOKEN, "X-Veryfront-Inference-Token": INFERENCE_TOKEN },
    });
    const probes = installCredentialProbes();
    let response: Response;
    try {
      if (!servedHandler) throw new Error("production listener did not receive a handler");
      const result = await servedHandler(request);
      if (!(result instanceof Response)) throw new Error("Expected an ordinary HTTP response");
      response = result;
    } finally {
      probes.restore();
      await server.stop();
    }
    await response.body?.cancel();

    assertEquals(seenByInterceptor, [null]);
    assertEquals(probes.saw(API_TOKEN), false);
    assertEquals(probes.saw(INFERENCE_TOKEN), false);
  });

  it("refuses the interceptor for a bootstrapped proxy runtime outside the local CLI", async () => {
    const adapter = createMockAdapter();
    await assertRejects(
      () =>
        startProductionServerWithDependencies({
          projectDir: "/combined-mode",
          port: 0,
          adapter,
          bootstrapResult: createBootstrap(adapter),
          unhandledRejectionGuard: false,
          requestInterceptor: (request) => request,
        }, {
          bootstrap: () => Promise.reject(new Error("unexpected bootstrap")),
          isLocalCliProxyMode: () => false,
        }),
      TypeError,
      "local development only",
    );
  });

  it("reads the local CLI marker before bootstrap, so project code cannot forge it", async () => {
    let forged = false;
    const adapter = createMockAdapter();
    await assertRejects(
      () =>
        startProductionServerWithDependencies({
          projectDir: "/combined-mode",
          port: 0,
          adapter,
          unhandledRejectionGuard: false,
          requestInterceptor: (request) => request,
        }, {
          // Stands in for project code, loaded by bootstrap, setting the marker.
          bootstrap: () => {
            forged = true;
            return Promise.resolve(createBootstrap(adapter));
          },
          isLocalCliProxyMode: () => forged,
        }),
      TypeError,
      "local development only",
    );
  });
});
