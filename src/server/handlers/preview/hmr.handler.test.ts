import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import { base64urlEncode, base64urlEncodeBytes } from "#veryfront/utils/base64url.ts";
import type { HandlerContext } from "../types.ts";
import {
  createWebSocketUpgradeResponse,
  type RuntimeAdapter,
  type WebSocketConnection,
} from "#veryfront/platform/adapters/base.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { HMRHandler } from "./hmr.handler.ts";

const encoder = new TextEncoder();

function encodePem(label: string, der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

let signingKeyPair: CryptoKeyPair | undefined;
let trustedPublicKeyPem: string | undefined;

async function ensureKeyMaterial(): Promise<void> {
  if (signingKeyPair && trustedPublicKeyPem) return;
  signingKeyPair = (await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = await crypto.subtle.exportKey("spki", signingKeyPair.publicKey);
  trustedPublicKeyPem = encodePem("PUBLIC KEY", der);
}

async function mintTrustedDispatchJws(): Promise<string> {
  await ensureKeyMaterial();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "EdDSA", typ: "JWT" };
  const claims = {
    iss: "veryfront-api",
    aud: "demo-project",
    sub: "dispatch-hmr-test",
    project_id: "proj_123",
    platform: "slack",
    body_sha256: "n/a",
    iat: now,
    exp: now + 60,
  };
  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(claims));
  const signingInput = encoder.encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await crypto.subtle.sign("Ed25519", signingKeyPair!.privateKey, signingInput);
  return `${encodedHeader}.${encodedPayload}.${base64urlEncodeBytes(new Uint8Array(signature))}`;
}

function createMockAdapter(
  serverOverrides: Record<string, unknown> = {},
): RuntimeAdapter {
  return {
    id: "memory",
    name: "mock",
    capabilities: {},
    fs: {
      exists: () => Promise.resolve(false),
      readFile: () => Promise.resolve(""),
      writeFile: () => Promise.resolve(),
      readDir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      stat: () => Promise.resolve({ isFile: false, isDirectory: false, size: 0, mtime: null }),
    },
    env: {
      get: (key: string) =>
        key === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? trustedPublicKeyPem : undefined,
      set: () => {},
      delete: () => {},
      toObject: () => ({}),
    },
    server: serverOverrides,
    serve: () => Promise.resolve({ close: () => Promise.resolve() } as any),
  } as unknown as RuntimeAdapter;
}

function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/tmp/test-project",
    adapter: createMockAdapter(),
    securityConfig: null,
    ...overrides,
  } as unknown as HandlerContext;
}

function createMockSocket(): {
  socket: WebSocketConnection;
  sentMessages: string[];
  emit(type: string, event: unknown): void;
} {
  const listeners = new Map<string, Set<EventListener>>();
  const sentMessages: string[] = [];

  const socket: WebSocketConnection = {
    readyState: WebSocket.OPEN,
    send: (message) => {
      sentMessages.push(String(message));
    },
    close: () => {},
    addEventListener: (type, listener) => {
      let typeListeners = listeners.get(type);
      if (!typeListeners) {
        typeListeners = new Set();
        listeners.set(type, typeListeners);
      }
      typeListeners.add(listener);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    socket,
    sentMessages,
    emit: (type, event) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event as Event);
      }
    },
  };
}

describe("server/handlers/preview/hmr.handler", () => {
  afterEach(() => {
    HMRHandler.shutdown();
  });

  describe("metadata", () => {
    it("has correct name", () => {
      const handler = new HMRHandler();
      assertEquals(handler.metadata.name, "HMRHandler");
    });

    it("has pattern for /_ws", () => {
      const handler = new HMRHandler();
      assertEquals(handler.metadata.patterns?.[0]?.pattern, "/_ws");
    });

    it("enabled returns true", () => {
      const handler = new HMRHandler();
      assertEquals(
        typeof handler.metadata.enabled === "function"
          ? handler.metadata.enabled(makeCtx())
          : handler.metadata.enabled,
        true,
      );
    });
  });

  describe("static methods", () => {
    it("getClientCount returns number", () => {
      assertEquals(typeof HMRHandler.getClientCount(), "number");
    });

    it("getMetrics returns expected shape", () => {
      const metrics = HMRHandler.getMetrics();
      assertEquals("clients" in metrics, true);
      assertEquals("broadcastsSent" in metrics, true);
      assertEquals("messagesForwarded" in metrics, true);
      assertEquals("lastBroadcastTime" in metrics, true);
    });

    it("registerExternalBroadcastSource returns unsubscribe", () => {
      const unsub = HMRHandler.registerExternalBroadcastSource();
      assertEquals(typeof unsub, "function");
      unsub();
    });

    it("shutdown does not throw", () => {
      HMRHandler.shutdown();
    });

    it("multiple shutdowns are safe", () => {
      HMRHandler.shutdown();
      HMRHandler.shutdown();
    });
  });

  describe("handle - path filtering", () => {
    it("continues for non-/_ws paths", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/other-path");
      const result = await handler.handle(req, makeCtx());
      assertEquals(result.continue, true);
    });

    it("continues for /_ws prefix without exact match", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/_ws/sub");
      const result = await handler.handle(req, makeCtx());
      assertEquals(result.continue, true);
    });
  });

  describe("handle - mode check", () => {
    it("continues when not preview, not local, and not localhost", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://production.example.com/_ws");
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("proceeds when isLocalProject is true", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://production.example.com/_ws");
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      // Should NOT continue (it enters the handler path)
      assertEquals(result.continue, false);
    });

    it("proceeds when mode is preview", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://example.com/_ws");
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "preview" } as any,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, false);
    });

    it("does not let x-environment=preview query param unlock HMR", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://example.com/_ws?x-environment=preview");
      const ctx = makeCtx({
        isLocalProject: false,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("does not treat a client-controlled localhost Host as local-project proof", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://example.com/_ws", {
        headers: { host: "localhost:3000" },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("does not infer preview authorization from forwarded host inside the handler", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://example.com/_ws", {
        headers: {
          host: "internal.proxy:3000",
          "x-forwarded-host": "preview.localhost:3000",
        },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("continues when x-forwarded-host is external even if host header is localhost", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://example.com/_ws", {
        headers: {
          host: "localhost:3000",
          "x-forwarded-host": "evil.example.com",
        },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("IGNORES x-forwarded-host: localhost when request is NOT proxy-trusted (VULN-SRV-4)", async () => {
      // Without proxy trust, the forwarded host must not be allowed to unlock the
      // localhost short-circuit that enables HMR. Otherwise any remote client could
      // claim to be localhost and open a WebSocket against the dev runtime.
      const handler = new HMRHandler();
      const req = new Request("http://evil.example.com/_ws", {
        headers: {
          host: "evil.example.com",
          "x-forwarded-host": "localhost",
        },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("IGNORES x-forwarded-host: 127.0.0.1 when request is NOT proxy-trusted", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://evil.example.com/_ws", {
        headers: {
          host: "evil.example.com",
          "x-forwarded-host": "127.0.0.1",
        },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it("does not let a valid dispatch JWS promote forwarded-host trust", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://internal.proxy/_ws", {
        headers: {
          host: "internal.proxy:3000",
          "x-forwarded-host": "localhost",
          "x-veryfront-dispatch-jws": await mintTrustedDispatchJws(),
        },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it(
      "IGNORES x-forwarded-host: localhost when dispatch-JWS is present but unverifiable (Codex P1 regression)",
      async () => {
        // A direct-access attacker can attach any value to x-veryfront-dispatch-jws
        // because the proxy does not strip that header on ingress. Prior to the
        // fix, mere presence unlocked forwarded-header trust and re-opened the
        // localhost short-circuit. The handler must now cryptographically verify
        // the JWS before promoting the request to proxy-trusted.
        const handler = new HMRHandler();
        const req = new Request("http://evil.example.com/_ws", {
          headers: {
            host: "evil.example.com",
            "x-forwarded-host": "localhost",
            "x-veryfront-dispatch-jws": "eyJhbGciOi.fake.value",
          },
        });
        const ctx = makeCtx({
          isLocalProject: false,
          requestContext: { mode: "production" } as any,
        });
        const result = await handler.handle(req, ctx);
        // The bogus JWS must NOT unlock the localhost short-circuit.
        assertEquals(result.continue, true);
      },
    );

    it("does not let raw Host localhost replace local-project resolution", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost:3000/_ws", {
        headers: { host: "localhost:3000" },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        adapter: createMockAdapter({ upgradeWebSocket: undefined }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });

    it('treats "localhost.evil.com" as non-local (must not match by prefix)', async () => {
      // Regression: any substring-match on "localhost" would be dangerous; isLocalDevHost
      // uses precise matching, and this test locks that behaviour in.
      const handler = new HMRHandler();
      const req = new Request("http://localhost.evil.com/_ws", {
        headers: { host: "localhost.evil.com" },
      });
      const ctx = makeCtx({
        isLocalProject: false,
        requestContext: { mode: "production" } as any,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, true);
    });
  });

  describe("handle - non-websocket request", () => {
    it("returns a stable preview response", async () => {
      const handler = new HMRHandler();
      const projects = ["alpha", "beta"].map((slug) => ({
        url: `https://${slug}.example/_ws`,
        ctx: makeCtx({
          projectSlug: slug,
          requestContext: { mode: "preview", slug, branch: null, token: "" },
          adapter: createMockAdapter({
            upgradeWebSocket: () => ({
              socket: createMockSocket().socket,
              response: createWebSocketUpgradeResponse(),
            }),
          }),
        }),
      }));
      for (const { url, ctx } of projects) {
        const req = new Request(url, {
          headers: { upgrade: "websocket", origin: new URL(url).origin },
        });
        assertEquals((await handler.handle(req, ctx)).response?.status, 101);
      }
      assertEquals(HMRHandler.getClientCount(), 2);
      for (const { url, ctx } of projects) {
        const result = await handler.handle(new Request(url), ctx);
        assertEquals(await result.response!.json(), {
          status: "ok",
          message: "HMR WebSocket endpoint - connect via WebSocket",
        });
      }
    });

    it("returns JSON status when not a websocket upgrade", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/_ws", { headers: { host: "localhost" } });
      recordRequestPeerFromTransport(req, {
        runtime: "node",
        transport: "tcp",
        hostname: "127.0.0.1",
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter(),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.continue, false);
      assertEquals(result.response!.status, 200);
      const body = await result.response!.json();
      assertEquals(body.status, "ok");
      assertEquals("clients" in body, true);
      assertEquals("metrics" in body, true);
      assertEquals(body.clientDetails, []);
      assertEquals(result.response!.headers.get("cache-control"), "no-store");

      const other = await handler.handle(new Request(req.url, { headers: req.headers }), ctx);
      assertEquals(Object.keys(await other.response!.json()).sort(), ["message", "status"]);
    });
  });

  describe("handle - websocket upgrade", () => {
    it("handles preview handshake variants", async () => {
      const handler = new HMRHandler();
      const site = "https://preview.example";
      const ctx = makeCtx({
        requestOrigin: site,
        requestContext: { mode: "preview", slug: "demo", branch: null, token: "" },
        adapter: createMockAdapter({
          upgradeWebSocket: () => ({
            socket: createMockSocket().socket,
            response: createWebSocketUpgradeResponse(),
          }),
        }),
      });
      for (
        const origin of [
          "https://other.example",
          "http://renderer",
          "http://preview.example",
          "https://veryfront.org/path",
          "null",
          "",
          "https://preview.example:8443",
          "https://veryfront.org.example",
        ]
      ) {
        const req = new Request("http://renderer/_ws", {
          headers: { upgrade: "websocket", origin },
        });
        assertEquals((await handler.handle(req, ctx)).response?.status, 403);
        assertEquals(HMRHandler.getClientCount(), 0);
      }
      for (const origin of [site, "https://veryfront.org", "https://veryfront.com", undefined]) {
        const headers = new Headers({ upgrade: "websocket" });
        if (origin !== undefined) headers.set("origin", origin);
        const req = new Request("http://renderer/_ws", { headers });
        assertEquals((await handler.handle(req, ctx)).response?.status, 101);
      }
    });

    it("returns an explicit WebSocket upgrade signal from adapter upgrades", async () => {
      const handler = new HMRHandler();
      const mock = createMockSocket();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const upgradeResponse = createWebSocketUpgradeResponse();
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: () => ({
            socket: mock.socket,
            response: upgradeResponse,
          }),
        }),
      });

      const before = HMRHandler.getClientCount();
      const result = await handler.handle(req, ctx);

      assertEquals(result.continue, false);
      assertEquals(Object.is(result.response, upgradeResponse), true);
      assertEquals(result.response instanceof Response, false);
      assertEquals(result.response!.status, 101);
      assertEquals(
        HMRHandler.getClientCount(),
        before + 1,
        "an upgraded socket must register a client",
      );

      mock.emit("close", {});
      assertEquals(
        HMRHandler.getClientCount(),
        before,
        "closing a socket must unregister the client",
      );
    });

    it("unregisters the client when the socket errors", async () => {
      const handler = new HMRHandler();
      const mock = createMockSocket();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: () => ({
            socket: mock.socket,
            response: createWebSocketUpgradeResponse(),
          }),
        }),
      });

      const before = HMRHandler.getClientCount();
      await handler.handle(req, ctx);
      assertEquals(
        HMRHandler.getClientCount(),
        before + 1,
        "an upgraded socket must register a client",
      );

      mock.emit("error", {});
      assertEquals(
        HMRHandler.getClientCount(),
        before,
        "a socket error must unregister the client",
      );
    });

    it("disables runtime idle timeout for upstream HMR WebSocket upgrades", async () => {
      const handler = new HMRHandler();
      const mock = createMockSocket();
      let upgradeOptions: unknown;
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: (_request: Request, options?: unknown) => {
            upgradeOptions = options;
            return {
              socket: mock.socket,
              response: createWebSocketUpgradeResponse(),
            };
          },
        }),
      });

      await handler.handle(req, ctx);

      assertEquals(upgradeOptions, { idleTimeout: 0 });
    });

    it("preserves data from structurally compatible message events", async () => {
      const handler = new HMRHandler();
      const mock = createMockSocket();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: () => ({
            socket: mock.socket,
            response: createWebSocketUpgradeResponse(),
          }),
        }),
      });

      await handler.handle(req, ctx);
      mock.emit("message", { data: JSON.stringify({ type: "ping" }) });

      assertEquals(mock.sentMessages, [
        JSON.stringify({ type: "connected" }),
        JSON.stringify({ type: "pong" }),
      ]);
    });

    it("returns 501 when adapter.server is missing", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: {
          ...createMockAdapter(),
          server: undefined,
        } as unknown as RuntimeAdapter,
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.response!.status, 501);
    });

    it("returns 500 when upgradeWebSocket throws", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: () => {
            throw new Error("upgrade failed");
          },
        }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.response!.status, 500);
    });

    it("returns 501 when upgradeWebSocket is unsupported by the runtime", async () => {
      const handler = new HMRHandler();
      const req = new Request("http://localhost/_ws", {
        headers: { upgrade: "websocket" },
      });
      const ctx = makeCtx({
        isLocalProject: true,
        adapter: createMockAdapter({
          upgradeWebSocket: () => {
            throw NOT_SUPPORTED.create({
              detail: "Deno.upgradeWebSocket() is not available in this runtime.",
            });
          },
        }),
      });
      const result = await handler.handle(req, ctx);
      assertEquals(result.response!.status, 501);
    });
  });

  describe("ensureAdapterInitialized", () => {
    it("warms the adapter for the named environment, not the mode", async () => {
      let observed: Record<string, unknown> | undefined;
      const handler = new HMRHandler();
      const ctx = {
        projectSlug: "demo-project",
        proxyToken: "test-token",
        projectId: "proj_123",
        resolvedEnvironment: "preview",
        environmentName: "Development",
        requestContext: { branch: "feature-x" },
        adapter: {
          fs: {
            isVeryfrontAdapter: () => true,
            getUnderlyingAdapter: () => undefined,
            isMultiProjectMode: () => true,
            runWithContext: (
              _slug: string,
              _token: string,
              run: () => Promise<void>,
              _projectId: string,
              options: Record<string, unknown>,
            ) => {
              observed = options;
              return run();
            },
            exists: () => Promise.resolve(true),
          },
        },
      } as unknown as HandlerContext;

      await (handler as unknown as {
        ensureAdapterInitialized(ctx: HandlerContext): Promise<void>;
      }).ensureAdapterInitialized(ctx);

      assertEquals(observed?.environmentName, "Development");
      assertEquals(
        observed?.branch,
        "feature-x",
        "HMR must warm the adapter for the request's branch, not the default",
      );
      assertEquals(
        observed?.productionMode,
        false,
        "preview HMR must warm a non-production adapter",
      );
    });

    it("falls back to the main branch when the request carries no branch", async () => {
      let observed: Record<string, unknown> | undefined;
      const handler = new HMRHandler();
      const ctx = {
        projectSlug: "demo-project",
        proxyToken: "test-token",
        projectId: "proj_123",
        resolvedEnvironment: "preview",
        environmentName: "Development",
        requestContext: undefined,
        adapter: {
          fs: {
            isVeryfrontAdapter: () => true,
            getUnderlyingAdapter: () => undefined,
            isMultiProjectMode: () => true,
            runWithContext: (
              _slug: string,
              _token: string,
              run: () => Promise<void>,
              _projectId: string,
              options: Record<string, unknown>,
            ) => {
              observed = options;
              return run();
            },
            exists: () => Promise.resolve(true),
          },
        },
      } as unknown as HandlerContext;

      await (handler as unknown as {
        ensureAdapterInitialized(ctx: HandlerContext): Promise<void>;
      }).ensureAdapterInitialized(ctx);

      assertEquals(observed?.branch, "main", "a request without a branch must warm main");
    });
  });
});
