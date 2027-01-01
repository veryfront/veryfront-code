import { ensureTestSchemaValidator } from "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import { createMockServer } from "../../tests/_helpers/utils.ts";
import { createTestServiceToken } from "./_test-service-token.ts";
import { createProxyHandler, injectContextHeaders, type ProxyContext } from "./handler.ts";
import { extractRequestHeaders } from "#veryfront/server/runtime-handler/project-resolution.ts";
import { parseRuntimeAgentRunInvocation } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import { register, reset } from "../extensions/contracts.ts";
import type { AuthProvider, TokenHeader, TokenPayload } from "../extensions/auth/index.ts";

const TEST_SERVICE_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "test");
const STALE_SERVICE_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "stale");
const FRESH_SERVICE_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "fresh");
const PREVIEW_SERVICE_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "preview");
const TEST_JWT_SECRET = "test-jwt-secret-for-proxy-handler-tests";

// Set JWT_SECRET so extractUserIdFromToken can verify tokens
Deno.env.set("JWT_SECRET", TEST_JWT_SECRET);

/**
 * In-memory AuthProvider used by the proxy tests.
 *
 * Implements a minimum surface: HS256 sign/verify via a registered secret,
 * `verifyWithJwks` that dispatches to an in-memory JWKS-URL -> payload map,
 * and a tolerant `decode` that returns `undefined` on malformed input.
 *
 * The fakeness of the tokens is deliberate: they're base64url-encoded JSON
 * with a trivial HMAC stand-in, which keeps the tests fast and independent
 * of `jose`.
 */
interface MockAuthOptions {
  /** Map from jwksUrl -> (token -> payload) for verifyWithJwks. */
  jwksVerifiers?: Map<string, Map<string, TokenPayload>>;
  /** Override the expected HMAC secret for HS256 verify. */
  secret?: string;
}

function base64url(data: string): string {
  return btoa(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(str: string): string {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (str.length % 4)) % 4);
  return atob(padded);
}

async function hmacSha(alg: "HS256" | "HS384", secret: string, data: string): Promise<string> {
  const hashName = alg === "HS256" ? "SHA-256" : "SHA-384";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: hashName },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return base64url(String.fromCharCode(...new Uint8Array(sig)));
}

/**
 * Sign a minimal JWT using HS256/HS384 for tests. Matches the shape produced
 * by `jose` closely enough that the mock AuthProvider's `verify` can round-trip.
 */
export async function signTestJwt(
  payload: Record<string, unknown>,
  alg: "HS256" | "HS384" = "HS256",
  secret: string = TEST_JWT_SECRET,
  kid?: string,
): Promise<string> {
  const header: Record<string, unknown> = { alg, typ: "JWT" };
  if (kid) header.kid = kid;
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + 3600, ...payload };
  const h = base64url(JSON.stringify(header));
  const b = base64url(JSON.stringify(body));
  const sig = await hmacSha(alg, secret, `${h}.${b}`);
  return `${h}.${b}.${sig}`;
}

function encodePem(label: string, der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

function base64urlBytes(bytes: Uint8Array): string {
  return base64url(String.fromCharCode(...bytes));
}

/**
 * Mint a valid, freshly-signed control-plane JWS and export the matching
 * public key PEM. Used to exercise the proxy's cryptographic verification of
 * internal control-plane requests (isVerifiedInternalControlPlaneRequest).
 */
async function mintControlPlaneJws(
  overrides: Partial<{
    body: string;
    iss: string;
    aud: string;
    projectId: string;
    requestMethod: string;
    requestPath: string;
    iat: number;
    exp: number;
  }> = {},
): Promise<{ jws: string; publicKeyPem: string }> {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const der = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  const publicKeyPem = encodePem("PUBLIC KEY", der);

  const now = Math.floor(Date.now() / 1000);
  const body = overrides.body ?? "";
  const requestHash = base64urlBytes(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))),
  );
  const header = { alg: "EdDSA", typ: "JWT" };
  const claims = {
    iss: overrides.iss ?? "veryfront-api",
    aud: overrides.aud ?? "protected-project",
    sub: "control-plane",
    surface: "channels",
    project_id: overrides.projectId ?? "proj-123",
    request_hash: requestHash,
    request_method: overrides.requestMethod ?? "POST",
    request_path: overrides.requestPath ??
      "/api/control-plane/runs/run_1/stream",
    iat: overrides.iat ?? now,
    exp: overrides.exp ?? now + 60,
  };
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(claims));
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await crypto.subtle.sign("Ed25519", keyPair.privateKey, signingInput);
  return {
    publicKeyPem,
    jws: `${encodedHeader}.${encodedPayload}.${base64urlBytes(new Uint8Array(signature))}`,
  };
}

function createSignedPreviewTargetBody(
  branchId = "10000000-1000-4000-8000-100000000006",
  branchName = "feature-branch",
): string {
  return JSON.stringify({
    run: {
      agentServiceId: "veryfront-platform-agent",
      agentId: "assistant-1",
      conversationId: "10000000-1000-4000-8000-100000000001",
      runId: "run_1",
      messageId: "10000000-1000-4000-8000-100000000002",
      inputAnchorMessageId: "10000000-1000-4000-8000-100000000003",
      requestedByUserId: "10000000-1000-4000-8000-100000000004",
      project: {
        projectId: "10000000-1000-4000-8000-100000000005",
        projectSlug: "protected-project",
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: branchId,
      },
    },
    agentSource: { type: "branch", branch: branchName },
  });
}

function createSignedDefaultBranchTargetBody(branchName = "trunk"): string {
  return JSON.stringify({
    run: {
      agentServiceId: "veryfront-platform-agent",
      agentId: "assistant-1",
      conversationId: "10000000-1000-4000-8000-100000000001",
      runId: "run_1",
      messageId: "10000000-1000-4000-8000-100000000002",
      inputAnchorMessageId: "10000000-1000-4000-8000-100000000003",
      requestedByUserId: "10000000-1000-4000-8000-100000000004",
      project: {
        projectId: "10000000-1000-4000-8000-100000000005",
        projectSlug: "protected-project",
      },
    },
    agentSource: { type: "branch", branch: branchName },
  });
}

function createMockAuthProvider(options: MockAuthOptions = {}): AuthProvider {
  const secret = options.secret ?? TEST_JWT_SECRET;
  const jwksVerifiers = options.jwksVerifiers ?? new Map();

  return {
    sign(payload: TokenPayload): Promise<string> {
      return signTestJwt(payload as Record<string, unknown>, "HS256", secret);
    },
    async verify(token: string, opts): Promise<TokenPayload> {
      const parts = token.split(".");
      if (parts.length !== 3) throw new Error("Malformed token");
      const header = JSON.parse(base64urlDecode(parts[0]!)) as { alg?: string };
      const body = JSON.parse(base64urlDecode(parts[1]!)) as TokenPayload;
      const alg = header.alg ?? "";
      const allowed = opts?.algorithms ?? ["HS256"];
      if (!allowed.includes(alg)) throw new Error(`Unexpected alg: ${alg}`);

      // Attempt to verify against the env secret as well as the configured
      // one. When the handler calls verify() during tests that deleted
      // JWT_SECRET, we must still reject on mismatch.
      const envSecret = Deno.env.get("JWT_SECRET");
      const expected = await hmacSha(
        alg as "HS256" | "HS384",
        envSecret ?? secret,
        `${parts[0]}.${parts[1]}`,
      );
      if (parts[2] !== expected) throw new Error("Invalid signature");

      if (typeof body.exp === "number" && body.exp < Math.floor(Date.now() / 1000)) {
        throw new Error("Token expired");
      }
      return body;
    },
    async verifyWithJwks(token, jwksUrl): Promise<TokenPayload> {
      const forUrl = jwksVerifiers.get(jwksUrl);
      if (!forUrl) throw new Error(`No JWKS registered for ${jwksUrl}`);
      const payload = forUrl.get(token);
      if (!payload) throw new Error("Token not recognized by JWKS");
      return payload;
    },
    verifyWithPublicKey(): Promise<TokenPayload> {
      return Promise.reject(new Error("Public key verification not configured"));
    },
    decode(token: string): TokenHeader | undefined {
      const parts = token.split(".");
      if (parts.length !== 3) return undefined;
      try {
        return JSON.parse(base64urlDecode(parts[0]!)) as TokenHeader;
      } catch {
        return undefined;
      }
    },
  };
}

function createTokenResponse(): Response {
  return Response.json({
    access_token: TEST_SERVICE_TOKEN,
    token_type: "Bearer",
    expires_in: 3600,
  });
}

function createNotFoundResponse(): Response {
  return new Response("Not found", { status: 404 });
}

function createHandler(
  port: number,
  apiBasePath = "",
  logger?: Parameters<typeof createProxyHandler>[0]["logger"],
  requireProfileRouting = false,
) {
  return createProxyHandler({
    requireProfileRouting,
    config: {
      apiBaseUrl: `http://127.0.0.1:${port}${apiBasePath}`,
      apiClientId: "test-client",
      apiClientSecret: "test-secret",
      previewApiClientId: "test-client",
      previewApiClientSecret: "test-secret",
    },
    logger,
  });
}

function createRecordingLogger() {
  const entries: Array<{
    level: "debug" | "info" | "warn" | "error";
    message: string;
    extra?: Record<string, unknown>;
  }> = [];

  return {
    entries,
    logger: {
      debug(message: string, extra?: Record<string, unknown>) {
        entries.push({ level: "debug", message, extra });
      },
      info(message: string, extra?: Record<string, unknown>) {
        entries.push({ level: "info", message, extra });
      },
      warn(message: string, extra?: Record<string, unknown>) {
        entries.push({ level: "warn", message, extra });
      },
      error(message: string, _error?: unknown, extra?: Record<string, unknown>) {
        entries.push({ level: "error", message, extra });
      },
    },
  };
}

/** Per-test JWKS store so tests can register RS256 tokens by URL. */
const jwksVerifiers = new Map<string, Map<string, TokenPayload>>();

function registerRs256Token(jwksUrl: string, token: string, payload: TokenPayload): void {
  let byToken = jwksVerifiers.get(jwksUrl);
  if (!byToken) {
    byToken = new Map();
    jwksVerifiers.set(jwksUrl, byToken);
  }
  byToken.set(token, payload);
}

function forgeRs256Token(kid: string, userId: string): string {
  const header = base64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
  const body = base64url(JSON.stringify({
    userId,
    sub: userId,
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));
  // Signature intentionally opaque — the mock verifier looks up (url, token)
  // pairs, so the bytes here just need to be unique per token.
  const sig = base64url(`sig-${kid}-${userId}-${Math.random()}`);
  return `${header}.${body}.${sig}`;
}

beforeEach(() => {
  reset();
  jwksVerifiers.clear();
  register<AuthProvider>("AuthProvider", createMockAuthProvider({ jwksVerifiers }));
});

afterEach(() => {
  reset();
});

describe("Proxy Handler", () => {
  it("rejects invalid routing cache configuration at construction", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_ROUTING_CACHE_MAX_ENTRIES");
    Deno.env.set("VERYFRONT_PROXY_ROUTING_CACHE_MAX_ENTRIES", "10001");
    try {
      assertThrows(
        () =>
          createProxyHandler({
            config: {
              apiBaseUrl: "https://api.example.com",
              apiClientId: "",
              apiClientSecret: "",
              previewApiClientId: "",
              previewApiClientSecret: "",
            },
          }),
        RangeError,
        "cannot exceed 10000",
      );
    } finally {
      if (previous === undefined) {
        Deno.env.delete("VERYFRONT_PROXY_ROUTING_CACHE_MAX_ENTRIES");
      } else {
        Deno.env.set("VERYFRONT_PROXY_ROUTING_CACHE_MAX_ENTRIES", previous);
      }
    }
  });

  it("uses a pre-parsed request URL when provided", async () => {
    const handler = createProxyHandler({
      config: {
        apiBaseUrl: "http://127.0.0.1:9",
        apiClientId: "",
        apiClientSecret: "",
        previewApiClientId: "",
        previewApiClientSecret: "",
      },
    });
    const req = new Request("http://test-project.preview.veryfront.com/blog", {
      headers: { host: "test-project.preview.veryfront.com" },
    });
    const url = new URL(req.url);
    const originalUrl = globalThis.URL;

    try {
      Object.defineProperty(globalThis, "URL", {
        configurable: true,
        value: class URLShouldNotBeCalled {
          constructor() {
            throw new Error("processRequest reparsed req.url");
          }
        },
      });

      const ctx = await handler.processRequest(req, { url });

      assertEquals(ctx.host, "test-project.preview.veryfront.com");
      assertEquals(ctx.error?.status, 502);
    } finally {
      Object.defineProperty(globalThis, "URL", {
        configurable: true,
        value: originalUrl,
      });
      await handler.close();
    }
  });

  it("resolves an overflow preview through project access and its own branch", async () => {
    const projectId = "10000000-1000-4000-8000-100000000001";
    const branchId = "10000000-1000-4000-8000-100000000002";
    const slug = "p".repeat(51);
    const name = "b".repeat(46);
    const host = "vfp---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq.preview.veryfront.org";
    let owner = projectId;
    let protectedPreview = false;
    let reads = 0;
    const { server, port } = createMockServer((req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/auth/token") {
        return Response.json({
          access_token: createTestServiceToken({ projectId }, "preview"),
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (pathname === `/projects/${projectId}/branches/${branchId}`) {
        reads++;
        return Response.json({ id: branchId, project_id: owner, name, status: "active" });
      }
      if (pathname.endsWith("/" + projectId)) {
        return Response.json({
          id: projectId,
          slug,
          environments: [{ id: "env-1", name: "preview", protected: protectedPreview }],
        });
      }
      return createNotFoundResponse();
    });
    const handler = createHandler(port);
    try {
      const req = new Request(`https://${host}/`, { headers: { host } });
      const ctx = await handler.processRequest(req);
      assertEquals(ctx.error, undefined);
      assertEquals(ctx.projectSlug, slug);
      assertEquals(
        injectContextHeaders(req, ctx).headers.get("x-branch-preview"),
        `${branchId}:${name}`,
      );
      assertEquals(ctx.parsedDomain.branch, name);
      assertEquals(ctx.contentSourceId, `preview-${name}`);
      owner = branchId;
      assertEquals((await handler.processRequest(req)).error?.status, 404);
      protectedPreview = true;
      assertEquals((await handler.processRequest(req)).error?.status, 302);
      assertEquals(reads, 2);
    } finally {
      await handler.close();
      await server.shutdown();
    }
  });

  it("keeps a release and profile together through upgrade, rollback and access drift", async () => {
    const previous = `sha256:${"a".repeat(64)}`;
    const current = `sha256:${"b".repeat(64)}`;
    const project = { id: "proj-123", slug: "my-project" };
    const env = { id: "env-1", name: "production", domains: ["example.com"] };
    let digest = previous;
    let accessDrift = false;
    let missingRouting = false;
    const { server, port } = createMockServer((req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/auth/token") return createTokenResponse();
      const routing = pathname.startsWith("/projects/-/proxy-routing/");
      const access = pathname.startsWith("/projects/-/proxy-access/");
      if (routing && missingRouting) return createNotFoundResponse();
      return Response.json({
        ...project,
        environments: [{
          ...env,
          id: access && accessDrift ? "env-other" : env.id,
          protected: false,
          active_release_id: digest === previous ? "rel-1" : "rel-2",
          ...(routing && { active_framework_profile_digest: digest }),
        }],
      });
    });
    const handler = createHandler(port, "", undefined, true);
    const unconfigured = createHandler(port);
    try {
      assertEquals(
        (await unconfigured.processRequest(new Request("https://example.com/"))).error?.status,
        503,
      );
      const request = (host: string) =>
        handler.processRequest(new Request(`https://${host}/`, { headers: { host } }));
      for (const profile of [previous, current, previous]) {
        digest = profile;
        handler.invalidateRoutingLookup({ projectId: project.id, projectSlug: project.slug });
        for (const host of ["example.com", "my-project.production.veryfront.org", "example.com"]) {
          const ctx = await request(host);
          assertEquals(ctx.error, undefined);
          assertEquals(ctx.releaseId, profile === previous ? "rel-1" : "rel-2");
          assertEquals(ctx.frameworkProfileDigest, profile);
        }
      }
      accessDrift = true;
      assertEquals((await request("example.com")).error?.status, 503);
      accessDrift = false;
      missingRouting = true;
      assertEquals((await request("example.com")).error?.status, 503);
    } finally {
      await unconfigured.close();
      await handler.close();
      await server.shutdown();
    }
  });

  describe("historical environment name collisions", () => {
    const staging = { id: "env-1", name: "staging", active_release_id: "rel-1", protected: true };
    const publicPreview = {
      id: "env-2",
      name: "preview",
      protected: false,
      domains: ["example.com"],
    };
    const protectedPreview = { id: "env-3", name: "PREVIEW", protected: true };
    const siblings = [publicPreview, protectedPreview];
    function request(host: string) {
      return new Request(`https://${host}/robots.txt`, { headers: { host } });
    }

    it("keeps a unique target protected and checks the requested name on cache hits", async () => {
      let routingReads = 0;
      let protection = true;
      const { entries, logger } = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        const project = { id: "proj-123", slug: "my-project" };
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingReads++;
          const target = {
            ...staging,
            active_release_id: protection ? null : staging.active_release_id,
          };
          return Response.json({ ...project, environments: [target, ...siblings] });
        }
        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            ...project,
            environments: [...siblings, { ...staging, protected: protection }].reverse(),
          });
        }
        return createNotFoundResponse();
      });
      const handler = createHandler(port, "", logger);
      try {
        const host = "my-project.staging.veryfront.org";
        assertEquals((await handler.processRequest(request(host))).error?.status, 302);
        protection = false;
        const routed = await handler.processRequest(request(host));
        assertEquals(routed.error, undefined);
        assertEquals(routed.environmentId, staging.id);
        assertEquals(routed.releaseId, staging.active_release_id);
        const ambiguous = await handler.processRequest(request("my-project.preview.veryfront.org"));
        assertEquals(ambiguous.error?.status, 502);
        assertEquals(routingReads, 2);
        const entry = entries.find((entry) =>
          entry.message === "Proxy metadata lookup failed closed"
        );
        assertEquals(entry?.extra?.validationField, "environment name");
        assertEquals(entry?.extra?.lookupType, "routing");
        assertEquals(entry?.extra?.upstreamStatus, 200);
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });

    it("confirms by ID and recovers on the next request after a name collision is fixed", async () => {
      const target = { ...protectedPreview, active_release_id: "rel-2" };
      let environments = [{ ...publicPreview, active_release_id: "rel-1" }, target];
      let routingReads = 0;
      const project = { id: "proj-123", slug: "my-project" };
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingReads++;
          return Response.json({ ...project, environments });
        }
        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({ ...project, environments });
        }
        return createNotFoundResponse();
      });
      const handler = createHandler(port);
      try {
        await handler.invalidateAndConfirmRoutingLookup({
          projectId: project.id,
          projectSlug: project.slug,
          deploymentId: "deployment-2",
          environmentId: target.id,
          environmentName: target.name,
          releaseId: target.active_release_id,
        });
        const host = "my-project.preview.veryfront.org";
        assertEquals((await handler.processRequest(request(host))).error?.status, 502);
        assertEquals(routingReads, 1);
        environments = [target];
        assertEquals((await handler.processRequest(request(host))).error?.status, 302);
        assertEquals(routingReads, 2);
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });

    it("requires explicit protection on a unique full-project target with sibling collisions", async () => {
      let protection: boolean | undefined;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/")) return createNotFoundResponse();
        return Response.json({
          id: "proj-123",
          slug: "my-project",
          environments: [...siblings, { ...staging, protected: protection }],
        });
      });
      const handler = createHandler(port);
      try {
        const host = "my-project.staging.veryfront.org";
        assertEquals((await handler.processRequest(request(host))).error?.status, 502);
        protection = true;
        assertEquals((await handler.processRequest(request(host))).error?.status, 302);
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });

    it("rejects ambiguous fresh access and full-project rows in either order", async () => {
      let fallback = false;
      let rows = siblings;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        const project = { id: "proj-123", slug: "my-project" };
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          return Response.json({ ...project, environments: [publicPreview] });
        }
        if (fallback && pathname.startsWith("/projects/-/proxy-access/")) {
          return createNotFoundResponse();
        }
        return Response.json({ ...project, environments: rows });
      });
      const handler = createHandler(port);
      try {
        for (fallback of [false, true]) {
          for (rows of [siblings, [...siblings].reverse()]) {
            for (const host of ["my-project.preview.veryfront.org", "example.com"]) {
              const ctx = await handler.processRequest(request(host));
              assertEquals(ctx.error?.status, 502);
            }
          }
        }
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });
  });

  describe("processRequest with custom domains", () => {
    it("resolves project slug for custom domain via domain lookup", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/")) return createNotFoundResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://example.com/page", {
          headers: { host: "example.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.error, undefined);
        assertEquals(ctx.token, TEST_SERVICE_TOKEN);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("takes projectId from the domain lookup, never from client headers or query params", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/")) return createNotFoundResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://example.com/page?vf_project_id=proj-attacker", {
          headers: { host: "example.com", "x-project-id": "proj-attacker" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectId, "proj-123");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("fails closed when routing metadata has an operational failure", async () => {
      const { entries, logger } = createRecordingLogger();
      let fullProjectLookups = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          return new Response("Unavailable", { status: 503 });
        }
        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port, "", logger);
        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error?.status, 502);
        assertEquals(ctx.error?.message, "Proxy routing metadata request was rejected");
        assertEquals(fullProjectLookups, 0);

        const failedClosed = entries.find((entry) =>
          entry.message === "Proxy metadata lookup failed closed"
        );
        assertEquals(failedClosed?.level, "error");
        assertEquals(failedClosed?.extra?.upstreamStatus, 503);
        assertEquals(failedClosed?.extra?.upstreamBodySnippet, undefined);
        assertEquals(JSON.stringify(failedClosed).includes("Unavailable"), false);
        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("logs the rejected metadata field without response values", async () => {
      const { entries, logger } = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          return Response.json({
            id: "proj-123",
            slug: "private/value",
            environments: [],
          });
        }
        return createNotFoundResponse();
      });
      const handler = createHandler(port, "", logger);
      try {
        const ctx = await handler.processRequest(
          new Request("http://example.com/page", { headers: { host: "example.com" } }),
        );
        assertEquals(ctx.error?.status, 502);
        const entry = entries.find((entry) =>
          entry.message === "Proxy metadata lookup failed closed"
        );
        assertEquals(entry?.extra?.validationField, "project slug");
        assertEquals(entry?.extra?.upstreamStatus, 200);
        assertEquals(JSON.stringify(entry).includes("private/value"), false);
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });

    it("fails closed when access metadata omits its protection decision", async () => {
      let fullProjectLookups = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }
        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
            }],
          });
        }
        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          return createNotFoundResponse();
        }
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error?.status, 502);
        assertEquals(ctx.error?.message, "Proxy access metadata returned an invalid response");
        assertEquals(fullProjectLookups, 0);
        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("caches custom domain routing metadata but fetches access metadata on each request", async () => {
      let routingLookups = 0;
      let accessLookups = 0;
      let fullProjectLookups = 0;
      let activeReleaseId = "rel-123";
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: activeReleaseId,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          accessLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              protected: false,
            }],
          });
        }

        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const req = () =>
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          });

        const first = await handler.processRequest(req());
        const second = await handler.processRequest(req());

        activeReleaseId = "rel-456";
        await handler.invalidateAndConfirmRoutingLookup({
          projectId: "proj-123",
          projectSlug: "my-project",
          deploymentId: "deployment-456",
          environmentId: "env-1",
          environmentName: "production",
          releaseId: activeReleaseId,
        });
        const third = await handler.processRequest(req());

        assertEquals(first.error, undefined);
        assertEquals(first.environmentProtected, false);
        assertEquals(second.environmentProtected, false);
        assertEquals(third.environmentProtected, false);
        assertEquals(second.error, undefined);
        assertEquals(third.error, undefined);
        assertEquals(first.projectSlug, "my-project");
        assertEquals(second.projectSlug, "my-project");
        assertEquals(third.releaseId, "rel-456");
        assertEquals(routingLookups, 3);
        assertEquals(accessLookups, 3);
        assertEquals(fullProjectLookups, 0);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("refreshes cached routing metadata without an active release", async () => {
      let routingLookups = 0;
      let activeReleaseId: string | null = null;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: activeReleaseId,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "staging",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const req = () =>
          new Request("http://my-project.staging.veryfront.com/page", {
            headers: { host: "my-project.staging.veryfront.com" },
          });

        const beforeActivation = await handler.processRequest(req());
        activeReleaseId = "rel-456";
        const afterActivation = await handler.processRequest(req());

        assertEquals(beforeActivation.error?.status, 404);
        assertEquals(
          beforeActivation.error?.message,
          "No active release found",
          "the release-not-found branch must keep its distinguishing message",
        );
        assertEquals(
          beforeActivation.error?.slug,
          "release-not-found",
          "the slug is what selects the branded HTML 404 page in error-response.ts",
        );
        assertEquals(
          beforeActivation.projectId,
          "proj-123",
          "a resolved project keeps its id on errors so the trace stays searchable",
        );
        assertEquals(afterActivation.error, undefined);
        assertEquals(afterActivation.releaseId, "rel-456");
        assertEquals(afterActivation.environmentId, "env-1");
        assertEquals(afterActivation.environmentName, "staging");
        assertEquals(routingLookups, 2);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("single-flights refreshes after an in-flight result without an active release", async () => {
      let routingLookups = 0;
      let activeReleaseId: string | null = null;
      let releaseFirstLookup!: () => void;
      let markFirstLookupStarted!: () => void;
      let markLookupsJoined!: () => void;
      let joinedLookups = 0;
      const firstLookupStarted = new Promise<void>((resolve) => {
        markFirstLookupStarted = resolve;
      });
      const lookupsJoined = new Promise<void>((resolve) => {
        markLookupsJoined = resolve;
      });
      const firstLookupRelease = new Promise<void>((resolve) => {
        releaseFirstLookup = resolve;
      });
      const { logger } = createRecordingLogger();
      const recordDebug = logger.debug;
      logger.debug = (message, extra) => {
        recordDebug(message, extra);
        if (message === "Proxy routing metadata lookup joined in-flight request") {
          joinedLookups++;
          if (joinedLookups === 2) markLookupsJoined();
        }
      };

      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          const releaseIdAtLookupStart = activeReleaseId;
          if (routingLookups === 1) {
            markFirstLookupStarted();
            await firstLookupRelease;
          }
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: releaseIdAtLookupStart,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "staging",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port, "", logger);
        const req = () =>
          new Request("http://my-project.staging.veryfront.com/page", {
            headers: { host: "my-project.staging.veryfront.com" },
          });

        const beforeActivation = handler.processRequest(req());
        await firstLookupStarted;
        activeReleaseId = "rel-456";
        const afterActivationA = handler.processRequest(req());
        const afterActivationB = handler.processRequest(req());
        await lookupsJoined;
        releaseFirstLookup();

        assertEquals((await beforeActivation).error?.status, 404);
        const [afterActivationResultA, afterActivationResultB] = await Promise.all([
          afterActivationA,
          afterActivationB,
        ]);
        assertEquals(afterActivationResultA.error, undefined);
        assertEquals(afterActivationResultA.releaseId, "rel-456");
        assertEquals(afterActivationResultB.error, undefined);
        assertEquals(afterActivationResultB.releaseId, "rel-456");

        const cachedResult = await handler.processRequest(req());
        assertEquals(cachedResult.error, undefined);
        assertEquals(cachedResult.releaseId, "rel-456");
        assertEquals(routingLookups, 2);

        await handler.close();
      } finally {
        releaseFirstLookup();
        await server.shutdown();
      }
    });

    it("bounds an in-flight refresh when no release becomes active", async () => {
      let routingLookups = 0;
      let releaseFirstLookup!: () => void;
      let markFirstLookupStarted!: () => void;
      let markLookupsJoined!: () => void;
      let joinedLookups = 0;
      const firstLookupStarted = new Promise<void>((resolve) => {
        markFirstLookupStarted = resolve;
      });
      const lookupsJoined = new Promise<void>((resolve) => {
        markLookupsJoined = resolve;
      });
      const firstLookupRelease = new Promise<void>((resolve) => {
        releaseFirstLookup = resolve;
      });
      const { logger } = createRecordingLogger();
      const recordDebug = logger.debug;
      logger.debug = (message, extra) => {
        recordDebug(message, extra);
        if (message === "Proxy routing metadata lookup joined in-flight request") {
          joinedLookups++;
          if (joinedLookups === 2) markLookupsJoined();
        }
      };

      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          if (routingLookups === 1) {
            markFirstLookupStarted();
            await firstLookupRelease;
          }
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: null,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "staging",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port, "", logger);
        const req = () =>
          new Request("http://my-project.staging.veryfront.com/page", {
            headers: { host: "my-project.staging.veryfront.com" },
          });

        const first = handler.processRequest(req());
        await firstLookupStarted;
        const second = handler.processRequest(req());
        const third = handler.processRequest(req());
        await lookupsJoined;
        releaseFirstLookup();

        const results = await Promise.all([first, second, third]);
        assertEquals(results.map((result) => result.error?.status), [404, 404, 404]);
        assertEquals(routingLookups, 2);

        await handler.close();
      } finally {
        releaseFirstLookup();
        await server.shutdown();
      }
    });

    it("detaches an aborted caller without cancelling its shared routing lookup", async () => {
      let routingLookups = 0;
      let releaseLookup!: () => void;
      let markLookupStarted!: () => void;
      let markLookupJoined!: () => void;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      const lookupJoined = new Promise<void>((resolve) => {
        markLookupJoined = resolve;
      });
      const lookupRelease = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      const { logger } = createRecordingLogger();
      const recordDebug = logger.debug;
      logger.debug = (message, extra) => {
        recordDebug(message, extra);
        if (message === "Proxy routing metadata lookup joined in-flight request") {
          markLookupJoined();
        }
      };

      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          markLookupStarted();
          await lookupRelease;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: null,
            }],
          });
        }
        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "staging",
              protected: false,
            }],
          });
        }
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port, "", logger);
        const url = "http://my-project.staging.veryfront.com/page";
        const headers = { host: "my-project.staging.veryfront.com" };
        const owner = handler.processRequest(new Request(url, { headers }));
        await lookupStarted;

        const controller = new AbortController();
        const joined = handler.processRequest(
          new Request(url, { headers, signal: controller.signal }),
        );
        await lookupJoined;
        controller.abort(new Error("joined request aborted"));

        const error = await assertRejects(
          () => joined,
          Error,
          "joined request aborted",
        );
        assertEquals(error, controller.signal.reason);
        assertEquals(routingLookups, 1);

        releaseLookup();
        assertEquals((await owner).error?.status, 404);
        assertEquals(routingLookups, 1);
        await handler.close();
      } finally {
        releaseLookup();
        await server.shutdown();
      }
    });

    it("refreshes for a caller arriving after activation during an incomplete refresh", async () => {
      let routingLookups = 0;
      let activeReleaseId: string | null = null;
      let releaseIncompleteRefresh!: () => void;
      let markIncompleteRefreshStarted!: () => void;
      let markLookupJoined!: () => void;
      const incompleteRefreshStarted = new Promise<void>((resolve) => {
        markIncompleteRefreshStarted = resolve;
      });
      const lookupJoined = new Promise<void>((resolve) => {
        markLookupJoined = resolve;
      });
      const incompleteRefreshRelease = new Promise<void>((resolve) => {
        releaseIncompleteRefresh = resolve;
      });
      const { logger } = createRecordingLogger();
      const recordDebug = logger.debug;
      logger.debug = (message, extra) => {
        recordDebug(message, extra);
        if (message === "Proxy routing metadata lookup joined in-flight request") {
          markLookupJoined();
        }
      };

      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          const releaseIdAtLookupStart = activeReleaseId;
          if (routingLookups === 2) {
            markIncompleteRefreshStarted();
            await incompleteRefreshRelease;
          }
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: releaseIdAtLookupStart,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "staging",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port, "", logger);
        const req = () =>
          new Request("http://my-project.staging.veryfront.com/page", {
            headers: { host: "my-project.staging.veryfront.com" },
          });

        assertEquals((await handler.processRequest(req())).error?.status, 404);

        const beforeActivation = handler.processRequest(req());
        await incompleteRefreshStarted;
        activeReleaseId = "rel-456";
        const afterActivation = handler.processRequest(req());
        await lookupJoined;
        releaseIncompleteRefresh();

        assertEquals((await beforeActivation).error?.status, 404);
        const afterActivationResult = await afterActivation;
        assertEquals(afterActivationResult.error, undefined);
        assertEquals(afterActivationResult.releaseId, "rel-456");
        assertEquals(routingLookups, 3);

        await handler.close();
      } finally {
        releaseIncompleteRefresh();
        await server.shutdown();
      }
    });

    it("invalidates routing metadata only for the targeted project", async () => {
      const routingLookups = new Map<string, number>();
      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          const { custom_domain: tokenDomain } = await req.json();
          return Response.json({
            access_token: createTestServiceToken({
              projectId: tokenDomain === "alpha.example.com" ? "proj-alpha" : "proj-beta",
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        const routingPrefix = "/projects/-/proxy-routing/";
        const accessPrefix = "/projects/-/proxy-access/";
        const lookupKey = decodeURIComponent(
          pathname.slice(
            pathname.startsWith(routingPrefix) ? routingPrefix.length : accessPrefix.length,
          ),
        );
        const isAlpha = lookupKey === "alpha.example.com";
        const projectId = isAlpha ? "proj-alpha" : "proj-beta";
        const projectSlug = isAlpha ? "alpha" : "beta";
        const domain = isAlpha ? "alpha.example.com" : "beta.example.com";

        if (pathname.startsWith(routingPrefix)) {
          routingLookups.set(lookupKey, (routingLookups.get(lookupKey) ?? 0) + 1);
          return Response.json({
            id: projectId,
            slug: projectSlug,
            name: projectSlug,
            environments: [{
              id: `env-${projectSlug}`,
              name: "production",
              domains: [domain],
              active_release_id: `rel-${projectSlug}`,
            }],
          });
        }

        if (pathname.startsWith(accessPrefix)) {
          return Response.json({
            id: projectId,
            slug: projectSlug,
            environments: [{
              id: `env-${projectSlug}`,
              name: "production",
              domains: [domain],
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const request = (host: string) =>
          new Request(`http://${host}/page`, {
            headers: { host },
          });

        await handler.processRequest(request("alpha.example.com"));
        await handler.processRequest(request("beta.example.com"));

        handler.invalidateRoutingLookup({
          projectId: "proj-alpha",
          projectSlug: "alpha",
          environmentId: "env-alpha",
          releaseId: "rel-alpha-next",
        });

        await handler.processRequest(request("alpha.example.com"));
        await handler.processRequest(request("beta.example.com"));

        assertEquals(routingLookups.get("alpha.example.com"), 2);
        assertEquals(routingLookups.get("beta.example.com"), 1);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("retries a routing lookup invalidated before its stale response completes", async () => {
      let routingLookups = 0;
      let releaseFirstLookup!: () => void;
      let markFirstLookupStarted!: () => void;
      const firstLookupStarted = new Promise<void>((resolve) => {
        markFirstLookupStarted = resolve;
      });
      const firstLookupRelease = new Promise<void>((resolve) => {
        releaseFirstLookup = resolve;
      });

      const { server, port } = createMockServer(async (req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          const currentLookup = routingLookups;
          if (currentLookup === 1) {
            markFirstLookupStarted();
            await firstLookupRelease;
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: currentLookup === 1 ? "rel-stale" : "rel-current",
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const req = new Request("http://example.com/page", {
          headers: { host: "example.com" },
        });
        const request = handler.processRequest(req);

        await firstLookupStarted;
        handler.invalidateRoutingLookup({
          projectId: "proj-123",
          projectSlug: "my-project",
          environmentId: "env-1",
          releaseId: "rel-current",
        });
        handler.invalidateRoutingLookup({
          projectId: "proj-123",
          projectSlug: "my-project",
          environmentId: "env-1",
          releaseId: "rel-current",
        });
        releaseFirstLookup();

        const result = await request;

        assertEquals(result.error, undefined);
        assertEquals(result.releaseId, "rel-current");
        assertEquals(routingLookups, 2);

        await handler.close();
      } finally {
        releaseFirstLookup?.();
        await server.shutdown();
      }
    });

    it("returns a retryable error instead of stale routing when every lookup is invalidated", async () => {
      let routingLookups = 0;
      let invalidateRouting: (() => void) | undefined;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          invalidateRouting?.();
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: `rel-stale-${routingLookups}`,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        invalidateRouting = () => {
          handler.invalidateRoutingLookup({
            projectId: "proj-123",
            projectSlug: "my-project",
            environmentId: "env-1",
            releaseId: "rel-current",
          });
        };

        const result = await handler.processRequest(
          new Request("http://example.com/page", { headers: { host: "example.com" } }),
        );

        assertEquals(result.error?.status, 503);
        assertEquals(result.error?.message, "Project routing changed during request; retry");
        assertEquals(routingLookups, 3);
        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("refreshes cached service token and retries when proxy metadata rejects it", async () => {
      const { entries, logger } = createRecordingLogger();
      let tokenRequests = 0;
      let routingLookups = 0;
      let accessLookups = 0;
      let fullProjectLookups = 0;
      const authorizationHeaders: string[] = [];

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenRequests++;
          return Response.json({
            access_token: tokenRequests === 1 ? STALE_SERVICE_TOKEN : FRESH_SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          authorizationHeaders.push(req.headers.get("authorization") ?? "");
          if (req.headers.get("authorization") === `Bearer ${STALE_SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          accessLookups++;
          authorizationHeaders.push(req.headers.get("authorization") ?? "");
          if (req.headers.get("authorization") === `Bearer ${STALE_SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              protected: false,
            }],
          });
        }

        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          authorizationHeaders.push(req.headers.get("authorization") ?? "");
          if (req.headers.get("authorization") === `Bearer ${STALE_SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "test-client",
            apiClientSecret: "test-secret",
            previewApiClientId: "test-client",
            previewApiClientSecret: "test-secret",
          },
          logger,
        });

        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.releaseId, "rel-123");
        assertEquals(ctx.token, FRESH_SERVICE_TOKEN);
        assertEquals(tokenRequests, 2);
        assertEquals(routingLookups, 2);
        assertEquals(accessLookups, 1);
        assertEquals(fullProjectLookups, 0);
        assertEquals(authorizationHeaders, [
          `Bearer ${STALE_SERVICE_TOKEN}`,
          `Bearer ${FRESH_SERVICE_TOKEN}`,
          `Bearer ${FRESH_SERVICE_TOKEN}`,
        ]);
        assertEquals(
          entries.some((entry) =>
            entry.level === "warn" &&
            entry.message === "Proxy API token rejected during metadata lookup; refreshing token"
          ),
          true,
        );
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("refreshes cached service token when proxy access metadata rejects it", async () => {
      let tokenRequests = 0;
      let routingLookups = 0;
      let accessLookups = 0;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenRequests++;
          return Response.json({
            access_token: tokenRequests === 1 ? STALE_SERVICE_TOKEN : FRESH_SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          accessLookups++;
          if (req.headers.get("authorization") === `Bearer ${STALE_SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);

        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.releaseId, "rel-123");
        assertEquals(ctx.token, FRESH_SERVICE_TOKEN);
        assertEquals(tokenRequests, 2);
        assertEquals(routingLookups, 2);
        assertEquals(accessLookups, 2);
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("refreshes cached service token when fallback domain lookup rejects it", async () => {
      let tokenRequests = 0;
      let routingLookups = 0;
      let fullProjectLookups = 0;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenRequests++;
          return Response.json({
            access_token: tokenRequests === 1 ? STALE_SERVICE_TOKEN : FRESH_SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return createNotFoundResponse();
        }

        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          if (req.headers.get("authorization") === `Bearer ${STALE_SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["example.com"],
              active_release_id: "rel-123",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);

        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.releaseId, "rel-123");
        assertEquals(ctx.token, FRESH_SERVICE_TOKEN);
        assertEquals(tokenRequests, 2);
        assertEquals(routingLookups, 2);
        assertEquals(fullProjectLookups, 2);
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("returns 502 when refreshed service token is still rejected by metadata", async () => {
      let tokenRequests = 0;
      let routingLookups = 0;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenRequests++;
          return Response.json({
            access_token: tokenRequests === 1 ? STALE_SERVICE_TOKEN : FRESH_SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return new Response("Unauthorized", { status: 401 });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);

        const ctx = await handler.processRequest(
          new Request("http://example.com/page", {
            headers: { host: "example.com" },
          }),
        );

        assertEquals(ctx.error?.status, 502);
        assertEquals(ctx.error?.message, "Proxy API token rejected by API");
        assertEquals(ctx.token, FRESH_SERVICE_TOKEN);
        assertEquals(tokenRequests, 2);
        assertEquals(routingLookups, 2);
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("returns 404 for a hosted environment root that names no project", async () => {
      // An environment root has no slug. Forwarding an empty `x-project-slug`
      // would turn a missing project into an upstream 502.
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        for (
          const host of [
            "staging.veryfront.com",
            "preview.veryfront.com",
            "production.veryfront.com",
            "staging.veryfront.org",
          ]
        ) {
          const ctx = await handler.processRequest(
            new Request(`http://${host}/page`, { headers: { host } }),
          );

          assertEquals(ctx.projectSlug, undefined);
          assertEquals(ctx.error?.status, 404);
          assertEquals(ctx.error?.message, `No project configured for domain: ${host}`);
        }

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("keeps project-less local dev hosts reachable for the project chooser", async () => {
      // Locally a project-less veryfront host is not a misconfiguration: it is
      // how the chooser is reached. ProjectsHandler is enabled for exactly
      // `isVeryfrontDomain && !projectSlug`, so these must keep forwarding
      // rather than 404 like their hosted counterparts.
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        for (
          const host of [
            "localhost",
            "preview.localhost",
            "staging.localhost",
          ]
        ) {
          const ctx = await handler.processRequest(
            new Request(`http://${host}/`, { headers: { host } }),
          );

          assertEquals(ctx.error, undefined, `${host} must not be an error context`);
          assertEquals(ctx.contentSourceId, "no-project");
        }

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 404 error when custom domain not found", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/")) return createNotFoundResponse();

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://unknown-domain.com/page", {
          headers: { host: "unknown-domain.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, undefined);
        assertEquals(ctx.projectId, undefined);
        assertEquals(ctx.error?.status, 404);
        assertEquals(
          ctx.error?.message,
          "No project configured for domain: unknown-domain.com",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 502 error when no token available for custom domain", async () => {
      const handler = createProxyHandler({
        config: {
          apiBaseUrl: "http://localhost:9999",
          apiClientId: "",
          apiClientSecret: "",
          previewApiClientId: "",
          previewApiClientSecret: "",
        },
      });

      const req = new Request("http://custom-domain.com/page", {
        headers: { host: "custom-domain.com" },
      });

      const ctx = await handler.processRequest(req);

      assertEquals(ctx.projectSlug, undefined);
      assertEquals(ctx.error?.status, 502);
      assertEquals(
        ctx.error?.message,
        "Failed to authenticate for domain: custom-domain.com",
      );

      await handler.close();
    });

    // Bare {slug}.veryfront.com hosts use custom-domain lookup. A missing
    // project there is a 404, even when token minting reports it (#1054).
    it("returns 404 when custom domain token mint reports no project for domain", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return new Response('{"error":"Project not found for domain"}', {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://ai-chatbot.veryfront.com/robots.txt", {
          headers: { host: "ai-chatbot.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, undefined);
        assertEquals(ctx.error?.status, 404);
        assertEquals(
          ctx.error?.message,
          "No project configured for domain: ai-chatbot.veryfront.com",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    // Regression: studio.veryfront.com is an infra subdomain that doesn't map to a
    // project. The token mint returns 400 "Project not found for domain" — the proxy
    // must return a clean 404, not a misleading 502. (#1110)
    it("returns 404 for studio.veryfront.com when token mint rejects the domain", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return new Response('{"error":"Project not found for domain"}', {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createHandler> | undefined;
      try {
        handler = createHandler(port);

        const req = new Request("http://studio.veryfront.com/", {
          headers: { host: "studio.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, undefined);
        assertEquals(ctx.error?.status, 404);
        assertEquals(
          ctx.error?.message,
          "No project configured for domain: studio.veryfront.com",
        );
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("returns 404 for managed production hosts when token mint reports no project for domain", async () => {
      const { entries, logger } = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return new Response('{"error":"Project not found for domain"}', {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "test-client",
            apiClientSecret: "test-secret",
            previewApiClientId: "test-client",
            previewApiClientSecret: "test-secret",
          },
          logger,
        });

        const req = new Request("http://stripe.production.veryfront.com/", {
          headers: { host: "stripe.production.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, undefined);
        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Project not found");
        assertEquals(
          entries.filter((entry) => entry.level === "error").map((entry) => entry.message),
          [],
        );
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("logs expected custom domain token-mint misses below error level", async () => {
      const { entries, logger } = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return new Response('{"error":"Project not found for domain"}', {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "test-client",
            apiClientSecret: "test-secret",
            previewApiClientId: "test-client",
            previewApiClientSecret: "test-secret",
          },
          logger,
        });

        const req = new Request("http://unknown-domain.com/page", {
          headers: { host: "unknown-domain.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(
          entries.filter((entry) => entry.level === "error").map((entry) => entry.message),
          [],
        );
        assertEquals(
          entries.some((entry) =>
            entry.level === "info" &&
            entry.message === "Custom domain project not found during token fetch"
          ),
          true,
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("logs custom domains missing after lookup below error level", async () => {
      const { entries, logger } = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/")) return createNotFoundResponse();

        return createNotFoundResponse();
      });

      try {
        const handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "test-client",
            apiClientSecret: "test-secret",
            previewApiClientId: "test-client",
            previewApiClientSecret: "test-secret",
          },
          logger,
        });

        const req = new Request("http://unknown-domain.com/page", {
          headers: { host: "unknown-domain.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(
          entries.filter((entry) => entry.level === "error").map((entry) => entry.message),
          [],
        );
        assertEquals(
          entries.some((entry) =>
            entry.level === "info" && entry.message === "Custom domain not found"
          ),
          true,
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("strips port from custom domain host before token fetch", async () => {
      const tokenRequests: string[] = [];
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          const body = req.text().then((t) => JSON.parse(t));
          body.then((b) => {
            if (b.custom_domain) tokenRequests.push(b.custom_domain);
          });
          return createTokenResponse();
        }

        if (pathname.startsWith("/projects/-/")) return createNotFoundResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "fin-ops",
            name: "Fin Ops",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["fin-ops.ai"],
              active_release_id: "rel-123",
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://fin-ops.ai:443/page", {
          headers: { host: "fin-ops.ai:443" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, "fin-ops");
        assertEquals(ctx.error, undefined);
        assertEquals(tokenRequests.length > 0, true);
        assertEquals(tokenRequests[0], "fin-ops.ai");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("extracts project slug from veryfront subdomain with static API token fallback", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: null,
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "",
            apiClientSecret: "",
            previewApiClientId: "",
            previewApiClientSecret: "",
            apiToken: "fallback-token",
          },
        });

        const req = new Request("http://my-project.preview.veryfront.com/page", {
          headers: { host: "my-project.preview.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.projectId, "proj-123");
        assertEquals(ctx.error, undefined);
        assertEquals(ctx.token, "fallback-token");
        assertEquals(ctx.environment, "preview");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("falls back to the request URL host when the Host header is absent", async () => {
      const localPath = Deno.cwd();
      const handler = createProxyHandler({
        config: {
          apiBaseUrl: "http://localhost:9999",
          apiClientId: "",
          apiClientSecret: "",
          previewApiClientId: "",
          previewApiClientSecret: "",
          localProjects: {
            "my-project": localPath,
          },
        },
      });

      const req = new Request("http://my-project.preview.localhost:3001/page");

      const ctx = await handler.processRequest(req);

      assertEquals(ctx.projectSlug, "my-project");
      assertEquals(ctx.environment, "preview");
      assertEquals(ctx.localPath, localPath);
      assertEquals(ctx.error, undefined);

      await handler.close();
    });
  });

  describe("protected environments", () => {
    it("uses a service token for preview metadata when the request has a user cookie", async () => {
      let tokenRequests = 0;
      const metadataAuthorizationHeaders: string[] = [];

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenRequests++;
          return Response.json({
            access_token: PREVIEW_SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          metadataAuthorizationHeaders.push(req.headers.get("authorization") ?? "");
          if (req.headers.get("authorization") === "Bearer user-cookie-token") {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: null,
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          metadataAuthorizationHeaders.push(req.headers.get("authorization") ?? "");
          if (req.headers.get("authorization") === "Bearer user-cookie-token") {
            return new Response("Unauthorized", { status: 401 });
          }

          return Response.json({
            id: "proj-123",
            slug: "my-project",
            environments: [{
              id: "env-1",
              name: "preview",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);

        const ctx = await handler.processRequest(
          new Request("http://my-project.preview.veryfront.com/page", {
            headers: {
              host: "my-project.preview.veryfront.com",
              cookie: "authToken=user-cookie-token",
            },
          }),
        );

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "my-project");
        assertEquals(ctx.projectId, "proj-123");
        assertEquals(ctx.token, "user-cookie-token");
        assertEquals(ctx.projectToken, PREVIEW_SERVICE_TOKEN);
        const forwarded = injectContextHeaders(
          new Request("http://my-project.preview.veryfront.com/page", {
            headers: { "x-veryfront-project-token": "client-supplied" },
          }),
          ctx,
        );
        assertEquals(forwarded.headers.get("x-token"), "user-cookie-token");
        assertEquals(forwarded.headers.get("x-veryfront-project-token"), PREVIEW_SERVICE_TOKEN);
        assertEquals(
          injectContextHeaders(forwarded, { ...ctx, projectToken: undefined }).headers
            .has("x-veryfront-project-token"),
          false,
        );
        assertEquals(tokenRequests, 1);
        assertEquals(metadataAuthorizationHeaders, [
          `Bearer ${PREVIEW_SERVICE_TOKEN}`,
          `Bearer ${PREVIEW_SERVICE_TOKEN}`,
        ]);
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("serves a signed-in preview without a project token when the service token is for another project", async () => {
      let routingRequests = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return Response.json({
            access_token: createTestServiceToken({ projectId: "proj-other" }, "other"),
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (pathname.startsWith("/projects/")) {
          if (pathname.startsWith("/projects/-/proxy-routing/")) routingRequests++;
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [{ id: "env-1", name: "preview", protected: false }],
          });
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);
        for (const expectedRoutingRequests of [1, 2]) {
          const ctx = await handler.processRequest(
            new Request("http://my-project.preview.veryfront.com/page", {
              headers: {
                host: "my-project.preview.veryfront.com",
                cookie: "authToken=user-cookie-token",
              },
            }),
          );

          assertEquals(ctx.error, undefined);
          assertEquals(ctx.token, "user-cookie-token");
          assertEquals(ctx.projectToken, undefined);
          assertEquals(routingRequests, expectedRoutingRequests);
        }
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("does not use a preview user cookie for metadata when service token minting fails", async () => {
      let metadataRequests = 0;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return new Response("service token unavailable", { status: 500 });
        }

        if (pathname.startsWith("/projects/")) {
          metadataRequests++;
          if (req.headers.get("authorization") === "Bearer user-cookie-token") {
            return new Response("Unauthorized", { status: 401 });
          }
        }

        return createNotFoundResponse();
      });

      let handler: ReturnType<typeof createProxyHandler> | undefined;
      try {
        handler = createHandler(port);

        const ctx = await handler.processRequest(
          new Request("http://my-project.preview.veryfront.com/page", {
            headers: {
              host: "my-project.preview.veryfront.com",
              cookie: "authToken=user-cookie-token",
            },
          }),
        );

        assertEquals(ctx.error?.status, 502);
        assertEquals(ctx.error?.message, "Proxy API token unavailable");
        assertEquals(ctx.token, "user-cookie-token");
        assertEquals(metadataRequests, 0);
      } finally {
        await handler?.close();
        await server.shutdown();
      }
    });

    it("redirects to sign-in for protected custom domain without auth token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/page", {
          headers: { host: "protected.example.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("binds signed custom-domain control-plane requests after project lookup", async () => {
      let tokenEndpointHits = 0;
      const metadataAuthorization = new Set<string | null>();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenEndpointHits += 1;
          return createTokenResponse();
        }

        if (pathname.startsWith("/projects/")) {
          metadataAuthorization.add(req.headers.get("authorization"));
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      let handler: ReturnType<typeof createHandler> | undefined;
      try {
        const body = createSignedDefaultBranchTargetBody();
        const { jws, publicKeyPem } = await mintControlPlaneJws({ body });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        handler = createHandler(port);
        const req = new Request(
          "http://protected.example.com/api/control-plane/runs/run_1/stream",
          {
            method: "POST",
            headers: {
              host: "protected.example.com",
              "x-token": "project-agent-token",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          },
        );
        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.environmentProtected, true);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.projectId, "proj-123");
        assertEquals(ctx.releaseId, "rel-123");
        assertEquals(ctx.defaultBranchName, "trunk");
        assertEquals(ctx.runId, "run_1");
        const forwarded = injectContextHeaders(req, ctx);
        const runtimeHeaders = extractRequestHeaders(
          forwarded,
          new URL(forwarded.url),
          true,
          true,
        );
        assertEquals(runtimeHeaders.defaultBranchName, "trunk");
        assertEquals(runtimeHeaders.branchId, undefined);
        assertEquals(runtimeHeaders.branchName, undefined);
        assertEquals(ctx.token, "project-agent-token");
        assertEquals(metadataAuthorization, new Set(["Bearer project-agent-token"]));
        assertEquals(tokenEndpointHits, 0);

        const mismatched = await mintControlPlaneJws({ projectId: "another-project" });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", mismatched.publicKeyPem);
        const rejected = await handler.processRequest(
          new Request(
            "http://protected.example.com/api/control-plane/runs/run_1/stream",
            {
              method: "POST",
              headers: {
                host: "protected.example.com",
                "x-token": "wrong-project-token",
                "x-veryfront-control-plane-jws": mismatched.jws,
              },
            },
          ),
        );
        assertEquals(rejected.error?.status, 401);
        assertEquals(rejected.token, undefined);
        assertEquals(rejected.runId, undefined);

        await handler.close();
        handler = undefined;
      } finally {
        await handler?.close();
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("logs a warning when a signed control-plane branch binding is rejected", async () => {
      // The proxy returns the rejection body only to the calling control plane,
      // so the warning must keep the rejection observable server-side.
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      let handler: ReturnType<typeof createHandler> | undefined;
      try {
        // Source and runtime targets may differ. This environment runtime is
        // invalid because its own environment ID is missing.
        const body = JSON.stringify({
          run: {
            agentServiceId: "veryfront-platform-agent",
            agentId: "assistant-1",
            conversationId: "10000000-1000-4000-8000-100000000001",
            runId: "run_1",
            messageId: "10000000-1000-4000-8000-100000000002",
            inputAnchorMessageId: "10000000-1000-4000-8000-100000000003",
            requestedByUserId: "10000000-1000-4000-8000-100000000004",
            project: {
              projectId: "10000000-1000-4000-8000-100000000005",
              projectSlug: "protected-project",
              runtimeTargetKind: "environment",
              runtimeTargetEnvironmentId: null,
            },
          },
          agentSource: { type: "branch", branch: "main" },
        });
        const requestPath = "/api/control-plane/runs/sensitive-run-id/stream";
        const { jws, publicKeyPem } = await mintControlPlaneJws({ body, requestPath });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const { logger, entries } = createRecordingLogger();
        handler = createHandler(port, "", logger);

        const ctx = await handler.processRequest(
          new Request(
            `http://protected.example.com${requestPath}`,
            {
              method: "POST",
              headers: {
                host: "protected.example.com",
                "x-token": "project-agent-token",
                "x-veryfront-control-plane-jws": jws,
              },
              body,
            },
          ),
        );

        assertEquals(ctx.error?.status, 400);
        assertEquals(ctx.error?.message, "Invalid control-plane runtime target");
        assertEquals(ctx.projectId, "proj-123");

        const rejectionWarnings = entries.filter((entry) =>
          entry.level === "warn" &&
          entry.message === "Control-plane branch binding rejected"
        );
        assertEquals(rejectionWarnings.length, 1);
        assertEquals(rejectionWarnings[0]?.extra, {
          status: 400,
          message: "Invalid control-plane runtime target",
          projectSlug: "protected-project",
          projectId: "proj-123",
          host: "protected.example.com",
          pathname: "/api/control-plane/runs/<RUN_ID>/stream",
        });

        await handler.close();
        handler = undefined;
      } finally {
        await handler?.close();
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("allows access to protected custom domain with auth token for project member", async () => {
      const memberToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/page", {
          headers: {
            host: "protected.example.com",
            cookie: `authToken=${memberToken}`,
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.environmentProtected, true);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.releaseId, "rel-123");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("uses fresh custom domain protection metadata on each request", async () => {
      let routingLookups = 0;
      let accessLookups = 0;
      let fullProjectLookups = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          accessLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              protected: accessLookups >= 2,
            }],
          });
        }

        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: fullProjectLookups >= 2,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const req = () =>
          new Request("http://protected.example.com/page", {
            headers: { host: "protected.example.com" },
          });

        const publicAccess = await handler.processRequest(req());
        const protectedAccess = await handler.processRequest(req());

        assertEquals(publicAccess.error, undefined);
        assertEquals(protectedAccess.error?.status, 302);
        assertEquals(protectedAccess.error?.message, "Authentication required");
        assertEquals(routingLookups, 1);
        assertEquals(accessLookups, 2);
        assertEquals(fullProjectLookups, 0);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("uses fresh custom domain project membership on each request", async () => {
      const memberToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      let routingLookups = 0;
      let accessLookups = 0;
      let fullProjectLookups = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/-/proxy-routing/")) {
          routingLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
            }],
          });
        }

        if (pathname.startsWith("/projects/-/proxy-access/")) {
          accessLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            users: accessLookups === 1 ? [{ id: "user-123" }] : [],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              protected: true,
            }],
          });
        }

        if (pathname.startsWith("/projects/")) {
          fullProjectLookups++;
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: fullProjectLookups === 1 ? [{ id: "user-123" }] : [],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const allowed = await handler.processRequest(
          new Request("http://protected.example.com/page", {
            headers: {
              host: "protected.example.com",
              cookie: `authToken=${memberToken}`,
            },
          }),
        );
        const rejected = await handler.processRequest(
          new Request("http://protected.example.com/page", {
            headers: {
              host: "protected.example.com",
              cookie: `authToken=${memberToken}`,
            },
          }),
        );

        assertEquals(allowed.error, undefined);
        assertEquals(rejected.error?.status, 403);
        assertEquals(rejected.error?.message, "Access denied");
        assertEquals(routingLookups, 1);
        assertEquals(accessLookups, 2);
        assertEquals(fullProjectLookups, 0);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 403 for protected custom domain when authenticated user is not a member", async () => {
      const nonMemberToken = await signTestJwt({ userId: "other-user", sub: "other-user" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/page", {
          headers: {
            host: "protected.example.com",
            cookie: `authToken=${nonMemberToken}`,
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 403);
        assertEquals(ctx.error?.message, "Access denied");
        assertEquals(ctx.error?.redirectUrl, undefined);
        assertEquals(
          ctx.error?.switchAccountUrl,
          "https://veryfront.com/sign-in?from=%2Fpage",
        );
        assertEquals(ctx.projectId, "proj-123");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("redirects to sign-in for protected veryfront domain without auth token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.staging.veryfront.com/page",
          {
            headers: {
              host: "protected-project.staging.veryfront.com",
              "x-forwarded-host": "attacker.tld",
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fprotected-project.staging.veryfront.com%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("allows access to protected veryfront domain with auth token for project member", async () => {
      const memberToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.staging.veryfront.com/page",
          {
            headers: {
              host: "protected-project.staging.veryfront.com",
              cookie: `authToken=${memberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.environmentProtected, true);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.releaseId, "rel-123");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 403 for protected veryfront domain when authenticated user is not a member", async () => {
      const nonMemberToken = await signTestJwt({ userId: "other-user", sub: "other-user" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "staging",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.staging.veryfront.com/page",
          {
            headers: {
              host: "protected-project.staging.veryfront.com",
              cookie: `authToken=${nonMemberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 403);
        assertEquals(ctx.error?.message, "Access denied");
        assertEquals(ctx.error?.redirectUrl, undefined);
        assertEquals(
          ctx.error?.switchAccountUrl,
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fprotected-project.staging.veryfront.com%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("strips origin from redirect URL to prevent open redirect", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        // A forwarded host naming a platform domain must not earn a full return address.
        const req = new Request("http://protected.example.com/dashboard?tab=settings", {
          headers: {
            host: "protected.example.com",
            "x-forwarded-host": "protected-project.staging.veryfront.com",
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        // Must contain only pathname + search, never the full origin
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=%2Fdashboard%3Ftab%3Dsettings",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("collapses protocol-relative redirect to prevent open redirect via //evil.com", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        // An attacker might craft a URL with //evil.com to get a protocol-relative redirect
        const req = new Request("http://protected.example.com//evil.com/callback", {
          headers: { host: "protected.example.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        // Leading double slashes must be collapsed to a single slash
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=%2Fevil.com%2Fcallback",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("uses only root path for redirect when request is to /", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/", {
          headers: { host: "protected.example.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=%2F",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("redirects to sign-in for protected preview domain without auth token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/page",
          {
            headers: { host: "protected-project.preview.veryfront.com" },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fprotected-project.preview.veryfront.com%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("preserves the full protected deployment URL for hosted production sign-in redirects", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "landing-page-6ec5f6e3",
            name: "Landing Page",
            environments: [{
              id: "env-1",
              name: "production",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const deploymentUrl = "https://landing-page-6ec5f6e3.production.veryfront.org/";
        const req = new Request(deploymentUrl, {
          headers: { host: "landing-page-6ec5f6e3.production.veryfront.org" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");
        assertEquals(
          ctx.error?.redirectUrl,
          `https://veryfront.org/sign-in?from=${encodeURIComponent(deploymentUrl)}`,
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 404 for missing preview project without auth token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createNotFoundResponse();

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://missing-project.preview.veryfront.com/page", {
          headers: { host: "missing-project.preview.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Preview project not found");
        assertEquals(ctx.error?.slug, "project-not-found");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 404 when a project has no preview environment", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "production-only",
            environments: [{
              id: "env-production",
              name: "production",
              active_release_id: "rel-123",
              protected: false,
            }],
          });
        }
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);
        const ctx = await handler.processRequest(
          new Request("http://production-only.preview.veryfront.com/page", {
            headers: { host: "production-only.preview.veryfront.com" },
          }),
        );

        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Preview project not found");
        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("allows access to protected preview domain with auth token for project member", async () => {
      const memberToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/page",
          {
            headers: {
              host: "protected-project.preview.veryfront.com",
              cookie: `authToken=${memberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.environmentProtected, true);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.environmentId, "env-1");
        assertEquals(ctx.environmentName, "preview");
        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("binds a signed overflow preview to the resolved audience and project", async () => {
      const projectId = "10000000-1000-4000-8000-100000000001";
      const branchId = "10000000-1000-4000-8000-100000000002";
      const slug = "p".repeat(51);
      const name = "b".repeat(46);
      const host =
        "vfp---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq.preview.veryfront.org";
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === `/projects/${projectId}/branches/${branchId}`) {
          return Response.json({ id: branchId, project_id: projectId, name, status: "active" });
        }
        if (pathname.endsWith("/" + projectId)) {
          return Response.json({
            id: projectId,
            slug,
            environments: [{ id: "env-1", name: "preview", protected: true }],
          });
        }
        return createNotFoundResponse();
      });
      const handler = createHandler(port);
      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const body = createSignedPreviewTargetBody(branchId, name)
          .replace("protected-project", slug)
          .replace("10000000-1000-4000-8000-100000000005", projectId);
        for (const aud of [slug, "other"]) {
          const { jws, publicKeyPem } = await mintControlPlaneJws({ body, aud, projectId });
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
          const req = new Request(`https://${host}/api/control-plane/runs/run_1/stream`, {
            method: "POST",
            headers: {
              host,
              "x-token": "project-agent-token",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          });
          const ctx = await handler.processRequest(req);
          if (aud !== slug) {
            assertEquals(ctx.error?.status, 401);
            continue;
          }
          assertEquals(ctx.error, undefined);
          assertEquals(ctx.projectSlug, slug);
          assertEquals(ctx.branchId, branchId);
          assertEquals(ctx.branchName, name);
          ensureTestSchemaValidator();
          const invocation = await parseRuntimeAgentRunInvocation(injectContextHeaders(req, ctx));
          assertEquals(invocation.run.project.runtimeTargetBranchId, branchId);
        }
      } finally {
        if (previousKey === undefined) Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        else Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        await handler.close();
        await server.shutdown();
      }
    });

    it("binds a signed request on an environment address to the resolved audience and project", async () => {
      const projectId = "10000000-1000-4000-8000-100000000001";
      const environmentId = "10000000-1000-4000-8000-100000000002";
      const host =
        "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq.production.veryfront.org";
      const { server, port } = createMockServer((req: Request) => {
        if (!new URL(req.url).pathname.endsWith("/" + projectId)) return createNotFoundResponse();
        return Response.json({
          id: projectId,
          slug: "my-project",
          environments: [{
            id: environmentId,
            name: "Test Kitchen",
            active_release_id: "rel-1",
            protected: true,
          }],
        });
      });
      const handler = createHandler(port);
      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const body = JSON.stringify({
          run: { project: { projectId, projectSlug: "my-project" } },
          agentSource: { type: "release" },
        });
        for (
          const [claims, status] of [
            [{ aud: "my-project", projectId }, undefined],
            [{ aud: "other", projectId }, 401],
            [{ aud: "my-project", projectId: environmentId }, 401],
          ] as const
        ) {
          const { jws, publicKeyPem } = await mintControlPlaneJws({ body, ...claims });
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
          const ctx = await handler.processRequest(
            new Request(`https://${host}/api/control-plane/runs/run_1/stream`, {
              method: "POST",
              headers: {
                host,
                "x-token": "project-agent-token",
                "x-veryfront-control-plane-jws": jws,
              },
              body,
            }),
          );
          assertEquals(ctx.error?.status, status);
          assertEquals(ctx.token, status ? undefined : "project-agent-token");
          if (!status) assertEquals(ctx.environmentId, environmentId);
        }
      } finally {
        if (previousKey === undefined) Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        else Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        await handler.close();
        await server.shutdown();
      }
    });

    it("forwards one canonical signed preview invocation through proxy and runtime parsing", async () => {
      let tokenEndpointHits = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenEndpointHits += 1;
          return createTokenResponse();
        }

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const body = createSignedPreviewTargetBody();
        const { jws, publicKeyPem } = await mintControlPlaneJws({ body });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/api/control-plane/runs/run_1/stream",
          {
            method: "POST",
            headers: {
              host: "protected-project.preview.veryfront.com",
              "x-token": "project-agent-token",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.environmentId, "env-1");
        assertEquals(ctx.environmentName, "preview");
        assertEquals(ctx.branchId, "10000000-1000-4000-8000-100000000006");
        assertEquals(ctx.branchName, "feature-branch");
        const forwarded = injectContextHeaders(req, ctx);
        ensureTestSchemaValidator();
        const invocation = await parseRuntimeAgentRunInvocation(forwarded.clone());
        assertEquals(invocation.run.project.runtimeTargetKind, "preview_branch");
        assertEquals(
          invocation.run.project.runtimeTargetBranchId,
          "10000000-1000-4000-8000-100000000006",
        );
        assertEquals(invocation.agentSource, {
          type: "branch",
          branch: "feature-branch",
        });
        const runtimeHeaders = extractRequestHeaders(
          forwarded,
          new URL(forwarded.url),
          true,
          true,
        );
        assertEquals(runtimeHeaders.branchId, ctx.branchId);
        assertEquals(runtimeHeaders.branchName, ctx.branchName);
        assertEquals(runtimeHeaders.defaultBranchName, undefined);
        assertEquals(ctx.token, "project-agent-token");
        assertEquals(tokenEndpointHits, 0);

        await handler.close();
      } finally {
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("forwards signed unicode preview branch names through proxy and runtime parsing", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const branchName = "功能/新";
        const body = createSignedPreviewTargetBody(
          "10000000-1000-4000-8000-100000000006",
          branchName,
        );
        const { jws, publicKeyPem } = await mintControlPlaneJws({ body });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/api/control-plane/runs/run_1/stream",
          {
            method: "POST",
            headers: {
              host: "protected-project.preview.veryfront.com",
              "x-token": "project-agent-token",
              "x-veryfront-control-plane-jws": jws,
            },
            body,
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.branchName, branchName);
        const forwarded = injectContextHeaders(req, ctx);
        const runtimeHeaders = extractRequestHeaders(
          forwarded,
          new URL(forwarded.url),
          true,
          true,
        );
        assertEquals(runtimeHeaders.branchName, branchName);
        assertEquals(runtimeHeaders.defaultBranchName, undefined);

        await handler.close();
      } finally {
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("fails closed when an authentic control-plane signature names another project id", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }
        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const { jws, publicKeyPem } = await mintControlPlaneJws({
          projectId: "another-project",
        });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const handler = createHandler(port);
        const ctx = await handler.processRequest(
          new Request(
            "http://protected-project.preview.veryfront.com/api/control-plane/runs/run_1/stream",
            {
              method: "POST",
              headers: {
                host: "protected-project.preview.veryfront.com",
                "x-token": "wrong-project-token",
                "x-veryfront-control-plane-jws": jws,
              },
            },
          ),
        );

        assertEquals(ctx.error?.status, 401);
        assertEquals(ctx.token, undefined);
        assertEquals(ctx.projectId, "proj-123");
        await handler.close();
      } finally {
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("keeps the resolved projectId on refusals from the full project lookup", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") return createTokenResponse();
        // No routing/access metadata forces the full domain lookup.
        if (pathname.startsWith("/projects/-/")) return createNotFoundResponse();
        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }
        return createNotFoundResponse();
      });

      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        const { jws, publicKeyPem } = await mintControlPlaneJws({
          projectId: "another-project",
        });
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const handler = createHandler(port);
        const host = "protected-project.preview.veryfront.com";

        const denied = await handler.processRequest(
          new Request(`http://${host}/page`, { headers: { host } }),
        );
        assertEquals(denied.error?.status, 302);
        assertEquals(denied.projectId, "proj-123");

        const unbound = await handler.processRequest(
          new Request(`http://${host}/api/control-plane/runs/run_1/stream`, {
            method: "POST",
            headers: {
              host,
              "x-token": "wrong-project-token",
              "x-veryfront-control-plane-jws": jws,
            },
          }),
        );
        assertEquals(unbound.error?.status, 401);
        assertEquals(unbound.projectId, "proj-123");

        await handler.close();
      } finally {
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("reserves unrecognized internal namespaces before token or metadata resolution", async () => {
      let upstreamHits = 0;
      const { server, port } = createMockServer((_req: Request) => {
        upstreamHits += 1;
        return createNotFoundResponse();
      });
      const handler = createHandler(port);

      try {
        for (
          const [method, pathname] of [
            ["POST", "/api/control-plane/application-route"],
            ["POST", "/internal/tasks/application-route"],
            ["POST", "/internal/workflows/application-route"],
            ["GET", "/channels/invoke"],
            ["POST", "/channels/invoke/application-route"],
          ] as const
        ) {
          const ctx = await handler.processRequest(
            new Request(`http://protected-project.preview.veryfront.com${pathname}`, {
              method,
              headers: {
                host: "protected-project.preview.veryfront.com",
                "x-token": "attacker-token",
                "x-veryfront-control-plane-jws": "present-but-untrusted",
              },
            }),
          );
          assertEquals(ctx.error?.status, 404, pathname);
          assertEquals(ctx.token, undefined, pathname);
        }
        assertEquals(upstreamHits, 0);
      } finally {
        await handler.close();
        await server.shutdown();
      }
    });

    it("rejects control-plane requests with a forged (unverifiable) signature on a protected environment", async () => {
      let tokenEndpointHits = 0;
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          tokenEndpointHits += 1;
          return createTokenResponse();
        }

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      // The signature must match the configured key. A header alone cannot grant the bypass.
      const { publicKeyPem } = await mintControlPlaneJws();
      const forged = await mintControlPlaneJws(); // different, unrelated keypair
      const previousKey = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
      try {
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/api/control-plane/runs/run_1/stream",
          {
            method: "POST",
            headers: {
              host: "protected-project.preview.veryfront.com",
              "x-token": "attacker-supplied-token",
              "x-veryfront-control-plane-jws": forged.jws,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        // Protected environment with no user cookie and an unverifiable
        // signature must be redirected to auth, not allowed through, and the
        // attacker-supplied x-token must not be adopted as the upstream bearer.
        assertEquals(ctx.error?.status, 302);
        assertNotEquals(ctx.token, "attacker-supplied-token");

        await handler.close();
      } finally {
        if (previousKey === undefined) {
          Deno.env.delete("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        } else {
          Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previousKey);
        }
        await server.shutdown();
      }
    });

    it("returns 404 for missing preview project with auth token", async () => {
      const memberToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { server, port } = createMockServer((_req: Request) => {
        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://missing-project.preview.veryfront.com/page", {
          headers: {
            host: "missing-project.preview.veryfront.com",
            cookie: `authToken=${memberToken}`,
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Preview project not found");
        assertEquals(ctx.error?.slug, "project-not-found");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 404 for missing production project when token mint returns 404", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createNotFoundResponse();

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://missing-project.production.veryfront.com/page", {
          headers: { host: "missing-project.production.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Project not found");
        assertEquals(ctx.error?.slug, "project-not-found");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 404 for missing production project after lookup with a valid token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();
        if (pathname.startsWith("/projects/")) return createNotFoundResponse();

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://missing-project.production.veryfront.com/page", {
          headers: { host: "missing-project.production.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 404);
        assertEquals(ctx.error?.message, "Project not found");
        assertEquals(ctx.error?.slug, "project-not-found");
        assertEquals(ctx.token, TEST_SERVICE_TOKEN);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("allows access to protected preview domain with RS256 auth token verified via JWKS", async () => {
      const kid = "test-rs256-key";
      const memberToken = forgeRs256Token(kid, "user-123");
      const jwksUrl = (port: number) => `http://127.0.0.1:${port}/.well-known/jwks.json`;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        // Register the token with the URL the proxy will compute for this port.
        registerRs256Token(jwksUrl(port), memberToken, {
          sub: "user-123",
          userId: "user-123",
        });

        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/page",
          {
            headers: {
              host: "protected-project.preview.veryfront.com",
              cookie: `authToken=${memberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.environmentId, "env-1");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("preserves a path-prefixed API base when resolving JWKS", async () => {
      const kid = "test-rs256-key";
      const memberToken = forgeRs256Token(kid, "user-123");
      const prefixedJwksUrl = (port: number) =>
        `http://127.0.0.1:${port}/api/.well-known/jwks.json`;

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/api/auth/token") return createTokenResponse();

        if (pathname.startsWith("/api/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        registerRs256Token(prefixedJwksUrl(port), memberToken, {
          sub: "user-123",
          userId: "user-123",
        });

        const handler = createHandler(port, "/api");

        const req = new Request(
          "http://protected-project.preview.veryfront.com/page",
          {
            headers: {
              host: "protected-project.preview.veryfront.com",
              cookie: `authToken=${memberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "protected-project");
        assertEquals(ctx.environmentId, "env-1");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("returns 403 for protected preview domain when authenticated user is not a member", async () => {
      const nonMemberToken = await signTestJwt({ userId: "other-user", sub: "other-user" });
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request(
          "http://protected-project.preview.veryfront.com/page",
          {
            headers: {
              host: "protected-project.preview.veryfront.com",
              cookie: `authToken=${nonMemberToken}`,
            },
          },
        );

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 403);
        assertEquals(ctx.error?.message, "Access denied");
        assertEquals(ctx.error?.redirectUrl, undefined);
        assertEquals(
          ctx.error?.switchAccountUrl,
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fprotected-project.preview.veryfront.com%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("redirects to sign-in for protected domain when JWT token is forged", async () => {
      const forgedToken =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiJ1c2VyLTEyMyJ9.invalid-signature";
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/page", {
          headers: {
            host: "protected.example.com",
            cookie: `authToken=${forgedToken}`,
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");
        assertEquals(
          ctx.error?.redirectUrl,
          "https://veryfront.com/sign-in?from=%2Fpage",
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("redirects to sign-in for protected domain when JWT_SECRET is not configured", async () => {
      const savedSecret = Deno.env.get("JWT_SECRET");
      Deno.env.delete("JWT_SECRET");

      try {
        const memberToken = await signTestJwt(
          { userId: "user-123", sub: "user-123" },
          "HS256",
          "some-other-secret",
        );

        const { server, port } = createMockServer((req: Request) => {
          const { pathname } = new URL(req.url);

          if (pathname === "/auth/token") return createTokenResponse();

          if (pathname.startsWith("/projects/")) {
            return Response.json({
              id: "proj-123",
              slug: "protected-project",
              name: "Protected Project",
              users: [{ id: "user-123" }],
              environments: [{
                id: "env-1",
                name: "production",
                domains: ["protected.example.com"],
                active_release_id: "rel-123",
                protected: true,
              }],
            });
          }

          return createNotFoundResponse();
        });

        try {
          const handler = createHandler(port);

          const req = new Request("http://protected.example.com/page", {
            headers: {
              host: "protected.example.com",
              cookie: `authToken=${memberToken}`,
            },
          });

          const ctx = await handler.processRequest(req);

          assertEquals(ctx.error?.status, 302);
          assertEquals(ctx.error?.message, "Authentication required");

          await handler.close();
        } finally {
          await server.shutdown();
        }
      } finally {
        if (savedSecret !== undefined) {
          Deno.env.set("JWT_SECRET", savedSecret);
        } else {
          Deno.env.delete("JWT_SECRET");
        }
      }
    });

    it("rejects JWT signed with a different algorithm", async () => {
      // Sign with HS384 instead of the expected HS256
      const wrongAlgToken = await signTestJwt(
        { userId: "user-123", sub: "user-123" },
        "HS384",
      );

      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["protected.example.com"],
              active_release_id: "rel-123",
              protected: true,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://protected.example.com/page", {
          headers: {
            host: "protected.example.com",
            cookie: `authToken=${wrongAlgToken}`,
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error?.status, 302);
        assertEquals(ctx.error?.message, "Authentication required");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("allows access to non-protected environment without auth token", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") return createTokenResponse();

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "public-project",
            name: "Public Project",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["public.example.com"],
              active_release_id: "rel-123",
              protected: false,
            }],
          });
        }

        return createNotFoundResponse();
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://public.example.com/page", {
          headers: { host: "public.example.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.error, undefined);
        assertEquals(ctx.projectSlug, "public-project");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });
  });

  // `veryfront up` opens a protected Preview with an environment access token
  // the API mints for the gate. The API refuses that token as a session, so the
  // proxy must read the project with its service token while the gate still
  // verifies the cookie.
  describe("preview environment access tokens", () => {
    const SERVICE_TOKEN = PREVIEW_SERVICE_TOKEN;

    function environmentAccessClaims(overrides: Record<string, unknown> = {}) {
      return {
        userId: "user-123",
        sub: "user-123",
        aud: "environment-gate",
        tokenUse: "environment_access",
        projectId: "proj-123",
        environmentId: "env-1",
        ...overrides,
      };
    }

    async function processPreview(
      cookieToken: string | undefined,
      options: { protected?: boolean } = {},
    ) {
      const projectAuthorizations: string[] = [];
      const recorder = createRecordingLogger();
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/auth/token") {
          return Response.json({
            access_token: SERVICE_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (pathname.startsWith("/projects/")) {
          const authorization = req.headers.get("authorization") ?? "";
          projectAuthorizations.push(authorization);
          if (authorization !== `Bearer ${SERVICE_TOKEN}`) {
            return new Response("Unauthorized", { status: 401 });
          }
          return Response.json({
            id: "proj-123",
            slug: "protected-project",
            name: "Protected Project",
            users: [{ id: "user-123" }],
            environments: [{
              id: "env-1",
              name: "preview",
              active_release_id: null,
              protected: options.protected ?? true,
            }],
          });
        }
        return createNotFoundResponse();
      });

      const handler = createHandler(port, "", recorder.logger);
      const headers: Record<string, string> = {
        host: "protected-project.preview.veryfront.com",
      };
      if (cookieToken) headers.cookie = `authToken=${cookieToken}; theme=dark`;
      const req = new Request("http://protected-project.preview.veryfront.com/page", { headers });
      try {
        const ctx = await handler.processRequest(req);
        // The same visitor calling the API passthrough the page's client code uses.
        const api = await handler.resolveTokenForApi(
          new Request("http://protected-project.preview.veryfront.com/_vf/api/projects", {
            headers,
          }),
        );
        return { ctx, api, req, projectAuthorizations, logEntries: recorder.entries };
      } finally {
        await handler.close();
        await server.shutdown();
      }
    }

    it("opens a protected preview and forwards only the service token to the runtime", async () => {
      const accessToken = await signTestJwt(environmentAccessClaims());
      const { ctx, req, projectAuthorizations, logEntries } = await processPreview(accessToken);

      assertEquals(ctx.error, undefined);
      assertEquals(ctx.projectId, "proj-123");
      assertEquals(ctx.environmentId, "env-1");
      assertEquals(ctx.token, SERVICE_TOKEN);
      assertEquals(projectAuthorizations.length > 0, true);
      assertEquals(projectAuthorizations.every((h) => h === `Bearer ${SERVICE_TOKEN}`), true);

      const forwarded = injectContextHeaders(req, ctx).headers;
      assertEquals(forwarded.get("x-token"), SERVICE_TOKEN);
      assertEquals(forwarded.get("cookie"), "theme=dark");
      for (const [name, value] of forwarded) {
        assertEquals(value.includes(accessToken), false, `${name} carries the access token`);
      }

      const logged = JSON.stringify(logEntries);
      assertEquals(logged.includes(SERVICE_TOKEN), false, "logs carry the service token");
      assertEquals(logged.includes(accessToken), false, "logs carry the access token");
    });

    it("keeps a signed-in member's session token as the preview credential", async () => {
      const sessionToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { ctx, projectAuthorizations } = await processPreview(sessionToken);

      assertEquals(ctx.error, undefined);
      assertEquals(ctx.token, sessionToken);
      assertEquals(projectAuthorizations.every((h) => h === `Bearer ${SERVICE_TOKEN}`), true);
    });

    it("discloses the served source snapshot only past a protected preview's gate", async () => {
      const accessToken = await signTestJwt(environmentAccessClaims());

      const gated = await processPreview(accessToken);
      const unprotected = await processPreview(accessToken, { protected: false });
      const anonymous = await processPreview(undefined, { protected: false });

      assertEquals(gated.ctx.error, undefined);
      assertEquals(gated.ctx.discloseSourceSnapshot, true);
      assertEquals(unprotected.ctx.error, undefined);
      assertEquals(unprotected.ctx.discloseSourceSnapshot, undefined);
      assertEquals(anonymous.ctx.discloseSourceSnapshot, undefined);
    });

    it("sends a forged environment access token to sign-in on a protected preview", async () => {
      const forged = await signTestJwt(environmentAccessClaims(), "HS256", "not-the-signing-key");
      const { ctx } = await processPreview(forged);

      assertEquals(ctx.error?.status, 302);
      assertEquals(ctx.error?.message, "Authentication required");
      assertEquals(ctx.error?.redirectUrl?.includes("/sign-in"), true);
      assertEquals(JSON.stringify(ctx.error).includes(SERVICE_TOKEN), false);
    });

    it("sends an expired environment access token to sign-in on a protected preview", async () => {
      const expired = await signTestJwt(
        environmentAccessClaims({ exp: Math.floor(Date.now() / 1000) - 60 }),
      );
      const { ctx } = await processPreview(expired);

      assertEquals(ctx.error?.status, 302);
      assertEquals(ctx.error?.message, "Authentication required");
    });

    it("denies an environment access token bound to another project or environment", async () => {
      for (
        const overrides of [{ projectId: "proj-other" }, { environmentId: "env-other" }]
      ) {
        const boundElsewhere = await signTestJwt(environmentAccessClaims(overrides));
        const { ctx } = await processPreview(boundElsewhere);

        assertEquals(ctx.error?.status, 403, JSON.stringify(overrides));
        assertEquals(ctx.error?.message, "Access denied");
      }
    });

    it("denies an environment access token whose owner is not a project member", async () => {
      const nonMember = await signTestJwt(
        environmentAccessClaims({ userId: "user-999", sub: "user-999" }),
      );
      const { ctx } = await processPreview(nonMember);

      assertEquals(ctx.error?.status, 403);
      assertEquals(ctx.error?.message, "Access denied");
    });

    it("gives a forged claim on an unprotected preview the same service read as no cookie", async () => {
      const forged = await signTestJwt(environmentAccessClaims(), "HS256", "not-the-signing-key");
      const withClaim = await processPreview(forged, { protected: false });
      const anonymous = await processPreview(undefined, { protected: false });

      assertEquals(anonymous.ctx.error, undefined);
      assertEquals(anonymous.ctx.token, SERVICE_TOKEN);
      assertEquals(withClaim.ctx.error, undefined);
      assertEquals(withClaim.ctx.token, anonymous.ctx.token);
      assertEquals(withClaim.ctx.projectId, anonymous.ctx.projectId);
    });

    it("never returns the environment access token as the API proxy credential", async () => {
      const accessToken = await signTestJwt(environmentAccessClaims());
      const { api } = await processPreview(accessToken);

      assertEquals(api.denied, undefined);
      assertEquals(api.token, SERVICE_TOKEN);
    });

    // #4389: /_vf/api forwards with the project's service token when the
    // visitor brings none, so it must admit only a visitor the page admits.
    it("refuses an anonymous API passthrough call on a protected preview", async () => {
      const { ctx, api } = await processPreview(undefined);

      assertEquals(ctx.error?.status, 302);
      assertEquals(api.token, undefined);
      assertEquals(api.denied, { status: 401, message: "Authentication required" });
    });

    it("refuses the API passthrough to a signed-in visitor who is not a project member", async () => {
      const outsider = await signTestJwt({ userId: "user-999", sub: "user-999" });
      const { ctx, api } = await processPreview(outsider);

      assertEquals(ctx.error?.status, 403);
      assertEquals(api.token, undefined);
      assertEquals(api.denied, { status: 403, message: "Access denied" });
    });

    it("refuses the API passthrough for a forged environment access token", async () => {
      const forged = await signTestJwt(environmentAccessClaims(), "HS256", "not-the-signing-key");
      const { api } = await processPreview(forged);

      assertEquals(api.token, undefined);
      assertEquals(api.denied?.status, 401);
    });

    it("gives a member's API passthrough call their own session token", async () => {
      const sessionToken = await signTestJwt({ userId: "user-123", sub: "user-123" });
      const { api } = await processPreview(sessionToken);

      assertEquals(api.denied, undefined);
      assertEquals(api.token, sessionToken);
    });

    it("keeps the service token for an anonymous API passthrough call on an unprotected preview", async () => {
      const { api } = await processPreview(undefined, { protected: false });

      assertEquals(api.denied, undefined);
      assertEquals(api.token, SERVICE_TOKEN);
    });
  });

  describe("injectContextHeaders", () => {
    it("replaces client environment identity with the canonical proxy pair", () => {
      const req = new Request("http://example.com/api/test", {
        headers: {
          "x-environment-id": "attacker-environment",
          "x-environment-name": "attacker-name",
        },
      });
      const ctx: ProxyContext = {
        token: "test-token",
        projectSlug: "my-project",
        projectId: "proj-123",
        releaseId: "rel-456",
        environmentId: "env-789",
        environmentName: "staging",
        environment: "production",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "production",
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isLocalProject: false,
      };

      const injected = injectContextHeaders(req, ctx);
      assertEquals(injected.headers.get("x-environment-id"), "env-789");
      assertEquals(injected.headers.get("x-environment-name"), "staging");
      const unicode = injectContextHeaders(req, { ...ctx, environmentName: "日本語\nblue" });
      assertEquals(
        unicode.headers.get("x-environment-name"),
        "vf-utf8:%E6%97%A5%E6%9C%AC%E8%AA%9E%0Ablue",
      );
      assertEquals(injected.headers.get("x-project-id"), "proj-123");
      assertEquals(injected.headers.get("x-release-id"), "rel-456");
    });

    it("does not include x-environment-id when environmentId is absent", () => {
      const req = new Request("http://example.com/api/test");
      const ctx: ProxyContext = {
        token: "test-token",
        projectSlug: "my-project",
        environment: "preview",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "preview",
          isVeryfrontDomain: true,
          isDraft: true,
          allowIframeEmbed: true,
        },
        isLocalProject: false,
      };

      const injected = injectContextHeaders(req, ctx);
      assertEquals(injected.headers.get("x-environment-id"), null);
      assertEquals(injected.headers.get("x-environment-name"), null);
    });

    it("strips the authToken cookie before the request reaches project code", () => {
      const req = new Request("http://example.com/api/test", {
        headers: {
          cookie: "session=abc; authToken=deployer-session-jwt; theme=dark",
        },
      });
      const ctx: ProxyContext = {
        token: "test-token",
        projectSlug: "my-project",
        environment: "preview",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "preview",
          isVeryfrontDomain: true,
          isDraft: true,
          allowIframeEmbed: true,
        },
        isLocalProject: false,
      };

      const injected = injectContextHeaders(req, ctx);
      assertEquals(injected.headers.get("cookie"), "session=abc; theme=dark");
    });

    it("drops the cookie header entirely when authToken is the only cookie", () => {
      const req = new Request("http://example.com/api/test", {
        headers: { cookie: "authToken=deployer-session-jwt" },
      });
      const ctx: ProxyContext = {
        token: "test-token",
        projectSlug: "my-project",
        environment: "preview",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "preview",
          isVeryfrontDomain: true,
          isDraft: true,
          allowIframeEmbed: true,
        },
        isLocalProject: false,
      };

      const injected = injectContextHeaders(req, ctx);
      assertEquals(injected.headers.get("cookie"), null);
    });

    it("refuses to forward a partial environment identity", () => {
      const req = new Request("http://example.com/api/test");
      const ctx: ProxyContext = {
        projectSlug: "my-project",
        environmentId: "env-789",
        environment: "production",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "production",
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isLocalProject: false,
      };

      assertThrows(
        () => injectContextHeaders(req, ctx),
        TypeError,
        "requires both environmentId and environmentName",
      );
    });

    it("refuses partial or ambiguous branch identity", () => {
      const req = new Request("http://example.com/api/test");
      const base: ProxyContext = {
        projectSlug: "my-project",
        environment: "preview",
        contentSourceId: "cs-123",
        host: "example.com",
        parsedDomain: {
          slug: "my-project",
          branch: null,
          environment: "preview",
          isVeryfrontDomain: true,
          isDraft: true,
          allowIframeEmbed: true,
        },
        isLocalProject: false,
      };

      assertThrows(
        () => injectContextHeaders(req, { ...base, branchId: "branch-1" }),
        TypeError,
        "requires both branchId and branchName",
      );
      assertThrows(
        () =>
          injectContextHeaders(req, {
            ...base,
            branchId: "branch-1",
            branchName: "feature",
            defaultBranchName: "trunk",
          }),
        TypeError,
        "cannot be both preview and default",
      );
    });
  });
});
