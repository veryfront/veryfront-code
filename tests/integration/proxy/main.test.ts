import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { base64urlEncode, base64urlEncodeBytes } from "#veryfront/utils/base64url.ts";
import { getFreePort } from "../../_helpers/utils.ts";
import {
  type ProxyProcess,
  sendRaw,
  serveLoopback,
  startForwardProxy,
  startProxyProcess,
  startRedis,
  startUpstream,
  type UpstreamAnswer,
} from "./proxy-process.ts";

const HOST = "site.example.test";
const PROJECT_ID = "project-1";
const ENVIRONMENT_ID = "environment-1";
const RELEASE_ID = "release-1";

/** Only the project claim is read; the proxy leaves verification to the API. */
function serviceToken(projectId: string): string {
  return `header.${btoa(JSON.stringify({ projectId }))}.signature`;
}

/** The Veryfront API: credentials, routing, dedicated servers, and the forwarded API itself. */
function startApi() {
  const state = {
    tokenProjectId: PROJECT_ID,
    dedicatedHostname: null as string | null,
    forwarded: [] as Request[],
  };
  const { server, port } = serveLoopback((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/auth/token") {
      return Response.json({
        access_token: serviceToken(state.tokenProjectId),
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/internal/environment-server") {
      const hostname = state.dedicatedHostname;
      return Response.json(
        hostname === null ? { server: null, assignment: "none" } : {
          assignment: "running",
          server: { id: "server-1", short_id: "2847395107", hostname, status: "running" },
        },
      );
    }
    const lookup = /^\/projects\/-\/proxy-(routing|access)\//.exec(url.pathname);
    if (lookup) {
      const access = lookup[1] === "access";
      return Response.json({
        id: PROJECT_ID,
        slug: "project",
        environments: [{
          id: ENVIRONMENT_ID,
          name: "production",
          domains: [HOST],
          active_release_id: RELEASE_ID,
          ...(access && { protected: false }),
        }],
        ...(access && { users: [] }),
      });
    }
    state.forwarded.push(request);
    if (url.pathname === "/hang") {
      return new Promise<Response>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(new Response()), { once: true });
      });
    }
    return Response.json({ path: url.pathname });
  });
  return { state, port, close: () => server.shutdown() };
}

function proxyEnv(apiPort: number, serverPort: number): Record<string, string> {
  return {
    VERYFRONT_PROXY_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
    VERYFRONT_API_INTERNAL_URL: `http://127.0.0.1:${apiPort}`,
    VERYFRONT_PROXY_API_CLIENT_ID: "client",
    VERYFRONT_PROXY_API_CLIENT_SECRET: "secret",
    VERYFRONT_SERVER_URL: `http://127.0.0.1:${serverPort}`,
    NO_PROXY: "127.0.0.1",
    NODE_ENV: "test",
    CACHE_TYPE: "memory",
    REDIS_URL: "",
    LOG_FORMAT: "json",
    LOG_LEVEL: "info",
  };
}

async function request(
  proxy: ProxyProcess,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; body: string }> {
  const client = Deno.createHttpClient({ allowHost: true });
  try {
    const response = await fetch(`http://127.0.0.1:${proxy.port}${path}`, {
      ...init,
      headers: { ...init.headers as Record<string, string>, host: HOST },
      client,
    });
    return { status: response.status, headers: response.headers, body: await response.text() };
  } finally {
    client.close();
  }
}

/** A request on its own connection, which shows whether the proxy closes it. */
function get(path: string, ...headers: string[]): string[] {
  return [`GET ${path} HTTP/1.1`, `Host: ${HOST}`, "Connection: close", ...headers];
}

// The transport itself replays a bodyless request on a lost connection. A
// bounded body leaves every retry to the proxy.
const retryable = { method: "OPTIONS", body: "signed payload" };

describe("proxy requests", () => {
  const RETRY_DELAY_MS = 300;
  let api: ReturnType<typeof startApi>;
  let upstream: ReturnType<typeof startUpstream>;
  let proxy: ProxyProcess;

  beforeAll(async () => {
    api = startApi();
    upstream = startUpstream(({ path }): UpstreamAnswer | Promise<UpstreamAnswer> => {
      if (path.startsWith("/lost")) return null;
      if (path === "/lost-once" || path === "/flaky") {
        return upstream.to(path).length === 1 ? null : { body: "recovered" };
      }
      if (path === "/hang") return new Promise<never>(() => {});
      return { body: `rendered ${path}` };
    });
    proxy = await startProxyProcess({
      ...proxyEnv(api.port, upstream.port),
      VERYFRONT_SERVER_RETRY_DELAY_MS: String(RETRY_DELAY_MS),
    });
  });
  afterAll(async () => {
    await proxy?.stop();
    await upstream?.close();
    await api?.close();
  });

  it("answers 400 to an invalid Host header on every route, and keeps serving", async () => {
    // Depending on its version, Deno refuses some of these before the proxy
    // sees them. The ones with a user, path or query always reach the proxy.
    const hosts = ["", "bad host", "[", `${HOST}:port`, `user@${HOST}`, `${HOST}/a`, `${HOST}?a`];
    for (const host of hosts) {
      for (const path of ["/", "/_proxy/health", `http://${HOST}/_proxy/health`]) {
        const answer = await sendRaw(proxy.port, [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}`,
          "Connection: close",
        ]);
        assertEquals([host, path, answer.status], [host, path, 400]);
      }
    }
    assertEquals((await request(proxy, "/after-bad-hosts")).status, 200);
  });

  it("never logs a rejected Host header", async () => {
    const secret = "private-customer-token-8f3a";
    const host = `${secret}@${HOST}`;
    const answer = await sendRaw(proxy.port, [
      "GET / HTTP/1.1",
      `Host: ${host}`,
      "Connection: close",
    ]);
    assertEquals([answer.status, answer.body], [400, '{"error":"Bad Request"}']);
    // The log names the length, so an operator can still tell rejections apart.
    await proxy.waitForLog(`${host.length} chars`);
    assertEquals(proxy.logs().includes(secret), false);
  });

  it("sends the whole request body again when a lost connection is retried", async () => {
    const answer = await request(proxy, "/flaky", retryable);
    assertEquals([answer.status, answer.body], [200, "recovered"]);
    assertEquals(upstream.to("/flaky").map(({ body }) => body), [retryable.body, retryable.body]);
  });

  it("drops the renderer request when the client leaves, without a retry or an error", async () => {
    const client = new AbortController();
    const answer = request(proxy, "/hang", { signal: client.signal }).catch(() => "left");
    await waitFor(() => upstream.to("/hang").length === 1, { interval: 20 });
    client.abort();
    assertEquals(await answer, "left");
    await waitFor(() => upstream.to("/hang")[0]!.dropped, { interval: 20 });

    // A later request that fails for good has passed every step the abandoned
    // one could still take.
    assertEquals((await request(proxy, "/lost-after-hang", retryable)).status, 502);
    assertEquals(upstream.to("/hang").length, 1);
    assertEquals(proxy.logLines("/hang").filter(({ level }) => level !== "info"), []);
  });

  it("stops retrying when the client leaves during the retry delay", async () => {
    const client = new AbortController();
    const answer = request(proxy, "/lost-abandoned", { ...retryable, signal: client.signal })
      .catch(() => "left");
    await waitFor(() => proxy.logLines("/lost-abandoned").length > 0, { interval: 10 });
    client.abort();
    assertEquals(await answer, "left");

    // This request waits out its own full delay, which started later.
    assertEquals((await request(proxy, "/lost-waited", retryable)).status, 502);
    assertEquals(upstream.to("/lost-waited").length, 2);
    assertEquals(upstream.to("/lost-abandoned").length, 1);
  });

  it("drops a forwarded API request when the client leaves, without an error", async () => {
    const client = new AbortController();
    const answer = request(proxy, "/_vf/api/hang", { signal: client.signal }).catch(() => "left");
    const hanging = () => api.state.forwarded.find(({ url }) => url.endsWith("/hang"));
    await waitFor(() => hanging() !== undefined, { interval: 20 });
    client.abort();
    assertEquals(await answer, "left");
    await waitFor(() => hanging()!.signal.aborted, { interval: 20 });

    assertEquals(JSON.parse((await request(proxy, "/_vf/api/next")).body), { path: "/next" });
    assertEquals(proxy.logLines("API proxy error"), []);
  });

  it("refuses an unsigned routing invalidation itself instead of forwarding it", async () => {
    const path = "/_proxy/internal/routing-invalidation";
    assertEquals((await request(proxy, path, { method: "POST", body: "{}" })).status, 503);
    assertEquals(upstream.to(path), []);
  });
});

describe("proxy service token", () => {
  it("answers a token for another project with a retryable 503, not a sign-in error", async () => {
    const api = startApi();
    const upstream = startUpstream(() => ({ body: "rendered" }));
    api.state.tokenProjectId = "another-project";
    const proxy = await startProxyProcess(proxyEnv(api.port, upstream.port));
    try {
      const answer = await request(proxy, "/_vf/api/projects");
      assertEquals([answer.status, answer.headers.get("retry-after")], [503, "1"]);
      assertEquals(api.state.forwarded, []);
    } finally {
      await proxy.stop();
      await upstream.close();
      await api.close();
    }
  });
});

describe("proxy with an unreachable renderer", () => {
  it("separates a run that never started from a gateway failure, and logs why", async () => {
    const api = startApi();
    const proxy = await startProxyProcess(proxyEnv(api.port, await getFreePort()));
    try {
      const run = await request(proxy, "/api/control-plane/runs/run-1/execute", {
        method: "POST",
        body: "{}",
      });
      assertEquals([run.status, JSON.parse(run.body).code], [503, "RUNTIME_SHUTTING_DOWN"]);

      const page = await request(proxy, "/page", retryable);
      assertEquals([page.status, JSON.parse(page.body).error], [502, "Bad Gateway"]);

      const failures = [
        "503 POST /api/control-plane/runs/run-1/execute",
        "Retryable connection error",
        "502 OPTIONS /page",
      ];
      for (const failure of failures) {
        await proxy.waitForLog(failure);
        const [line] = proxy.logLines(failure);
        assertMatch(JSON.stringify(line), /"causeMessage":"[^"]*connection refused/i);
      }
    } finally {
      await proxy.stop();
      await api.close();
    }
  });
});

/** A renderer whose `/slow` answer waits for `release`. */
function startSlowUpstream() {
  const slow = Promise.withResolvers<void>();
  const upstream = startUpstream(async ({ path }) => {
    if (path === "/slow") await slow.promise;
    return path === "/events"
      ? { contentType: "text/event-stream", body: "data: 1\n\n" }
      : { body: `rendered ${path}` };
  });
  return { ...upstream, release: () => slow.resolve() };
}

describe("proxy shutdown", () => {
  const webSocket = [
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    `Sec-WebSocket-Key: ${btoa("the sample nonce")}`,
  ];

  async function withSlowRequest(
    env: Record<string, string>,
    run: (
      context: {
        proxy: ProxyProcess;
        slow: Promise<{ status: number; body: string }>;
        release(): void;
      },
    ) => Promise<void>,
  ): Promise<void> {
    const api = startApi();
    const upstream = startSlowUpstream();
    const proxy = await startProxyProcess({ ...proxyEnv(api.port, upstream.port), ...env });
    try {
      const slow = sendRaw(proxy.port, get("/slow"));
      await waitFor(() => upstream.to("/slow").length === 1, { interval: 20 });
      await run({ proxy, slow, release: upstream.release });
    } finally {
      upstream.release();
      await proxy.stop();
      await upstream.close();
      await api.close();
    }
  }

  const status = async (proxy: ProxyProcess, path: string, ...headers: string[]) =>
    (await sendRaw(proxy.port, get(path, ...headers))).status;

  it("serves ordinary requests for the grace window, then only finishes what it started", async () => {
    await withSlowRequest(
      { SHUTDOWN_ADMISSION_GRACE_MS: "3000", SHUTDOWN_DRAIN_TIMEOUT_MS: "20000" },
      async ({ proxy, slow, release }) => {
        assertEquals(await status(proxy, "/_proxy/ready"), 200);
        proxy.signal("SIGTERM");
        await waitFor(async () => await status(proxy, "/_proxy/ready") === 503, { interval: 20 });

        // The gateway must leave this replica, so a kept-alive connection closes too.
        const admitted = await sendRaw(proxy.port, ["GET /page HTTP/1.1", `Host: ${HOST}`]);
        assertEquals([admitted.status, admitted.body], [200, "rendered /page"]);
        assertStringIncludes(admitted.head, "connection: close");
        // Streams could outlive the drain, whether the request or the answer shows it.
        assertEquals(await status(proxy, "/page", "Accept: text/event-stream"), 503);
        assertEquals(await status(proxy, "/_ws", ...webSocket), 503);
        assertEquals(await status(proxy, "/events"), 503);
        assertEquals(await status(proxy, "/_proxy/health"), 200);

        await waitFor(async () => await status(proxy, "/page") === 503, {
          timeout: 10_000,
          interval: 50,
        });
        assertEquals(await status(proxy, "/_proxy/health"), 200);
        release();
        const finished = await slow;
        assertEquals([finished.status, finished.body], [200, "rendered /slow"]);
        assertEquals(await proxy.exitCode(), 0);
      },
    );
  });

  it("waits out the grace window even when no request is running", async () => {
    const api = startApi();
    const upstream = startUpstream(({ path }) => ({ body: `rendered ${path}` }));
    const proxy = await startProxyProcess({
      ...proxyEnv(api.port, upstream.port),
      SHUTDOWN_ADMISSION_GRACE_MS: "2000",
    });
    try {
      proxy.signal("SIGTERM");
      await waitFor(async () => await status(proxy, "/_proxy/ready") === 503, { interval: 20 });
      // An idle proxy that skipped the window would have closed by now.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEquals(await status(proxy, "/page"), 200);
      assertEquals(await proxy.exitCode(), 0);
    } finally {
      await proxy.stop();
      await upstream.close();
      await api.close();
    }
  });

  it("gives SIGINT no grace window but still finishes a request by default", async () => {
    await withSlowRequest({}, async ({ proxy, slow, release }) => {
      proxy.signal("SIGINT");
      await waitFor(async () => await status(proxy, "/_proxy/ready") === 503, { interval: 20 });
      assertEquals(await status(proxy, "/page"), 503);
      // Longer than a drain that only polls once.
      await new Promise((resolve) => setTimeout(resolve, 500));
      release();
      assertEquals((await slow).body, "rendered /slow");
      assertEquals(await proxy.exitCode(), 0);
    });
  });
});

describe("proxy tracing", () => {
  it("exports the project it resolved, never one the client names, before it exits", async () => {
    const exported: string[] = [];
    const collector = serveLoopback(async (request) => {
      exported.push(await request.text());
      return new Response();
    });
    const api = startApi();
    const upstream = startUpstream(() => ({ body: "rendered" }));
    const proxy = await startProxyProcess({
      ...proxyEnv(api.port, upstream.port),
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
    });
    try {
      await request(proxy, "/traced", { headers: { "x-project-id": "planted-project" } });
      proxy.signal("SIGINT");
      assertEquals(await proxy.exitCode(), 0);
      assertStringIncludes(
        exported.join(),
        `{"key":"project.id","value":{"stringValue":"${PROJECT_ID}"}}`,
      );
      assertEquals(exported.join().includes("planted-project"), false);
    } finally {
      await proxy.stop();
      await upstream.close();
      await api.close();
      await collector.server.shutdown();
    }
  });
});

describe("proxy routing invalidation", () => {
  async function signInvalidation(body: string) {
    const encoder = new TextEncoder();
    const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const { publicKey, privateKey } = keys as CryptoKeyPair;
    const der = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
    const now = Math.floor(Date.now() / 1000);
    const signed = [
      { alg: "EdDSA", typ: "JWT" },
      {
        iss: "veryfront-api",
        aud: "project",
        sub: "deployment-routing-invalidation",
        project_id: PROJECT_ID,
        platform: "proxy-routing",
        body_sha256: base64urlEncodeBytes(new Uint8Array(digest)),
        iat: now,
        exp: now + 60,
      },
    ].map((part) => base64urlEncode(JSON.stringify(part))).join(".");
    const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(signed));
    return {
      jws: `${signed}.${base64urlEncodeBytes(new Uint8Array(signature))}`,
      publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${
        btoa(String.fromCharCode(...der))
      }\n-----END PUBLIC KEY-----`,
    };
  }

  it("moves a project to its new dedicated server once a signed deployment arrives", async () => {
    const body = JSON.stringify({
      version: 1,
      projectId: PROJECT_ID,
      projectSlug: "project",
      deploymentId: "deployment-1",
      environmentId: ENVIRONMENT_ID,
      environmentName: "production",
      releaseId: RELEASE_ID,
    });
    const { jws, publicKeyPem } = await signInvalidation(body);
    const api = startApi();
    const upstream = startUpstream(() => ({ body: "shared" }));
    const forward = startForwardProxy();
    const redis = startRedis();
    const proxy = await startProxyProcess({
      ...proxyEnv(api.port, upstream.port),
      VERYFRONT_REQUIRE_DEDICATED_ROUTING: "assigned",
      HTTP_PROXY: `http://127.0.0.1:${forward.port}`,
      REDIS_URL: redis.url,
      CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
      VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET: "s".repeat(32),
    }, { entry: "cli/proxy-main.ts" });
    try {
      assertEquals((await request(proxy, "/")).body, "shared");
      api.state.dedicatedHostname = "running.dedicated.test";
      // The earlier answer is cached, so only the invalidation can move it now.
      assertEquals((await request(proxy, "/")).body, "shared");

      const invalidate = (signature: string) =>
        request(proxy, "/_proxy/internal/routing-invalidation", {
          method: "POST",
          body,
          headers: { "x-veryfront-dispatch-jws": signature },
        });
      assertEquals((await invalidate(`${jws.slice(0, -8)}AAAAAAAA`)).status, 401);
      assertEquals((await request(proxy, "/")).body, "shared");

      const accepted = await invalidate(jws);
      assertEquals([accepted.status, JSON.parse(accepted.body)], [
        200,
        { acknowledged: 1, converged: true, recipients: 1 },
      ]);
      assertEquals((await request(proxy, "/")).body, "dedicated");
    } finally {
      await proxy.stop();
      await redis.close();
      await forward.close();
      await upstream.close();
      await api.close();
    }
  });
});

describe("proxy production startup", () => {
  const complete = {
    ...proxyEnv(9, 9),
    NODE_ENV: "production",
    VERYFRONT_PROXY_EXPECTED_REPLICAS: "1",
    VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET: "s".repeat(32),
  };
  const refusals: [string, Record<string, string>, string][] = [
    ["no renderer URL", { VERYFRONT_SERVER_URL: "" }, "VERYFRONT_SERVER_URL is required"],
    [
      "no replica count",
      { VERYFRONT_PROXY_EXPECTED_REPLICAS: "" },
      "VERYFRONT_PROXY_EXPECTED_REPLICAS must be a positive integer",
    ],
    [
      "a short integrity secret",
      { VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET: "s".repeat(31) },
      "must contain at least 32 bytes",
    ],
    ["no Redis", {}, "requires REDIS_URL"],
  ];
  for (const [name, env, reason] of refusals) {
    it(`refuses to start with ${name}`, async () => {
      const outcome = await startProxyProcess({ ...complete, ...env }).then(
        async (proxy) => `started: ${await proxy.stop()}`,
        String,
      );
      assertStringIncludes(outcome, "exited with code 1");
      assertStringIncludes(outcome, reason);
    });
  }
});
