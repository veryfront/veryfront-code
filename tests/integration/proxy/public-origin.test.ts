/**
 * A request goes through the real proxy handler and the server. Middleware sees
 * the address that the visitor's browser shows.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createTestServiceToken } from "#veryfront/proxy/_test-service-token.ts";
import { createProxyHandler, injectContextHeaders } from "#veryfront/proxy/handler.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { createMockServer } from "../../_helpers/utils.ts";

const PROJECT = {
  id: "00000000-0000-4000-8000-000000000123",
  slug: "my-project",
  name: "My Project",
  environments: [
    {
      id: "env-1",
      name: "production",
      domains: ["example.com"],
      active_release_id: "rel-1",
      protected: false,
    },
    { id: "env-2", name: "preview", domains: [], active_release_id: null, protected: false },
  ],
};
const HOSTS = [
  "example.com",
  "my-project.production.veryfront.com",
  "my-project.preview.veryfront.com",
];

function answerAsApi(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === "/auth/token") {
    return Response.json({
      access_token: createTestServiceToken({ projectId: PROJECT.id }),
      token_type: "Bearer",
      expires_in: 3600,
    });
  }
  // No variables are set for the project.
  if (pathname.includes("environment-variables")) return Response.json({ data: [] });
  return pathname.startsWith("/projects/")
    ? Response.json(PROJECT)
    : Response.json({ error: "Not found" }, { status: 404 });
}

let api: ReturnType<typeof createMockServer>;

/** Sends requests as the edge does: over HTTP, with the scheme that the visitor used. */
async function withSite(
  middleware: MiddlewareHandler,
  test: (open: (address: string, headers?: HeadersInit) => Promise<Response>) => Promise<void>,
  files: Record<string, string> = {},
): Promise<void> {
  const proxy = createProxyHandler({
    config: {
      apiBaseUrl: api.url,
      apiClientId: "test-client",
      apiClientSecret: "test-secret",
      previewApiClientId: "test-client",
      previewApiClientSecret: "test-secret",
    },
  });
  const projectDir = "/public-origin";
  const adapter = createMockAdapter();
  for (const [path, content] of Object.entries(files)) {
    adapter.fs.files.set(`${projectDir}/${path}`, content);
  }
  const server = createVeryfrontHandler(projectDir, adapter, {
    projectDir,
    config: { middleware: { custom: [middleware], normalizeUrl: true } },
    allowHostProjectCodeExecution: true,
  });
  try {
    const env = {
      VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
      VERYFRONT_API_INTERNAL_URL: api.url,
      VERYFRONT_API_INTERNAL_USER: "test-user",
      VERYFRONT_API_INTERNAL_PASS: "test-pass",
    };
    await withEnv(env, () =>
      test(async (address, init) => {
        const url = new URL(address);
        const headers = new Headers(init);
        headers.set("host", url.host);
        headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
        const request = new Request(`http://10.0.0.7:8080${url.pathname}${url.search}`, {
          headers,
        });
        const context = await proxy.processRequest(request);
        assertEquals(context.error, undefined, address);
        return await server(injectContextHeaders(request, context));
      }));
  } finally {
    await server.close();
    await proxy.close();
  }
}

describe("public address of a hosted site", () => {
  beforeAll(() => {
    api = createMockServer(answerAsApi);
  });
  afterAll(() => api.server.shutdown());

  it("is what middleware sees and can write out in a redirect", async () => {
    const asked: string[] = [];
    const middleware: MiddlewareHandler = (c) => {
      const { origin, pathname, search } = new URL(c.request.url);
      if (pathname === "/address") return c.text(`${c.request.url} ${c.get("originalUrl")}`);
      asked.push(pathname);
      const requested = new URL(String(c.get("originalUrl")));
      if (!requested.pathname.endsWith("/")) return c.text("page");
      const host = HOSTS.find((host) => origin.endsWith(`//${host}`));
      return c.redirect(`https://${host}${pathname}${search}`, 308);
    };
    await withSite(middleware, async (open) => {
      for (const host of HOSTS) {
        const claims = { "x-forwarded-host": "other.example", forwarded: "host=other.example" };
        const address = await open(`https://${host}/address/?a=1`, claims);
        assertEquals(
          await address.text(),
          `https://${host}/address?a=1 https://${host}/address/?a=1`,
        );

        asked.length = 0;
        const first = await open(`https://${host}/guide/?a=1`);
        assertEquals(first.headers.get("location"), `https://${host}/guide?a=1`);
        const second = await open(first.headers.get("location") ?? "");
        assertEquals([second.status, await second.text()], [200, "page"]);
        assertEquals(asked, ["/guide", "/guide"]);
      }
    });
  });

  it("is what middleware sees for the data of a page, which no cache keeps", async () => {
    const asked: string[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      asked.push(`${c.request.url} ${c.get("originalUrl")}`);
      return /member=1/.test(c.request.headers.get("cookie") ?? "") ? next() : c.redirect("/login");
    };
    const files = {
      "app/members/page.tsx": "export default function Page() { return <p>Members</p>; }",
    };
    await withSite(middleware, async (open) => {
      // Middleware of a preview is read again for every request.
      const page = "https://my-project.preview.veryfront.com/members?a=1";
      const router = { "x-vf-page-data": "page-address" };
      const refused = await open(new URL("/_veryfront/page-data/members.json", page).href);
      assertEquals([refused.status, asked], [403, []]);

      const response = await open(`${page}&__vf_page_data=1`, router);
      assertEquals(await response.json(), {
        redirect: { destination: "/login", permanent: false },
      });
      assertEquals(response.headers.get("cache-control"), "private, no-store");
      assertEquals(asked, [`${page} ${page}`]);
    }, files);
  });
});
