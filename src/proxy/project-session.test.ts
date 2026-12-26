import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createHostedServiceAuth,
  getHostedServiceTokenFromRequest,
} from "../agent/service/auth.ts";
import { checkProtectedProxyAccess } from "./proxy-access-control.ts";
import { resolveProxyRequestToken, stripUserTokenCookie } from "./proxy-token-resolution.ts";
import { register, reset } from "../extensions/contracts.ts";
import type { AuthProvider } from "../extensions/auth/index.ts";
import { createProxyHandler } from "./handler.ts";
import { createMockServer } from "../../tests/_helpers/utils.ts";
import { createTestServiceToken } from "./_test-service-token.ts";
import {
  createProjectExchange,
  filterProjectCookies,
  projectSessionResponse,
} from "./project-session.ts";
import { parseProjectDomain } from "../server/utils/domain-parser.ts";
import type { ProxyContext } from "./handler.ts";
import { sessionDigest } from "./proxy-token-resolution.ts";
import { readPlatformCookie, SESSION_FLOW } from "../security/http/project-cookies.ts";

const shared = "authToken=legacy-fixture";
const local = "__Host-authToken=host-fixture";
const mixed = shared + "; " + local;

function resolve(cookie: string, scope: "preview" | "production") {
  const url = new URL("https://project.example.invalid/");
  return resolveProxyRequestToken({
    req: new Request(url, { headers: { cookie } }),
    url,
    scope,
    host: url.host,
    projectSlug: "project",
    config: { apiClientId: "", apiClientSecret: "" },
    tokenManager: { getToken: () => Promise.reject(new Error("unexpected lookup")) },
    tokenFetchErrorMessage: "unexpected lookup",
  });
}

async function gateStatus(cookie: string) {
  const { userToken } = await resolve(cookie, "production");
  const denial = await checkProtectedProxyAccess({
    url: new URL("https://project.example.invalid/"),
    matchingEnv: { name: "test", protected: true },
    users: [{ id: "member" }],
    userToken,
    apiBaseUrl: "https://api.example.invalid",
    isSignedInternalControlPlaneRequest: false,
    extractPrincipal: (token) =>
      Promise.resolve({ userId: token === "host-fixture" ? "member" : "nonmember" }),
  });
  return denial?.status ?? null;
}

describe("project session migration", () => {
  it("control: the protected gate redirects anonymous visitors and denies nonmembers", async () => {
    assertEquals(await gateStatus(""), 302);
    assertEquals(await gateStatus(shared), 403);
  });
  it("keeps a protected project accessible to the host session member", async () => {
    assertEquals(await gateStatus(mixed), null);
  });
  it("uses the host credential for the project gate despite a sibling cookie", async () => {
    assertEquals((await resolve(mixed, "production")).userToken === "host-fixture", true);
  });
  it("uses the host credential for preview access despite a sibling cookie", async () => {
    assertEquals((await resolve(mixed, "preview")).token === "host-fixture", true);
  });
  it("accepts a host credential alone", async () => {
    assertEquals((await resolve(local, "preview")).userToken === "host-fixture", true);
  });
  it("rejects ambiguous host cookies without falling back", async () => {
    assertEquals((await resolve(mixed + "; " + local, "preview")).userToken === undefined, true);
  });
  it("keeps both credentials out of application cookies", () => {
    assertEquals(stripUserTokenCookie(mixed + "; theme=dark") === "theme=dark", true);
  });
  it("uses the host credential on the hosted service path", () => {
    const req = new Request("https://project.example.invalid/", { headers: { cookie: mixed } });
    assertEquals(getHostedServiceTokenFromRequest(req) === "host-fixture", true);
  });
  it("keeps local combined mode independent of the standalone exchange", async () => {
    const url = new URL("https://demo.preview.veryfront.org/");
    const result = await resolveProxyRequestToken({
      req: new Request(url, { headers: { cookie: shared, "sec-fetch-mode": "navigate" } }),
      url,
      host: url.host,
      projectSlug: "demo",
      scope: "preview",
      config: { apiClientId: "", apiClientSecret: "" },
      tokenManager: { getToken: () => Promise.reject() },
      tokenFetchErrorMessage: "unexpected",
    });
    assertEquals(result.token, "legacy-fixture");
  });
  it("control: accepts a single legacy cookie during dual read", async () => {
    assertEquals((await resolve(shared, "preview")).token === "legacy-fixture", true);
  });
  it("control: rejects duplicate legacy cookies at the proxy", async () => {
    assertEquals((await resolve(shared + "; " + shared, "preview")).userToken, undefined);
  });
});

describe("hosted project session", () => {
  it("does not pass browser navigation state to the hosted service verifier", async () => {
    const auth = createHostedServiceAuth({
      authProvider: {
        verifyWithPublicKey: (token) =>
          token === "valid"
            ? Promise.resolve({ userId: "member", sub: "member" })
            : Promise.reject(),
      },
      getConfig: () => ({
        NODE_ENV: "production",
        OAUTH_PUBLIC_KEY: "fixture",
        VERYFRONT_API_URL: "https://api.example.test",
      }),
    });
    for (const cookie of [mixed, shared, "__Host-authToken=anonymous"]) {
      const request = (headers: Record<string, string>) =>
        new Request("https://demo.preview.veryfront.org/run", { headers: { cookie, ...headers } });
      assertEquals(getHostedServiceTokenFromRequest(request({})), null);
      assertEquals(await auth.authenticateRequest(request({ authorization: "Bearer valid" })), {
        authToken: "valid",
        userId: "member",
      });
    }
  });
  it("does not log redirect parameters during authentication", async () => {
    const messages: string[] = [];
    const log = (msg: string, meta?: unknown) => messages.push(JSON.stringify([msg, meta]));
    for (const userToken of [undefined, "invalid"]) {
      const error = await checkProtectedProxyAccess({
        url: new URL("https://demo.preview.veryfront.org/_vf/project-session?code=private-value"),
        apiBaseUrl: "https://api.example.test",
        matchingEnv: { name: "preview", protected: true },
        userToken,
        users: [],
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve(undefined),
        logger: { debug: log, info: log, warn: log, error: log },
      });
      assertEquals(error?.status, 302);
    }
    assertEquals(messages.some((m) => m.includes("private-value")), false);
  });
  for (const protectedEnv of [true, false]) {
    it(
      "binds " + (protectedEnv ? "protected" : "public") +
        " preview pages and API requests to the same verified browser",
      async () => {
        const host = "demo.preview.veryfront.org";
        const token = createTestServiceToken({ projectId: "project" }, "preview");
        const claims = {
          sub: "member",
          userId: "member",
          projectId: "project",
          host,
          aud: "project-proxy",
          tokenUse: "project_session",
          exp: Math.floor(Date.now() / 1000) + 3600,
          independentUntil: Math.floor(Date.now() / 1000) + 300,
          sessionDigest: "",
        };
        claims.sessionDigest = await sessionDigest("matching");
        const gateClaims = {
          sub: "member",
          userId: "member",
          tokenUse: "environment_access",
          aud: "environment-gate",
          projectId: "project",
          environmentId: "env",
        };
        const gateToken = "fixture." + btoa(JSON.stringify(gateClaims)) + ".signature";
        const provider: AuthProvider = {
          sign: () => Promise.reject(),
          decode: () => ({ alg: "RS256", typ: "vf-project-session+jwt" }),
          verify: () => Promise.reject(),
          verifyWithPublicKey: () => Promise.reject(),
          verifyWithJwks: (value) =>
            value === "host-fixture"
              ? Promise.resolve(claims)
              : value === gateToken
              ? Promise.resolve(gateClaims)
              : Promise.resolve({ sub: "member", userId: "member" }),
        };
        register<AuthProvider>("AuthProvider", provider);
        const { server, port } = createMockServer((req) =>
          new URL(req.url).pathname === "/internal/project-session"
            ? Response.json({ token: "host-fixture", expires_in: 3600 })
            : new URL(req.url).pathname === "/auth/token"
            ? Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600 })
            : Response.json({
              id: "project",
              slug: "demo",
              name: "Demo",
              users: [{ id: "member" }],
              environments: [{
                id: "env",
                name: "preview",
                active_release_id: null,
                protected: protectedEnv,
              }],
            })
        );
        const handler = createProxyHandler({
          config: {
            projectSessions: true,
            apiBaseUrl: "http://127.0.0.1:" + port,
            apiClientId: "client",
            apiClientSecret: "fixture",
            previewApiClientId: "client",
            previewApiClientSecret: "fixture",
          },
        });
        const request = (cookie: string) =>
          new Request("https://" + host + "/", {
            headers: { cookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
          });
        try {
          const browser = request(mixed + "; authToken=matching");
          assertEquals((await handler.processRequest(browser)).token, "matching");
          assertEquals(await handler.getTokenForApi(browser), "matching");
          const probe = (extra: Record<string, string>) =>
            new Request("https://" + host + "/", { headers: { cookie: shared, ...extra } });
          const confirmation = { "sec-veryfront-probe": await sessionDigest("legacy-fixture") };
          if (!protectedEnv) {
            const html = probe({ ...confirmation, accept: "text/html" });
            const access = await handler.processRequest(html);
            assertEquals(access.token, "legacy-fixture");
            assertEquals(
              await projectSessionResponse(html, access, () => Promise.reject()),
              undefined,
            );

            claims.independentUntil -= 301;
            const api = "http://127.0.0.1:" + port;
            const exchange = createProjectExchange(
              api,
              "test",
              "test",
              new AbortController().signal,
              api,
            );
            const input = {
              host,
              project_id: "project",
              code: "c".repeat(43),
              code_verifier: "v".repeat(43),
            };
            await assertRejects(() => exchange(input), Error, "Unverifiable project session");
            claims.independentUntil += 301;
            assertEquals((await exchange(input))?.token, "host-fixture");
            claims.projectId = "prior-project";
            const ctx = await handler.processRequest(browser);
            assertEquals(ctx.error, undefined);
            assertEquals(ctx.token, token);
            assertEquals(await handler.getTokenForApi(browser), token);
            return;
          }
          const previous = await sessionDigest(JSON.stringify(["previous"]));
          const switched = request("authToken=next; " + local + "~" + previous);
          assertEquals((await handler.processRequest(switched)).error?.status, 302);
          assertEquals(
            (await handler.processRequest(request("authToken=previous; " + local + "~" + previous)))
              .error,
            undefined,
          );
          assertEquals((await handler.processRequest(request(shared))).error?.status, 302);
          assertEquals(await handler.getTokenForApi(request(shared)), undefined);
          assertEquals((await handler.processRequest(request(mixed))).error, undefined);
          assertEquals((await handler.processRequest(request(mixed))).token, token);
          claims.independentUntil -= 301;
          assertEquals((await handler.processRequest(request(mixed))).error?.status, 302);
          assertEquals(await handler.getTokenForApi(browser), "matching");
          claims.independentUntil += 301;
          assertEquals((await handler.processRequest(probe({}))).error?.status, 302);
          assertEquals(
            (await handler.processRequest(probe({ "sec-veryfront-probe": "other" }))).error?.status,
            302,
          );
          assertEquals((await handler.processRequest(probe(confirmation))).error, undefined);
          assertEquals(
            (await handler.processRequest(probe({ ...confirmation, "sec-fetch-mode": "navigate" })))
              .error?.status,
            302,
          );
          const receiver = createMockServer(async (req) => {
            const headers = new Headers(req.headers);
            headers.delete("host");
            const routed = await handler.processRequest(
              new Request("https://" + host + "/", { headers }),
            );
            return new Response(null, { status: routed.error?.status ?? 204 });
          });
          try {
            for (
              const headers of [{ cookie: shared, ...confirmation }, {
                cookie: "authToken=" + gateToken,
              }]
            ) {
              const node = await new Deno.Command("node", {
                args: [
                  "-e",
                  'fetch(process.argv[1], {redirect:"manual",headers:JSON.parse(process.argv[2])}).then(r=>console.log(r.status))',
                  "http://127.0.0.1:" + receiver.port,
                  JSON.stringify(headers),
                ],
              }).output();
              assertEquals(node.code, 0);
              assertEquals(new TextDecoder().decode(node.stdout).trim(), "204");
            }
          } finally {
            await receiver.server.shutdown();
          }
          assertEquals(
            (await handler.processRequest(
              probe({ ...confirmation, "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" }),
            )).error?.status,
            302,
          );
          claims.userId = "other";
          assertEquals((await handler.processRequest(request(mixed))).error?.status, 403);
          claims.userId = "member";
          claims.projectId = "other";
          assertEquals((await handler.processRequest(browser)).error?.status, 302);
          claims.projectId = "project";
          claims.host = "other.preview.veryfront.org";
          assertEquals((await handler.processRequest(browser)).error?.status, 302);
          assertEquals(getHostedServiceTokenFromRequest(request(shared)), null);
        } finally {
          reset();
          await handler.close();
          await server.shutdown();
        }
      },
    );
  }
});

describe("project browser exchange", () => {
  const host = "demo.preview.veryfront.org";
  const origin = "https://" + host;
  const context: ProxyContext = {
    host,
    projectId: "project",
    environment: "preview",
    parsedDomain: parseProjectDomain(host),
    isLocalProject: false,
    contentSourceId: "error",
    error: { status: 302, message: "Sign in" },
  };
  const navigation = (path: string, cookie = shared) =>
    new Request(origin + path, {
      headers: { cookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
    });
  it("handles HTML navigation without fetch metadata and stops on an unverifiable proof", async () => {
    const { server, port } = createMockServer(() =>
      Response.json({ token: "invalid", expires_in: 30 })
    );
    try {
      const api = "http://127.0.0.1:" + port;
      const exchange = createProjectExchange(
        api,
        "test",
        "test",
        new AbortController().signal,
        api,
      );
      const html = (path: string, cookie: string) =>
        new Request(origin + path, {
          headers: { cookie, accept: "text/html,application/xhtml+xml" },
        });
      const start = await projectSessionResponse(html("/page", shared), context, exchange);
      assertEquals(start?.status, 302);
      const challenge = new URL(start!.headers.get("location")!).searchParams.get(
        "code_challenge",
      )!;
      const cookie = start!.headers.getSetCookie()[0]!.split(";")[0]!;
      const request = html(
        "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
        cookie,
      );
      const failure = await projectSessionResponse(request, context, exchange);
      assertEquals(failure?.status, 503);
      assertEquals(failure?.headers.get("location"), null);
      assertEquals(failure?.headers.getSetCookie(), []);
      const success = await projectSessionResponse(
        request,
        context,
        () => Promise.resolve({ token: "proof", expires_in: 30 }),
      );
      assertEquals(success?.headers.get("location"), origin + "/page");
    } finally {
      await server.shutdown();
    }
  });
  it("uses a private verifier and returns only to the project path", async () => {
    let calls = 0;
    const code = "c".repeat(43);
    let challenge: string | null = null;
    const exchange = async (
      input: { host: string; project_id: string; code: string; code_verifier: string },
    ) => {
      calls++;
      assertEquals(input.host, host);
      assertEquals(input.project_id, "project");
      assertEquals(input.code, code);
      assertEquals(await sessionDigest(input.code_verifier), challenge);
      return { token: "signed-proof", expires_in: 100 };
    };
    const start = await projectSessionResponse(
      navigation("//attacker.invalid/page?a=b"),
      context,
      exchange,
    );
    const target = new URL(start!.headers.get("location")!);
    assertEquals(target.origin + target.pathname, "https://api.veryfront.org/auth/project/session");
    assertEquals(target.searchParams.get("host"), host);
    challenge = target.searchParams.get("code_challenge");
    const flow = start!.headers.getSetCookie()[0]!;
    assertEquals(
      flow.includes("HttpOnly") && flow.includes("Secure") && flow.includes("Path=/") &&
        !flow.includes("Domain="),
      true,
    );
    const cookie = flow.split(";")[0]!;
    assertEquals(stripUserTokenCookie(cookie), undefined);
    const state = await sessionDigest(challenge!);
    assertEquals(!!readPlatformCookie(cookie, SESSION_FLOW + "-" + state), true);
    const callback = "/_vf/project-session?state=" + state + "&code=" + code;
    assertEquals(
      (await projectSessionResponse(navigation(callback), context, exchange))?.status,
      400,
    );
    assertEquals(
      (await projectSessionResponse(
        navigation(callback, cookie + "; " + cookie),
        context,
        exchange,
      ))?.status,
      400,
    );
    assertEquals(calls, 0);
    const success = await projectSessionResponse(navigation(callback, cookie), context, exchange);
    assertEquals(success?.headers.get("location"), origin + "/attacker.invalid/page?a=b");
    assertEquals(success?.headers.get("referrer-policy"), "no-referrer");
    assertEquals(success?.headers.get("cache-control"), "no-store");
    const issued = success!.headers.getSetCookie().find((v) => v.startsWith("__Host-authToken="))!;
    assertEquals(
      issued.startsWith(
        "__Host-authToken=signed-proof~" + await sessionDigest(JSON.stringify([])) + ";",
      ) && issued.includes("HttpOnly") &&
        issued.includes("Secure") && issued.includes("Path=/") && !issued.includes("Domain="),
      true,
    );
    assertEquals(calls, 1);
    const denied = await projectSessionResponse(
      navigation("/_vf/project-session?state=" + state, cookie),
      context,
      exchange,
    );
    assertEquals(new URL(denied!.headers.get("location")!).origin, "https://veryfront.org");
    assertEquals(calls, 1);
  });
  it("finishes overlapping navigations in either order", async () => {
    const exchange = () => Promise.resolve({ token: "proof", expires_in: 3600 });
    const flows = await Promise.all(["/first", "/second"].map(async (path) => {
      const start = await projectSessionResponse(navigation(path), context, exchange);
      const challenge = new URL(start!.headers.get("location")!).searchParams.get(
        "code_challenge",
      )!;
      return {
        path,
        state: await sessionDigest(challenge),
        cookie: start!.headers.getSetCookie()[0]!.split(";")[0]!,
      };
    }));
    const cookies = flows.map((f) => f.cookie).join("; ");
    assertEquals(stripUserTokenCookie(cookies), undefined);
    for (const { path, state } of flows.reverse()) {
      const response = await projectSessionResponse(
        navigation("/_vf/project-session?code=" + "s".repeat(43) + "&state=" + state, cookies),
        context,
        exchange,
      );
      assertEquals(response?.headers.get("location"), origin + path);
      assertEquals(
        response?.headers.getSetCookie().filter((v) => v.includes("Max-Age=0")).map((v) =>
          v.split("=")[0]
        ),
        [SESSION_FLOW + "-" + state],
      );
    }
  });
  it("blocks application writes to reserved cookies", () => {
    const headers = new Headers();
    for (
      const pair of [
        local,
        shared,
        "__Host-projectFlow=bad",
        "__Host-projectFlow-state=bad",
        "theme=dark",
      ]
    ) {
      headers.append("set-cookie", pair + "; Secure; Path=/");
    }
    assertEquals(filterProjectCookies(new Response(null, { headers })).headers.getSetCookie(), [
      "theme=dark; Secure; Path=/",
    ]);
  });
});
