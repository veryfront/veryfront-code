/**
 * Hosts that name an environment by ID, from the proxy to the renderer guard,
 * against an API that looks projects up by ID, slug or domain.
 */
import { ensureTestSchemaValidator } from "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import { buildDependencyPinnedRenderCacheKey } from "#veryfront/cache/keys/dependency-pinning.ts";
import { buildProxyManagerCacheKey } from "#veryfront/cache/keys.ts";
import { prepareProjectRequest } from "#veryfront/server/runtime-handler/project-runtime-context.ts";
import { getEffectiveRequestOrigin } from "#veryfront/server/utils/request-host.ts";
import type { AuthProvider, TokenPayload } from "../extensions/auth/index.ts";
import { register, reset } from "../extensions/contracts.ts";
import { createTestServiceToken } from "./_test-service-token.ts";
import { createProxyErrorResponse } from "./error-response.ts";
import { createProxyHandler, injectContextHeaders } from "./handler.ts";
import { authorizeWebSocketRequest, buildRendererBridgeRequest } from "./websocket-bridge.ts";

interface TestEnvironment {
  id: string;
  name: string;
  active_release_id: string | null;
  active_framework_profile_digest?: string;
  protected: boolean;
}

interface TestProject {
  id: string;
  slug: string;
  environments: TestEnvironment[];
}

const id = (last: number) => `10000000-1000-4000-8000-1000000000${String(last).padStart(2, "0")}`;
const compact = (uuid: string) =>
  BigInt(`0x${uuid.replaceAll("-", "")}`).toString(36).padStart(25, "0");
const label = (projectId: string, environmentId: string) =>
  `vfe---${compact(projectId)}-${compact(environmentId)}`;
const address = (projectId: string, environmentId: string) =>
  `${label(projectId, environmentId)}.production.veryfront.org`;

const SHOP = id(1);
const SHOP_PRODUCTION = id(2);
const SHOP_KITCHEN = id(3);
const SHOP_STAGING = id(4);
const SHOP_UNRELEASED = id(5);
const OTHER = id(11);
const OTHER_PRODUCTION = id(12);
const UNKNOWN = id(99);

function projects(): TestProject[] {
  const release = id(50);
  return [
    {
      id: SHOP,
      slug: "shop",
      environments: [
        {
          id: SHOP_PRODUCTION,
          name: "production",
          active_release_id: release,
          protected: false,
        },
        { id: SHOP_KITCHEN, name: "Test Kitchen", active_release_id: release, protected: false },
        { id: SHOP_STAGING, name: "staging", active_release_id: release, protected: true },
        { id: SHOP_UNRELEASED, name: "New", active_release_id: null, protected: false },
      ],
    },
    {
      id: OTHER,
      slug: "other",
      environments: [{
        id: OTHER_PRODUCTION,
        name: "production",
        active_release_id: id(51),
        protected: false,
      }],
    },
  ];
}

const TOKENS: Record<string, TokenPayload> = {
  "member.token.sig": { sub: "member", userId: "member" },
  "stranger.token.sig": { sub: "stranger", userId: "stranger" },
  "staging-only.token.sig": {
    sub: "member",
    userId: "member",
    tokenUse: "environment_access",
    aud: "environment-gate",
    projectId: SHOP,
    environmentId: SHOP_STAGING,
  },
  "kitchen-only.token.sig": {
    sub: "member",
    userId: "member",
    tokenUse: "environment_access",
    aud: "environment-gate",
    projectId: SHOP,
    environmentId: SHOP_KITCHEN,
  },
};

function request(host: string, token?: string, path = "/"): Request {
  return new Request(`https://${host}${path}`, {
    headers: { host, ...(token ? { cookie: `authToken=${token}` } : {}) },
  });
}

/** Run with a proxy whose API knows `table`; `references` lists every lookup it made. */
async function withProxy(
  table: TestProject[],
  run: (
    handler: ReturnType<typeof createProxyHandler>,
    references: string[],
  ) => Promise<void>,
  localProjects?: Record<string, string>,
): Promise<void> {
  const references: string[] = [];
  const find = (reference: string) => {
    references.push(reference);
    return table.find((project) => project.slug === reference) ??
      table.find((project) => project.id === reference);
  };
  const notFound = () => Response.json({ error: "not found" }, { status: 404 });
  const handler = createProxyHandler({
    config: {
      apiBaseUrl: "https://api.example.test",
      apiClientId: "client",
      apiClientSecret: "secret",
      previewApiClientId: "client",
      previewApiClientSecret: "secret",
      localProjects,
    },
    tokenFetch: (_url, init) => {
      const body = String(init?.body);
      const reference = body.startsWith("{")
        ? JSON.parse(body).project_reference
        : new URLSearchParams(body).get("project_reference");
      const project = find(reference ?? "");
      if (!project) return Promise.resolve(notFound());
      return Promise.resolve(Response.json({
        access_token: createTestServiceToken({ projectId: project.id }),
        token_type: "Bearer",
        expires_in: 3600,
      }));
    },
    metadataFetch: (input) => {
      const { pathname } = new URL(String(input));
      const project = find(decodeURIComponent(pathname.split("/").at(-1)!));
      if (!project) return Promise.resolve(notFound());
      return Promise.resolve(Response.json({ ...project, users: [{ id: "member" }] }));
    },
  });
  try {
    await run(handler, references);
  } finally {
    await handler.close();
  }
}

beforeEach(() => {
  ensureTestSchemaValidator();
  reset();
  const verify = (token: string): Promise<TokenPayload> => {
    const payload = TOKENS[token];
    return payload ? Promise.resolve(payload) : Promise.reject(new Error("Unknown token"));
  };
  register<AuthProvider>("AuthProvider", {
    sign: () => Promise.reject(new Error("unused")),
    verify,
    verifyWithJwks: verify,
    verifyWithPublicKey: verify,
    decode: () => ({ alg: "RS256" }),
  });
});

afterEach(() => reset());

describe("environment addresses", () => {
  it("serves the environment with its own release, variables and name", async () => {
    const table = projects();
    table[0]!.environments[1]!.active_release_id = id(60);
    await withProxy(table, async (handler, references) => {
      const host = address(SHOP, SHOP_KITCHEN);
      for (const spelling of [host, host.toUpperCase(), `${host}.`, `${host}:443`]) {
        const req = request(host);
        req.headers.set("host", spelling);
        const ctx = await handler.processRequest(req);
        assertEquals(ctx.error, undefined, spelling);
        assertEquals(ctx.projectSlug, "shop");
        assertEquals(ctx.parsedDomain.slug, "shop");
        assertEquals(ctx.projectId, SHOP);
        assertEquals(ctx.environment, "production");
        assertEquals(ctx.environmentId, SHOP_KITCHEN);
        assertEquals(ctx.environmentName, "Test Kitchen");
        assertEquals(ctx.releaseId, id(60));
        assertEquals(ctx.contentSourceId, `release-${id(60)}`);

        const forwarded = injectContextHeaders(req, ctx);
        const prepared = await prepareProjectRequest({
          req: forwarded,
          url: new URL(forwarded.url),
          isProxyMode: true,
          trustProxy: () => Promise.resolve(true),
        });
        assertEquals(prepared.proxyGuard, undefined, spelling);
        assertEquals(prepared.headers.projectSlug, "shop");
        assertEquals(prepared.headers.environmentId, SHOP_KITCHEN);
        assertEquals(prepared.headers.environmentName, "Test Kitchen");
        assertEquals(prepared.headers.releaseId, id(60));
        assertEquals(prepared.requestContext.mode, "production");
      }
      assertEquals([...new Set(references)], [SHOP]);
    });
  });

  it("keeps environments on one release apart, also when routing is cached", async () => {
    await withProxy(projects(), async (handler) => {
      const keys = [];
      for (const environmentId of [SHOP_PRODUCTION, SHOP_KITCHEN, SHOP_PRODUCTION]) {
        const req = request(address(SHOP, environmentId));
        const ctx = await handler.processRequest(req);
        assertEquals(ctx.error, undefined);
        assertEquals(ctx.environmentId, environmentId);
        assertEquals(ctx.releaseId, id(50));
        const origin = getEffectiveRequestOrigin(injectContextHeaders(req, ctx), undefined, true)!;
        keys.push([
          buildDependencyPinnedRenderCacheKey("/", "off", origin, {
            cachePrefix: ctx.contentSourceId,
            requestOrigin: origin,
          }),
          buildProxyManagerCacheKey(
            ctx.projectSlug!,
            true,
            ctx.releaseId!,
            null,
            ctx.environmentName,
          ),
        ]);
      }
      const [production, kitchen, productionAgain] = keys;
      assertEquals(production, productionAgain);
      assertNotEquals(production![0], kitchen![0]);
      assertNotEquals(production![1], kitchen![1]);
    });
  });

  it("asks for the same sign-in as the project's other protected environments", async () => {
    const table = projects();
    table[0]!.environments[1]!.protected = true;
    await withProxy(table, async (handler) => {
      const host = address(SHOP, SHOP_KITCHEN);
      const byName = "shop.staging.veryfront.org";
      for (const target of [host, byName]) {
        const { error } = await handler.processRequest(request(target, undefined, "/menu?day=1"));
        assertEquals(error?.status, 302);
        assertEquals(
          error?.redirectUrl,
          `https://veryfront.org/sign-in?from=${
            encodeURIComponent(`https://${target}/menu?day=1`)
          }`,
        );
      }
      const open = async (token: string) =>
        (await handler.processRequest(request(host, token))).error?.status;
      assertEquals(await open("member.token.sig"), undefined);
      assertEquals(await open("kitchen-only.token.sig"), undefined);
      assertEquals(await open("stranger.token.sig"), 403);
      assertEquals(await open("staging-only.token.sig"), 403);
      assertEquals(await open("forged.token.sig"), 302);

      assertEquals((await handler.resolveTokenForApi(request(host))).denied?.status, 401);
      const api = await handler.resolveTokenForApi(request(host, "member.token.sig"));
      assertEquals(api.denied, undefined);
      assertEquals(typeof api.token, "string");
    });
  });

  it("does not open a protected environment through a public sibling", async () => {
    await withProxy(projects(), async (handler) => {
      assertEquals(
        (await handler.processRequest(request(address(SHOP, SHOP_KITCHEN)))).error,
        undefined,
      );
      assertEquals(
        (await handler.processRequest(request(address(SHOP, SHOP_STAGING)))).error?.status,
        302,
      );
    });
  });

  it("answers every address it cannot match like an unknown project", async () => {
    await withProxy(projects(), async (handler, references) => {
      const answer = async (host: string) => {
        const ctx = await handler.processRequest(request(host));
        assertEquals(ctx.projectSlug, undefined, host);
        assertEquals(ctx.releaseId, undefined, host);
        const response = createProxyErrorResponse(ctx.error!, request(host));
        const denied = (await handler.resolveTokenForApi(request(host))).denied;
        return {
          status: response.status,
          headers: [...response.headers],
          body: await response.text(),
          denied,
        };
      };
      const valid = label(SHOP, SHOP_KITCHEN);
      const unknownProduction = await answer("missing.production.veryfront.org");
      const unknownPreview = await answer("missing.preview.veryfront.org");
      assertEquals(unknownProduction.status, 404);
      references.length = 0;
      for (
        const host of [
          address(SHOP, UNKNOWN),
          address(UNKNOWN, SHOP_KITCHEN),
          address(SHOP, OTHER_PRODUCTION),
          address(OTHER, SHOP_KITCHEN),
          address(SHOP_KITCHEN, SHOP),
          "vfe---.production.veryfront.org",
          "vfe---shop.production.veryfront.org",
          `${valid}0.production.veryfront.org`,
          `${valid.replace("0y3", "zzz")}.production.veryfront.org`,
          `${valid}.staging.veryfront.org`,
          `${valid}.localhost`,
          `${valid}.veryfront.org`,
          `${valid}.development.veryfront.org`,
          `${valid}..production.veryfront.org`,
          "vfe---a_b.production.veryfront.org",
        ]
      ) {
        assertEquals(await answer(host), unknownProduction, host);
      }
      assertEquals(await answer(`${valid}.preview.veryfront.org`), unknownPreview);
      // Only IDs were looked up: no label, and no slug taken from one.
      const ids = [SHOP, OTHER, UNKNOWN, SHOP_KITCHEN];
      assertEquals(references.filter((reference) => !ids.includes(reference)), []);
    });
  });

  it("stops serving a deleted environment or project while its routing is still cached", async () => {
    for (const digest of [undefined, `sha256:${"a".repeat(64)}`]) {
      for (
        const remove of [
          (table: TestProject[]) => table[0]!.environments.splice(1, 1),
          (table: TestProject[]) => table.splice(0, 1),
        ]
      ) {
        const table = projects();
        table[0]!.environments[1]!.active_framework_profile_digest = digest;
        await withProxy(table, async (handler) => {
          const host = address(SHOP, SHOP_KITCHEN);
          // This proxy has no pool for the digest, but the lookup still caches its routing.
          const before = await handler.processRequest(request(host));
          assertEquals(before.error?.status, digest && 503);
          remove(table);
          const ctx = await handler.processRequest(request(host));
          assertEquals(ctx.error?.status, 404);
          assertEquals(ctx.error?.slug, "project-not-found");
          assertEquals(ctx.releaseId, undefined);
        });
      }
    }
  });

  it("does not look for a local project under the project ID", async () => {
    await withProxy(projects(), async (handler) => {
      const ctx = await handler.processRequest(request(address(SHOP, SHOP_KITCHEN)));
      assertEquals(ctx.isLocalProject, false);
      assertEquals(ctx.environmentId, SHOP_KITCHEN);
    }, { [SHOP]: "/local/project" });
  });

  it("does not fall back to production for an environment without a release", async () => {
    await withProxy(projects(), async (handler) => {
      const ctx = await handler.processRequest(request(address(SHOP, SHOP_UNRELEASED)));
      assertEquals(ctx.error?.status, 404);
      assertEquals(ctx.error?.slug, "release-not-found");
      assertEquals(ctx.releaseId, undefined);
    });
  });

  it("never reads the label as a project slug", async () => {
    const environments = (environmentId: string): TestEnvironment[] => [{
      id: environmentId,
      name: "production",
      active_release_id: id(70),
      protected: false,
    }];
    const claimed = label(SHOP, SHOP_KITCHEN);
    await withProxy([
      ...projects(),
      { id: id(21), slug: claimed, environments: environments(id(22)) },
      { id: id(23), slug: "vfe---evil", environments: environments(id(24)) },
      // A slug equal to an ID that no project has.
      { id: id(25), slug: UNKNOWN, environments: environments(id(26)) },
    ], async (handler, references) => {
      const ctx = await handler.processRequest(request(address(SHOP, SHOP_KITCHEN)));
      assertEquals(ctx.projectId, SHOP);
      assertEquals(ctx.environmentId, SHOP_KITCHEN);
      for (const host of ["vfe---evil.production.veryfront.org", address(UNKNOWN, id(26))]) {
        const { error, projectSlug } = await handler.processRequest(request(host));
        assertEquals(error?.slug, "project-not-found", host);
        assertEquals(projectSlug, undefined);
      }
      assertEquals(references.some((reference) => reference.startsWith("vfe")), false);
    });
  });

  it("bridges a WebSocket with the identity of the environment", async () => {
    await withProxy(projects(), async (handler) => {
      const open = request(address(SHOP, SHOP_KITCHEN), undefined, "/socket");
      const authorization = await authorizeWebSocketRequest(
        open,
        new URL(open.url),
        handler.processRequest,
      );
      if (!authorization.allowed) throw new Error("The WebSocket was refused");
      const bridge = buildRendererBridgeRequest(
        open,
        new URL(open.url),
        authorization.context,
        "http://renderer.test",
      );
      assertEquals(bridge.headers.get("x-environment-id"), SHOP_KITCHEN);
      assertEquals(bridge.headers.get("x-project-slug"), "shop");

      for (const host of [address(SHOP, SHOP_STAGING), address(SHOP, OTHER_PRODUCTION)]) {
        const refused = request(host, undefined, "/socket");
        const result = await authorizeWebSocketRequest(
          refused,
          new URL(refused.url),
          handler.processRequest,
        );
        assertEquals(result.allowed, false, host);
      }
    });
  });

  it("keeps addresses by slug as they were", async () => {
    await withProxy(projects(), async (handler, references) => {
      const ctx = await handler.processRequest(request("shop.production.veryfront.org"));
      assertEquals(ctx.error, undefined);
      assertEquals(ctx.environmentId, SHOP_PRODUCTION);
      assertEquals("environmentAddress" in ctx.parsedDomain, false);
      assertEquals([...new Set(references)], ["shop"]);
    });
  });
});
