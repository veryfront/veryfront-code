import "#veryfront/schemas/_test-setup.ts";
/**
 * P1-2: Token Priority Cascade Tests
 *
 * Spec: specs/platform/proxy-renderer-contract.spec.md
 * Verifies: Token priority order: user cookie → OAuth → static API token → error
 */
import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { createProxyHandler, injectContextHeaders } from "./handler.ts";
import { createMockServer } from "../../tests/_helpers/utils.ts";
import { createTestServiceToken } from "./_test-service-token.ts";

const OAUTH_PREVIEW_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "preview");
const OAUTH_PROD_TOKEN = createTestServiceToken({ projectId: "proj-123" }, "prod");

function createHandler(port: number) {
  return createProxyHandler({
    config: {
      apiBaseUrl: `http://127.0.0.1:${port}`,
      apiClientId: "test-client",
      apiClientSecret: "test-secret",
      previewApiClientId: "test-preview-client",
      previewApiClientSecret: "test-preview-secret",
      apiToken: "static-fallback-token",
    },
  });
}

function createTokenServer(token: string) {
  return createMockServer((req: Request) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/auth/token") {
      return Response.json({
        access_token: token,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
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
    return new Response("Not found", { status: 404 });
  });
}

describe("Token Priority Cascade", () => {
  describe("preview scope token priority", () => {
    it("uses OAuth for preview page metadata even when a user cookie is present", async () => {
      const projectLookupAuthHeaders: string[] = [];
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return Response.json({
            access_token: OAUTH_PREVIEW_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/")) {
          projectLookupAuthHeaders.push(req.headers.get("authorization") ?? "");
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

        return new Response("Not found", { status: 404 });
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://my-project.preview.veryfront.com/page", {
          headers: {
            host: "my-project.preview.veryfront.com",
            cookie: "authToken=user-cookie-token",
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.token, "user-cookie-token");
        assertEquals(ctx.error, undefined);
        assertEquals(projectLookupAuthHeaders.length, 2);
        assertEquals(
          projectLookupAuthHeaders.every((header) => header === `Bearer ${OAUTH_PREVIEW_TOKEN}`),
          true,
        );

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("keeps the preview user cookie for page routing", async () => {
      const { server, port } = createTokenServer("oauth-token");

      try {
        const handler = createHandler(port);

        const req = new Request("http://my-project.preview.veryfront.com/page", {
          headers: {
            host: "my-project.preview.veryfront.com",
            cookie: "authToken=user-cookie-token",
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.token, "user-cookie-token");
        assertEquals(ctx.error, undefined);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("falls back to OAuth when no user cookie in preview", async () => {
      const { server, port } = createTokenServer(OAUTH_PREVIEW_TOKEN);

      try {
        const handler = createHandler(port);

        const req = new Request("http://my-project.preview.veryfront.com/page", {
          headers: { host: "my-project.preview.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.token, OAUTH_PREVIEW_TOKEN);
        assertEquals(ctx.error, undefined);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });
  });

  describe("API proxy token selection", () => {
    it("prefers user auth cookie for preview API requests", async () => {
      const { server, port } = createTokenServer(OAUTH_PREVIEW_TOKEN);

      try {
        const handler = createHandler(port);

        const req = new Request("http://my-project.preview.veryfront.com/api/proxy/data", {
          headers: {
            host: "my-project.preview.veryfront.com",
            cookie: "authToken=user-cookie-token",
          },
        });

        const token = await handler.getTokenForApi(req);

        assertEquals(token, "user-cookie-token");

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("strips the port before fetching an API token for custom domains", async () => {
      const tokenRequests: string[] = [];
      const customDomainToken = createTestServiceToken({ projectId: "proj-123" }, "custom");
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);
        // The passthrough admits only a host the page gate serves (#4389).
        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "fin-ops",
            name: "Fin Ops",
            environments: [{
              id: "env-1",
              name: "production",
              domains: ["fin-ops.ai"],
              active_release_id: "rel-1",
              protected: false,
            }],
          });
        }
        if (pathname !== "/auth/token") {
          return new Response("Not found", { status: 404 });
        }

        req.text()
          .then((body) => JSON.parse(body))
          .then((body) => {
            if (body.custom_domain) tokenRequests.push(body.custom_domain);
          });

        return Response.json({
          access_token: customDomainToken,
          token_type: "Bearer",
          expires_in: 3600,
        });
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://fin-ops.ai:443/api/proxy/data", {
          headers: { host: "fin-ops.ai:443" },
        });

        const token = await handler.getTokenForApi(req);

        assertEquals(token, customDomainToken);
        assertEquals(new Set(tokenRequests), new Set(["fin-ops.ai"]));

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });

    it("falls back to the static API token when OAuth credentials are missing", async () => {
      const handler = createProxyHandler({
        config: {
          apiBaseUrl: "http://localhost:9999",
          apiClientId: "",
          apiClientSecret: "",
          previewApiClientId: "",
          previewApiClientSecret: "",
          apiToken: "static-api-token",
        },
      });

      try {
        // A local, project-less host: the page gate admits it without a lookup.
        const req = new Request("http://localhost:3000/_vf/api/data", {
          headers: { host: "localhost:3000" },
        });

        const token = await handler.getTokenForApi(req);

        assertEquals(token, "static-api-token");
      } finally {
        await handler.close();
      }
    });
  });

  describe("production scope token priority", () => {
    it("uses OAuth token in production (user cookie ignored for production scope)", async () => {
      const { server, port } = createMockServer((req: Request) => {
        const { pathname } = new URL(req.url);

        if (pathname === "/auth/token") {
          return Response.json({
            access_token: OAUTH_PROD_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }

        if (pathname.startsWith("/projects/")) {
          return Response.json({
            id: "proj-123",
            slug: "my-project",
            name: "My Project",
            environments: [
              {
                id: "env-1",
                name: "production",
                domains: ["example.com"],
                active_release_id: "rel-123",
                protected: false,
              },
            ],
          });
        }

        return new Response("Not found", { status: 404 });
      });

      try {
        const handler = createHandler(port);

        const req = new Request("http://example.com/page", {
          headers: {
            host: "example.com",
            cookie: "authToken=user-cookie-token",
          },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.token, OAUTH_PROD_TOKEN);
        assertEquals(ctx.error, undefined);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });
  });

  describe("static API token fallback", () => {
    it("uses static API token when OAuth credentials are empty", async () => {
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

        return new Response("Not found", { status: 404 });
      });

      try {
        const handler = createProxyHandler({
          config: {
            apiBaseUrl: `http://127.0.0.1:${port}`,
            apiClientId: "",
            apiClientSecret: "",
            previewApiClientId: "",
            previewApiClientSecret: "",
            apiToken: "static-api-token",
          },
        });

        const req = new Request("http://my-project.preview.veryfront.com/page", {
          headers: { host: "my-project.preview.veryfront.com" },
        });

        const ctx = await handler.processRequest(req);

        assertEquals(ctx.token, "static-api-token");
        assertEquals(ctx.error, undefined);

        await handler.close();
      } finally {
        await server.shutdown();
      }
    });
  });

  describe("no token available", () => {
    it("returns 502 for custom domain when no token source exists", async () => {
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

      assertEquals(ctx.token, undefined);
      assertEquals(ctx.error?.status, 502);
      assertEquals(
        ctx.error?.message,
        "Failed to authenticate for domain: custom-domain.com",
      );

      await handler.close();
    });
  });

  describe("local project bypasses token fetch", () => {
    it("skips token consumption and preserves application authToken cookies", async () => {
      const handler = createProxyHandler({
        config: {
          apiBaseUrl: "http://localhost:9999",
          apiClientId: "test-client",
          apiClientSecret: "test-secret",
          previewApiClientId: "test-preview-client",
          previewApiClientSecret: "test-preview-secret",
          apiToken: "should-not-use",
          localProjects: { "local-proj": "/tmp/local-proj" },
        },
      });

      const req = new Request("http://local-proj.preview.veryfront.com/page", {
        headers: {
          host: "local-proj.preview.veryfront.com",
          cookie: "session=abc; authToken=application-session; theme=dark",
        },
      });

      const ctx = await handler.processRequest(req);

      assertEquals(ctx.token, undefined);
      assertEquals(ctx.isLocalProject, true);
      assertEquals(ctx.localPath, "/tmp/local-proj");
      assertEquals(ctx.error, undefined);
      assertEquals(
        injectContextHeaders(req, ctx).headers.get("cookie"),
        "session=abc; authToken=application-session; theme=dark",
      );

      await handler.close();
    });
  });
});
