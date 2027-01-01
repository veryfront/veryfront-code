import { assertEquals, assertMatch, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getFreePort } from "../../_helpers/utils.ts";

const namespace = "veryfront-server-2847395106";
const ordinaryHost = `${namespace}.${namespace}.svc.cluster.local`;
const verifiedHost =
  `fw-4og1sx0wpug6bz5f2vb8qruk2geg9nwv786ngf3qgy79ljxqkb.${namespace}.svc.cluster.local`;

/** Which assignment the control plane reports for a project, by its domain. */
const HOSTNAMES: Record<string, string | null> = {
  // Reached through the HTTP forward proxy the test runs, because an assigned
  // server is always addressed on its default port.
  "verified.example.test": ordinaryHost,
  "mismatch.example.test": ordinaryHost,
  "running.example.test": "running.dedicated.test",
  "assigned.example.test": "running.dedicated.test",
  "resetting.example.test": "resetting.dedicated.test",
  // Loopback bypasses the forward proxy, so this connection is refused.
  "refused.example.test": "127.0.0.1",
  "unavailable.example.test": null,
};

const PREVIOUS = `sha256:${"a".repeat(64)}`;
const CURRENT = `sha256:${"b".repeat(64)}`;
const RESETTING = `sha256:${"c".repeat(64)}`;
const PROFILES = new Map([
  ["previous.example.test", PREVIOUS],
  ["current.example.test", CURRENT],
  ["missing.example.test", `sha256:${"d".repeat(64)}`],
  ["offline.example.test", RESETTING],
  ["assigned.example.test", CURRENT],
  ["verified.example.test", CURRENT],
  ["mismatch.example.test", CURRENT],
]);

const PROJECT_ID = "project-1";
/** Only the project claim is read; the proxy leaves verification to the API. */
const SERVICE_TOKEN = `header.${btoa(JSON.stringify({ projectId: PROJECT_ID }))}.signature`;

async function loopbackPort80Refuses(): Promise<boolean> {
  try {
    (await Deno.connect({ hostname: "127.0.0.1", port: 80 })).close();
    return false;
  } catch (error) {
    return error instanceof Deno.errors.ConnectionRefused;
  }
}

function serveLoopback(handler: (request: Request) => Response) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, handler);
  return { server, port: (server.addr as Deno.NetAddr).port };
}

function answerControlPlane(request: Request): Response {
  const url = new URL(request.url);
  if (url.pathname === "/auth/token") {
    return Response.json({ access_token: SERVICE_TOKEN, token_type: "Bearer", expires_in: 3600 });
  }
  if (url.pathname === "/internal/environment-server") {
    const domain = url.searchParams.get("environmentId")!.replace(/^env-/, "");
    if (!(domain in HOSTNAMES)) return Response.json({ server: null, assignment: "none" });
    const hostname = HOSTNAMES[domain];
    const shortId = domain === "verified.example.test" ? "2847395106" : "2847395107";
    return Response.json(
      hostname === null ? { server: null, assignment: "unavailable" } : {
        assignment: "running",
        server: { id: "server-1", short_id: shortId, hostname, status: "running" },
      },
    );
  }
  const lookup = /^\/projects\/-\/proxy-(routing|access)\/([^/]+)$/.exec(url.pathname);
  if (!lookup) return new Response("Not found", { status: 404 });
  const domain = decodeURIComponent(lookup[2]!);
  if (domain.endsWith("-preview")) {
    return Response.json({
      id: PROJECT_ID,
      slug: domain,
      environments: [{
        id: "env-preview",
        name: "preview",
        ...(lookup[1] === "access" ? { protected: domain === "members-preview" } : {}),
      }],
      ...(lookup[1] === "access" ? { users: [{ id: "member" }] } : {}),
    });
  }
  return Response.json({
    id: PROJECT_ID,
    slug: "project",
    environments: [{
      id: `env-${domain}`,
      name: "production",
      domains: [domain],
      active_release_id: "release-1",
      ...(lookup[1] === "routing" && { active_framework_profile_digest: PROFILES.get(domain) }),
      ...(lookup[1] === "access" ? { protected: false } : {}),
    }],
    ...(lookup[1] === "access" ? { users: [] } : {}),
  });
}

/** Accept a connection as an HTTP forward proxy: answer, or drop it unanswered. */
function startForwardProxy() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const seen: string[] = [];
  const done = (async () => {
    for await (const connection of listener) {
      const buffer = new Uint8Array(16_384);
      const length = await connection.read(buffer);
      const target = new TextDecoder().decode(buffer.subarray(0, length ?? 0)).split(" ")[1] ?? "";
      seen.push(target);
      if (!target.includes("resetting")) {
        await connection.write(new TextEncoder().encode(
          "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ndedicated",
        ));
      }
      connection.close();
    }
  })();
  return {
    port: (listener.addr as Deno.NetAddr).port,
    seen,
    async close() {
      listener.close();
      await done;
    },
  };
}

interface RunningProxy {
  sharedRequests: string[];
  dedicatedRequests: string[];
  /** The status line of a WebSocket upgrade, read until the proxy closes the socket. */
  upgrade(domain: string): Promise<string>;
  request(domain: string, init?: RequestInit & { path?: string }): Promise<Response>;
}

async function stderrTail(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stream) {
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2000);
  }
  return (tail + decoder.decode()).slice(-2000);
}

async function waitForProxy(port: number, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/_proxy/ready`, { signal });
      const body = await response.json();
      if (response.ok && body.service === "veryfront-proxy" && body.status === "ready") {
        return !signal.aborted;
      }
    } catch {
      // The port may still be unbound or answering for a different server.
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function startProxy(env: Record<string, string>, nextPort: typeof getFreePort) {
  const deadline = AbortSignal.timeout(60_000);
  for (let attempt = 1;; attempt++) {
    const port = await nextPort();
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-check", "-A", "--unstable-net", "src/proxy/main.ts"],
      env: { ...env, VERYFRONT_PROXY_URL: `http://127.0.0.1:${port}` },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const stderr = stderrTail(child.stderr);
    const exited = new AbortController();
    void child.status.then(() => exited.abort());
    const stop = async () => {
      if (!exited.signal.aborted) child.kill("SIGKILL");
      await child.status;
      return await stderr;
    };

    // A competing listener can accept the probe without ever answering it.
    const signal = AbortSignal.any([deadline, exited.signal]);
    if (await waitForProxy(port, signal)) return { port, stop };

    const tail = await stop();
    const collision = /AddrInUse|EADDRINUSE|address already in use/i.test(tail);
    if (collision && attempt < 3 && !deadline.aborted) continue;
    const reason = deadline.aborted ? "timed out" : `exited with code ${(await child.status).code}`;
    throw new Error(
      `Proxy on port ${port} ${reason} before readiness (attempt ${attempt}):\n${tail}`,
    );
  }
}

async function withProxy(
  mode: string,
  run: (proxy: RunningProxy) => Promise<void>,
  pools?: string,
  nextPort = getFreePort,
) {
  const sharedRequests: string[] = [];
  const api = serveLoopback(answerControlPlane);
  const shared = serveLoopback((request) => {
    sharedRequests.push(new URL(request.url).pathname);
    return new Response("shared");
  });
  const forward = startForwardProxy();
  try {
    const proxy = await startProxy({
      VERYFRONT_PROXY_API_BASE_URL: `http://127.0.0.1:${api.port}`,
      VERYFRONT_API_INTERNAL_URL: `http://127.0.0.1:${api.port}`,
      VERYFRONT_PROXY_API_CLIENT_ID: "client",
      VERYFRONT_PROXY_API_CLIENT_SECRET: "secret",
      VERYFRONT_SERVER_URL: `http://127.0.0.1:${shared.port}`,
      VERYFRONT_REQUIRE_DEDICATED_ROUTING: mode,
      ...(pools && { VERYFRONT_FRAMEWORK_POOLS: pools }),
      HTTP_PROXY: `http://127.0.0.1:${forward.port}`,
      NO_PROXY: "127.0.0.1",
      NODE_ENV: "test",
      CACHE_TYPE: "memory",
      LOG_LEVEL: "error",
    }, nextPort);
    try {
      await run({ sharedRequests, dedicatedRequests: forward.seen, ...proxyClient(proxy.port) });
    } finally {
      await proxy.stop();
    }
  } finally {
    await forward.close();
    await api.server.shutdown();
    await shared.server.shutdown();
  }
}

function proxyClient(port: number) {
  const request: RunningProxy["request"] = async (domain, { path = "/", ...init } = {}) => {
    const client = Deno.createHttpClient({ allowHost: true });
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: { ...init.headers as Record<string, string>, host: domain },
        client,
      });
      const body = await response.text();
      return new Response(body, { status: response.status, headers: response.headers });
    } finally {
      client.close();
    }
  };
  const upgrade: RunningProxy["upgrade"] = async (domain) => {
    const connection = await Deno.connect({ hostname: "127.0.0.1", port });
    const lines = Object.entries({ host: domain, ...webSocketHeaders })
      .map(([name, value]) => `${name}: ${value}`);
    await connection.write(
      new TextEncoder().encode(`GET /_ws HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`),
    );
    const reader = connection.readable.getReader();
    let received = "";
    try {
      // 0x88 opens a close frame. Waiting for the end of the connection instead
      // would last until the proxy gives up on this client's own close frame.
      while (!received.includes("\r\n\r\n\x88")) {
        const { value, done } = await reader.read();
        if (done) break;
        received += String.fromCharCode(...value);
      }
    } finally {
      await reader.cancel();
    }
    return received.split("\r\n")[0]!;
  };
  return { request, upgrade };
}

// Exercise the proxy's idempotent retry with a bounded body. The transport
// can replay a bodyless GET on disconnect before the proxy sees a failure.
const retryRequest = { method: "OPTIONS", body: "x" };

const unavailable = {
  error: "Dedicated Runtime Unavailable",
  code: "DEDICATED_RUNTIME_UNAVAILABLE",
};
/** An upgrade request the proxy refuses is answered as a plain response. */
const webSocketHeaders = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": btoa("the sample nonce"),
};

describe("proxy dedicated routing", () => {
  it("starts on a fresh port when another server takes the first port", async () => {
    const occupied = serveLoopback(() => new Response("busy", { status: 503 }));
    let attempts = 0;
    try {
      await withProxy(
        "",
        async ({ request }) => {
          assertEquals(await (await request("unassigned.example.test")).text(), "shared");
        },
        undefined,
        async () => ++attempts === 1 ? occupied.port : await getFreePort(),
      );
      assertEquals(attempts, 2);
    } finally {
      await occupied.server.shutdown();
    }
  });

  it("reports the proxy bind error after three occupied ports", async () => {
    const occupied = serveLoopback(() => new Response("another server"));
    let attempts = 0;
    try {
      const error = await assertRejects(
        () =>
          withProxy("", () => Promise.reject(new Error("Unexpected readiness")), undefined, () => {
            attempts++;
            return Promise.resolve(occupied.port);
          }),
        Error,
        "exited with code",
      );
      assertMatch(String(error), /AddrInUse|EADDRINUSE|address already in use/i);
      assertEquals(attempts, 3);
    } finally {
      await occupied.server.shutdown();
    }
  });

  it("surfaces unrelated startup errors on the first attempt", async () => {
    const error = await assertRejects(
      () => withProxy("", () => Promise.reject(new Error("Unexpected readiness")), "invalid"),
      Error,
      "Invalid VERYFRONT_FRAMEWORK_POOLS configuration",
    );
    assertMatch(String(error), /before readiness \(attempt 1\)/);
  });

  it("pins an assigned release to its verified Service without a generic fallback", async () => {
    const pools = JSON.stringify([[CURRENT, "http://current.pool.test"]]);
    await withProxy("true", async ({ request, sharedRequests, dedicatedRequests }) => {
      const response = await request("verified.example.test", {
        headers: { "x-framework-profile-digest": PREVIOUS },
        path: "/render?view=1",
      });
      assertEquals([response.status, await response.text()], [200, "dedicated"]);
      assertEquals((await request("mismatch.example.test")).status, 503);
      const refused = await request("mismatch.example.test", {
        path: "/_ws",
        headers: webSocketHeaders,
      });
      assertEquals(refused.status, 503);
      assertEquals(
        (await request("verified.example.test", { ...retryRequest, path: "/resetting" })).status,
        502,
      );
      assertEquals(dedicatedRequests, [
        `http://${verifiedHost}/render?view=1`,
        `http://${verifiedHost}/resetting`,
        `http://${verifiedHost}/resetting`,
      ]);
      assertEquals(sharedRequests, []);
    }, pools);
  });

  it("pins HTTP, retries and WebSocket upgrades to the deployment profile", async () => {
    const seen: string[] = [];
    const renderer = (major: string) =>
      serveLoopback((req) => {
        seen.push(major + new URL(req.url).pathname);
        return new Response(major);
      });
    const previous = renderer("previous");
    const current = renderer("current");
    try {
      const pools = JSON.stringify([
        [PREVIOUS, `http://127.0.0.1:${previous.port}`],
        [CURRENT, `http://127.0.0.1:${current.port}`],
        [RESETTING, "http://resetting.pool.test"],
      ]);
      await withProxy("true", async ({ request, upgrade, sharedRequests, dedicatedRequests }) => {
        const first = await request("previous.example.test", {
          headers: { "x-framework-profile-digest": CURRENT },
        });
        assertEquals([first.status, await first.text()], [200, "previous"]);
        const second = await request("current.example.test");
        assertEquals([second.status, await second.text()], [200, "current"]);
        // The fixture records the bridge handshake, then closes it with ordinary HTTP.
        assertEquals(await upgrade("previous.example.test"), "HTTP/1.1 101 Switching Protocols");
        assertEquals(seen, ["previous/", "current/", "previous/_ws"]);
        for (const host of ["missing.example.test", "assigned.example.test"]) {
          assertEquals((await request(host)).status, 503);
          assertEquals(
            (await request(host, { path: "/_ws", headers: webSocketHeaders })).status,
            503,
          );
        }
        assertEquals((await request("offline.example.test", retryRequest)).status, 502);
        assertEquals(dedicatedRequests, [
          "http://resetting.pool.test/",
          "http://resetting.pool.test/",
        ]);
        assertEquals(sharedRequests, []);
        assertEquals(await (await request("unassigned.example.test")).text(), "shared");
      }, pools);
    } finally {
      await previous.server.shutdown();
      await current.server.shutdown();
    }
  });

  it("serves an assigned project from its server or refuses it", async () => {
    await withProxy("assigned", async ({ request, upgrade, sharedRequests, dedicatedRequests }) => {
      const running = await request("running.example.test");
      assertEquals([running.status, await running.text()], [200, "dedicated"]);

      const missing = await request("unavailable.example.test");
      assertEquals([missing.status, await missing.json()], [503, unavailable]);

      const refusedUpgrade = await request("unavailable.example.test", {
        path: "/_ws",
        headers: webSocketHeaders,
      });
      assertEquals([refusedUpgrade.status, await refusedUpgrade.json()], [503, unavailable]);

      // The request may have been delivered, so this stays a gateway error.
      const reset = await request("resetting.example.test", { method: "POST", body: "x" });
      assertEquals(reset.status, 502);
      await reset.body?.cancel();
      assertEquals(dedicatedRequests, [
        "http://running.dedicated.test/",
        "http://resetting.dedicated.test/",
      ]);

      if (await loopbackPort80Refuses()) {
        const refused = await request("refused.example.test");
        assertEquals([refused.status, await refused.json()], [503, unavailable]);
        const bridged = await upgrade("refused.example.test");
        assertEquals(bridged, "HTTP/1.1 101 Switching Protocols");
      }
      assertEquals(sharedRequests, []);

      const unassigned = await request("unassigned.example.test");
      assertEquals([unassigned.status, await unassigned.text()], [200, "shared"]);
      assertEquals(sharedRequests, ["/"]);
    });
  });

  it("sends a visitor without access to a preview nowhere near the server", async () => {
    await withProxy("false", async ({ sharedRequests, dedicatedRequests, request }) => {
      const refused = await request("members-preview.preview.veryfront.com", {
        redirect: "manual",
      });
      await refused.body?.cancel();
      assertEquals([refused.status, sharedRequests, dedicatedRequests], [302, [], []]);
      const open = await request("open-preview.preview.veryfront.com");
      assertEquals([await open.text(), sharedRequests], ["shared", ["/"]]);
    });
  });

  it("refuses an unavailable server when every request looks up its assignment", async () => {
    await withProxy("true", async ({ request, sharedRequests }) => {
      const missing = await request("unavailable.example.test");
      assertEquals([missing.status, await missing.json()], [503, unavailable]);
      assertEquals(sharedRequests, []);
    });
  });

  it("keeps the shared server as the fallback by default", async () => {
    await withProxy("", async ({ request, sharedRequests }) => {
      const missing = await request("unavailable.example.test");
      assertEquals([missing.status, await missing.text()], [200, "shared"]);
      assertEquals(sharedRequests, ["/"]);
    });
  });
});
