import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { MemoryCache } from "./cache/memory-cache.ts";
import { createProxyErrorResponse } from "./error-response.ts";
import { createProxyHandler, injectContextHeaders } from "./handler.ts";
import { readServiceTokenProjectId } from "./service-token-project.ts";
import { TokenManager } from "./token-manager.ts";
import { createTestServiceToken } from "./_test-service-token.ts";

function base64url(value: string): string {
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const serviceToken = createTestServiceToken;

const SLUG_HOST = "my-project.production.veryfront.com";
const DOMAIN_HOST = "example.com";
const SLUG_CACHE_KEY = JSON.stringify(["production", "project", "my-project"]);
const DOMAIN_CACHE_KEY = JSON.stringify(["production", "domain", DOMAIN_HOST]);

interface Harness {
  handler: ReturnType<typeof createProxyHandler>;
  calls: { token: number; routing: number };
  errors: Array<{ message: string; extra?: Record<string, unknown> }>;
}

async function createHarness(options: {
  cacheKey: string;
  cachedToken: string;
  routedProjectId: string;
  mintedToken: () => string;
  tokenDelayMs?: number;
}): Promise<Harness> {
  const cache = new MemoryCache({ cleanupInterval: 0 });
  await cache.set(options.cacheKey, {
    token: options.cachedToken,
    expiresAt: Date.now() + 3_600_000,
    scope: "production",
  });
  const calls = { token: 0, routing: 0 };
  const errors: Harness["errors"] = [];
  const fakeFetch = (async (input) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/auth/token") {
      calls.token++;
      if (options.tokenDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.tokenDelayMs));
      }
      return Response.json({
        access_token: options.mintedToken(),
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    const isRouting = path.includes("/proxy-routing/");
    if (isRouting) calls.routing++;
    else if (!path.includes("/proxy-access/")) return new Response(null, { status: 404 });
    return Response.json({
      id: options.routedProjectId,
      slug: "my-project",
      name: "My Project",
      environments: [{
        id: "env-1",
        name: "production",
        domains: [DOMAIN_HOST],
        ...(isRouting ? { active_release_id: "rel-1" } : { protected: false }),
      }],
    });
  }) as typeof fetch;
  const handler = createProxyHandler({
    cache,
    metadataFetch: fakeFetch,
    tokenFetch: fakeFetch,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message, _error, extra) => errors.push({ message, extra }),
    },
    config: {
      apiBaseUrl: "https://api.example.test",
      apiClientId: "test-client",
      apiClientSecret: "test-secret",
      previewApiClientId: "test-client",
      previewApiClientSecret: "test-secret",
    },
  });
  return { handler, calls, errors };
}

function request(host: string): Request {
  return new Request(`https://${host}/page`);
}

describe("readServiceTokenProjectId", () => {
  it("reads the claim and rejects malformed tokens", () => {
    assertEquals(readServiceTokenProjectId(serviceToken({ projectId: "p1" })), "p1");
    assertEquals(readServiceTokenProjectId(serviceToken({ sub: "x" })), undefined);
    assertEquals(readServiceTokenProjectId(serviceToken({ projectId: 7 })), undefined);
    assertEquals(readServiceTokenProjectId(serviceToken({ projectId: "" })), undefined);
    assertEquals(readServiceTokenProjectId("opaque-token"), undefined);
    assertEquals(readServiceTokenProjectId("a.%%%.c"), undefined);
    assertEquals(readServiceTokenProjectId(`a.${base64url("[1]")}.c`), undefined);
    assertEquals(readServiceTokenProjectId(`a.${base64url("not json")}.c`), undefined);
  });
});

describe("proxy service token project check", () => {
  it("replaces a cached slug token issued for another project", async () => {
    const stale = serviceToken({ projectId: "old" });
    const fresh = serviceToken({ projectId: "new" });
    const { handler, calls } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => fresh,
    });
    try {
      const req = request(SLUG_HOST);
      const ctx = await handler.processRequest(req);
      assertEquals(ctx.error, undefined);
      assertEquals(ctx.projectId, "new");
      assertEquals(injectContextHeaders(req, ctx).headers.get("x-token"), fresh);
      assertEquals(calls.token, 1);

      const again = await handler.processRequest(request(SLUG_HOST));
      assertEquals(again.token, fresh);
      assertEquals(calls.token, 1, "the replacement must be cached");
    } finally {
      await handler.close();
    }
  });

  it("answers 503 and forwards nothing when the new token is still for another project", async () => {
    const stale = serviceToken({ projectId: "old" }, "cached");
    const { handler, calls, errors } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => serviceToken({ projectId: "old" }, "minted"),
    });
    try {
      const ctx = await handler.processRequest(request(SLUG_HOST));
      assertEquals(ctx.error?.status, 503);
      assertEquals(ctx.token, undefined);
      assertEquals(ctx.projectSlug, undefined);
      assertEquals(calls.token, 1);

      const response = createProxyErrorResponse(ctx.error!);
      assertEquals(response.status, 503);
      assertEquals(response.headers.get("cache-control"), "no-store");
      assertEquals(await response.json(), {
        error: "Proxy service token does not match the routed project; retry",
        status: 503,
      });

      assertEquals(errors.length, 1);
      assertEquals(JSON.stringify(errors).includes("sig-"), false, "tokens must not be logged");
    } finally {
      await handler.close();
    }
  });

  it("answers 503 when the token carries no readable project claim", async () => {
    const { handler, calls } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: "opaque-cached-token",
      routedProjectId: "new",
      mintedToken: () => "opaque-minted-token",
    });
    try {
      const ctx = await handler.processRequest(request(SLUG_HOST));
      assertEquals(ctx.error?.status, 503);
      assertEquals(ctx.token, undefined);
      assertEquals(calls.token, 1);
    } finally {
      await handler.close();
    }
  });

  it("replaces a cached custom-domain token issued for another project", async () => {
    const stale = serviceToken({ projectId: "old" });
    const fresh = serviceToken({ projectId: "new" });
    const { handler, calls } = await createHarness({
      cacheKey: DOMAIN_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => fresh,
    });
    try {
      const req = request(DOMAIN_HOST);
      const ctx = await handler.processRequest(req);
      assertEquals(ctx.error, undefined);
      assertEquals(ctx.projectSlug, "my-project");
      assertEquals(ctx.projectId, "new");
      assertEquals(injectContextHeaders(req, ctx).headers.get("x-token"), fresh);
      assertEquals(calls.token, 1);
    } finally {
      await handler.close();
    }
  });

  it("keeps a cached token that matches the routed project", async () => {
    const current = serviceToken({ projectId: "new" });
    const { handler, calls } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: current,
      routedProjectId: "new",
      mintedToken: () => serviceToken({ projectId: "new" }, "unexpected"),
    });
    try {
      const ctx = await handler.processRequest(request(SLUG_HOST));
      assertEquals(ctx.error, undefined);
      assertEquals(ctx.token, current);
      assertEquals(calls.token, 0);
    } finally {
      await handler.close();
    }
  });

  it("fetches one replacement for concurrent requests that hit the same stale token", async () => {
    const stale = serviceToken({ projectId: "old" });
    let minted = 0;
    const { handler, calls } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => serviceToken({ projectId: "new" }, `minted-${++minted}`),
      tokenDelayMs: 20,
    });
    try {
      const contexts = await Promise.all(
        Array.from({ length: 8 }, () => handler.processRequest(request(SLUG_HOST))),
      );
      for (const ctx of contexts) {
        assertEquals(ctx.error, undefined);
        assertEquals(ctx.token, contexts[0]!.token);
      }
      assertEquals(calls.token, 1);
    } finally {
      await handler.close();
    }
  });

  it("checks the service token used for the API passthrough", async () => {
    const stale = serviceToken({ projectId: "old" });
    const fresh = serviceToken({ projectId: "new" });
    const { handler, calls } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => fresh,
    });
    try {
      assertEquals(await handler.getTokenForApi(request(SLUG_HOST)), fresh);
      assertEquals(calls.token, 1);
    } finally {
      await handler.close();
    }
  });

  it("reports a passthrough service token for another project as unavailable", async () => {
    const stale = serviceToken({ projectId: "old" });
    const { handler } = await createHarness({
      cacheKey: SLUG_CACHE_KEY,
      cachedToken: stale,
      routedProjectId: "new",
      mintedToken: () => serviceToken({ projectId: "old" }, "still-old"),
    });
    try {
      // The page gate already refuses this request, so the passthrough gives its 503.
      assertEquals(await handler.resolveTokenForApi(request(SLUG_HOST)), {
        denied: {
          status: 503,
          message: "Proxy service token does not match the routed project; retry",
        },
      });
      assertEquals(await handler.getTokenForApi(request(SLUG_HOST)), undefined);
    } finally {
      await handler.close();
    }
  });
});

describe("TokenManager.replaceToken", () => {
  it("keeps a cached token that already differs from the rejected one", async () => {
    let fetches = 0;
    const manager = new TokenManager({
      apiBaseUrl: "https://api.example.test",
      apiClientId: "id",
      apiClientSecret: "secret",
      previewApiClientId: "id",
      previewApiClientSecret: "secret",
    }, {
      cache: new MemoryCache({ cleanupInterval: 0 }),
      fetchImpl: (() => {
        fetches++;
        return Promise.resolve(Response.json({
          access_token: `token-${fetches}`,
          token_type: "Bearer",
          expires_in: 3600,
        }));
      }) as typeof fetch,
    });
    try {
      assertEquals(await manager.getToken("production", "my-project"), "token-1");
      assertEquals(
        await manager.replaceToken("production", "my-project", undefined, "token-1"),
        "token-2",
      );
      // A caller that still holds the first token must not drop the second.
      assertEquals(
        await manager.replaceToken("production", "my-project", undefined, "token-1"),
        "token-2",
      );
      assertEquals(fetches, 2);
    } finally {
      await manager.close();
    }
  });
});
