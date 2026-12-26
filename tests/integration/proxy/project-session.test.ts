import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getHostedServiceTokenFromRequest } from "#veryfront/agent/service/auth.ts";
import { register, reset } from "#veryfront/extensions/contracts.ts";
import type { AuthProvider } from "#veryfront/extensions/auth/index.ts";
import { createProxyHandler, type ProxyContext } from "#veryfront/proxy/handler.ts";
import { createMockServer } from "../../_helpers/utils.ts";
import { createTestServiceToken } from "#veryfront/proxy/_test-service-token.ts";
import { createProjectExchange, projectSessionResponse } from "#veryfront/proxy/project-session.ts";
import { sessionDigest } from "#veryfront/proxy/proxy-token-resolution.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";

const shared = "authToken=legacy-fixture";
const local = "__Host-authToken=host-fixture";
const mixed = shared + "; " + local;

describe("project session across proxy, API and CLI", () => {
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
          sign: () => Promise.reject(new Error("unexpected call")),
          decode: () => ({ alg: "RS256", typ: "vf-project-session+jwt" }),
          verify: () => Promise.reject(new Error("unexpected call")),
          verifyWithPublicKey: () => Promise.reject(new Error("unexpected call")),
          verifyWithJwks: (value) => {
            if (value === "host-fixture") return Promise.resolve(claims);
            if (value === gateToken) return Promise.resolve(gateClaims);
            return Promise.resolve({ sub: "member", userId: "member" });
          },
        };
        register<AuthProvider>("AuthProvider", provider);
        const { server, port } = createMockServer((req) => {
          const path = new URL(req.url).pathname;
          if (path === "/internal/project-session") {
            return Response.json({ token: "host-fixture", expires_in: 3600 });
          }
          if (path === "/auth/token") {
            return Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
          }
          return Response.json({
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
          });
        });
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
          for (const cookie of [mixed, local]) {
            const verified = await handler.processRequest(request(cookie));
            assertEquals(verified.hasProjectSession, true);
            assertEquals(verified.token, token);
          }
          const duplicate = await handler.processRequest(request(mixed + "; " + local));
          assertEquals(duplicate.hasProjectSession, undefined);
          assertEquals(duplicate.error?.status, protectedEnv ? 302 : undefined);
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
              await projectSessionResponse(
                html,
                access,
                () => Promise.reject(new Error("unexpected call")),
              ),
              undefined,
            );

            claims.independentUntil -= 301;
            const api = "http://127.0.0.1:" + port;
            const exchange = createProjectExchange(
              api,
              "test",
              "test",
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
          const api = "http://127.0.0.1:" + port;
          const exchange = createProjectExchange(api, "test", "test", api);
          const visit = async (path: string, cookie: string) => {
            const req = new Request("https://" + host + path, {
              headers: { cookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
            });
            return (await projectSessionResponse(
              req,
              await handler.processRequest(req),
              exchange,
            ))!;
          };
          const first = await visit("/dashboard", shared);
          const before = new URL(first.headers.get("location")!);
          const start = await visit(
            before.pathname + before.search,
            first.headers.getSetCookie()[0]!.split(";")[0]!,
          );
          const challenge = new URL(start.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const result = await visit(
            "/_vf/project-session?code=" + "s".repeat(43) + "&state=" +
              await sessionDigest(challenge),
            start.headers.getSetCookie()[0]!.split(";")[0]!,
          );
          const installed = result.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          const resource = (path: string, cookie = installed) =>
            new Request("https://" + host + path, { headers: { cookie } });
          assertEquals(
            (await handler.processRequest(resource("/dashboard", shared + "; " + installed))).error,
            undefined,
          );
          assertEquals(
            (await handler.processRequest(resource("/assets/page.js"))).error,
            undefined,
          );
          assertEquals(await handler.getTokenForApi(resource("/_vf/api/project")), token);
          assertEquals(
            (await handler.processRequest(resource("/dashboard", "authToken=next; " + installed)))
              .error?.status,
            302,
          );
          const signedIn = await visit(
            "/_vf/project-session?code=" + "t".repeat(43) + "&state=" +
              await sessionDigest(challenge),
            start.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=matching",
          );
          const paired = signedIn.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          assertEquals(
            await handler.getTokenForApi(request(paired + "; authToken=matching")),
            "matching",
          );
          assertEquals((await handler.processRequest(request(paired))).error?.status, 302);
          // An account switch can leave the previous session on a narrower path.
          const overlapping = paired + "; authToken=matching; authToken=next";
          for (const age of [0, 301]) {
            claims.independentUntil -= age;
            const page = await handler.processRequest(resource("/dashboard", overlapping));
            const apiToken = await handler.getTokenForApi(
              resource("/_vf/api/project", overlapping),
            );
            assertEquals([page.error?.status, apiToken], [302, undefined]);
            claims.independentUntil += age;
          }
          const extras = "; authToken=matching; authToken=other";
          const ambiguous = await visit(
            "/_vf/project-session?code=" + "z".repeat(43) + "&state=" +
              await sessionDigest(challenge),
            start.headers.getSetCookie()[0]!.split(";")[0]! + extras,
          );
          assertEquals(
            ambiguous.headers.getSetCookie().some((v) => v.startsWith("__Host-authToken=")),
            false,
          );
          const fresh = await visit("/dashboard", shared + "; authToken=matching");
          const freshTarget = new URL(fresh.headers.get("location")!);
          const stable = await visit(
            freshTarget.pathname + freshTarget.search,
            fresh.headers.getSetCookie()[0]!.split(";")[0]! + extras,
          );
          const stableChallenge = new URL(stable.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const observed = await visit(
            "/_vf/project-session?code=" + "b".repeat(43) + "&state=" +
              await sessionDigest(stableChallenge),
            stable.headers.getSetCookie()[0]!.split(";")[0]! + extras,
          );
          const observedProof = observed.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          for (const extra of ["", "; " + shared, "; authToken=other"]) {
            const cookies = observedProof + "; authToken=matching" + extra;
            assertEquals(await handler.getTokenForApi(request(cookies)), "matching");
          }
          assertEquals(await handler.getTokenForApi(request(observedProof)), undefined);
          const preflight = await visit("/dashboard", shared);
          const kickoff = new URL(preflight.headers.get("location")!);
          const onCallback = await visit(
            kickoff.pathname + kickoff.search,
            preflight.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=matching",
          );
          const callbackCookies = onCallback.headers.getSetCookie()[0]!.split(";")[0]! +
            "; authToken=matching";
          const callbackChallenge = new URL(onCallback.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const finish = await visit(
            "/_vf/project-session?code=" + "y".repeat(43) + "&state=" +
              await sessionDigest(callbackChallenge),
            callbackCookies,
          );
          const completed = finish.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          assertEquals(await visit("/dashboard", shared + "; " + completed), undefined);
          assertEquals(
            (await handler.processRequest(resource("/assets/page.js", completed))).error,
            undefined,
          );
          assertEquals(
            await handler.getTokenForApi(resource("/_vf/api/project", completed)),
            token,
          );
          assertEquals(
            (await handler.processRequest(resource("/_vf/project-session", completed))).error
              ?.status,
            302,
          );
          assertEquals(
            finish.headers.getSetCookie().some((v) =>
              v.startsWith("__Host-authToken=") && v.includes("Max-Age=300")
            ),
            true,
          );
          const plain = await visit("/plain", "");
          const opening = new URL(plain.headers.get("location")!);
          const withSession = await visit(
            opening.pathname + opening.search,
            plain.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=matching",
          );
          const codeChallenge = new URL(withSession.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const success = await visit(
            "/_vf/project-session?code=" + "x".repeat(43) + "&state=" +
              await sessionDigest(codeChallenge),
            withSession.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=matching",
          );
          const standalone = success.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!;
          assertEquals(standalone.includes("Max-Age=300"), true);
          const standaloneCookie = standalone.split(";")[0]!;
          assertEquals(await visit("/plain", standaloneCookie), undefined);
          assertEquals(
            (await handler.processRequest(resource("/_vf/project-session", standaloneCookie))).error
              ?.status,
            302,
          );
          const atPage = await visit("/dashboard", shared);
          const redirect = new URL(atPage.headers.get("location")!);
          const atCallback = await visit(
            redirect.pathname + redirect.search,
            atPage.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=path-specific",
          );
          const challenge2 = new URL(atCallback.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const done = await visit(
            "/_vf/project-session?code=" + "a".repeat(43) + "&state=" +
              await sessionDigest(challenge2),
            atCallback.headers.getSetCookie()[0]!.split(";")[0]! + "; authToken=path-specific",
          );
          const independent = done.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          assertEquals(
            (await handler.processRequest(resource("/assets/page.js", independent))).error,
            undefined,
          );
          assertEquals(
            await handler.getTokenForApi(resource("/_vf/api/project", independent)),
            token,
          );
          assertEquals(
            (await handler.processRequest(request(independent + "; authToken=new-login"))).error
              ?.status,
            302,
          );
          claims.independentUntil -= 301;
          assertEquals(
            await handler.getTokenForApi(resource("/_vf/api/project", independent)),
            undefined,
          );
          claims.independentUntil += 301;
          const pageOnly = await visit("/account", "authToken=matching");
          const beginPageOnly = new URL(pageOnly.headers.get("location")!);
          const flowPageOnly = await visit(
            beginPageOnly.pathname + beginPageOnly.search,
            pageOnly.headers.getSetCookie()[0]!.split(";")[0]!,
          );
          const challengePageOnly = new URL(flowPageOnly.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const finishPageOnly = await visit(
            "/_vf/project-session?code=" + "o".repeat(43) + "&state=" +
              await sessionDigest(challengePageOnly),
            flowPageOnly.headers.getSetCookie()[0]!.split(";")[0]!,
          );
          const protectedPath = finishPageOnly.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          assertEquals(
            await handler.getTokenForApi(
              resource("/account", protectedPath + "; authToken=matching"),
            ),
            "matching",
          );
          assertEquals(
            (await handler.processRequest(resource("/assets/page.js", protectedPath))).error,
            undefined,
          );
          assertEquals(
            (await handler.processRequest(resource("/account", protectedPath))).error?.status,
            302,
          );
          assertEquals(
            (await handler.processRequest(resource("/account/settings", protectedPath))).error
              ?.status,
            302,
          );
          const pageScopes = await visit("/dashboard", "authToken=page; " + shared);
          const entry = new URL(pageScopes.headers.get("location")!);
          const cookiesAtCallback = "; authToken=callback; " + shared;
          const scopeStart = await visit(
            entry.pathname + entry.search,
            pageScopes.headers.getSetCookie()[0]!.split(";")[0]! + cookiesAtCallback,
          );
          const scopeChallenge = new URL(scopeStart.headers.get("location")!).searchParams.get(
            "code_challenge",
          )!;
          const scopes = await visit(
            "/_vf/project-session?code=" + "d".repeat(43) + "&state=" +
              await sessionDigest(scopeChallenge),
            scopeStart.headers.getSetCookie()[0]!.split(";")[0]! + cookiesAtCallback,
          );
          const scopeCookie = scopes.headers.getSetCookie().find((v) =>
            v.startsWith("__Host-authToken=")
          )!.split(";")[0]!;
          const common = scopeCookie + "; " + shared;
          assertEquals(await visit("/dashboard", "authToken=page; " + common), undefined);
          assertEquals(
            (await handler.processRequest(resource("/assets/page.js", common))).error,
            undefined,
          );
          assertEquals(await handler.getTokenForApi(resource("/_vf/api/project", common)), token);
          assertEquals(
            await handler.getTokenForApi(
              resource("/_vf/api/project", common + "; authToken=new-login"),
            ),
            undefined,
          );
          // A legacy cookie scoped to /_vf reaches both the page and the
          // callback, while the page's assets do not receive that cookie.
          for (const scoped of [shared, "authToken=matching"]) {
            const sameScope = await visit("/_vf/page", scoped);
            const sameEntry = new URL(sameScope.headers.get("location")!);
            const sameStart = await visit(
              sameEntry.pathname + sameEntry.search,
              sameScope.headers.getSetCookie()[0]!.split(";")[0]! + "; " + scoped,
            );
            const sameChallenge = new URL(sameStart.headers.get("location")!).searchParams.get(
              "code_challenge",
            )!;
            const sameEnd = await visit(
              "/_vf/project-session?code=" + "h".repeat(43) + "&state=" +
                await sessionDigest(sameChallenge),
              sameStart.headers.getSetCookie()[0]!.split(";")[0]! + "; " + scoped,
            );
            assertEquals(
              sameEnd.headers.getSetCookie().some((v) =>
                v.startsWith("__Host-authToken=") && v.includes("Max-Age=300")
              ),
              true,
            );
            const sameCookie = sameEnd.headers.getSetCookie().find((v) =>
              v.startsWith("__Host-authToken=")
            )!.split(";")[0]!;
            assertEquals(
              (await handler.processRequest(resource("/assets/page.js", sameCookie))).error,
              undefined,
            );
            if (scoped === "authToken=matching") {
              // Both paths could have seen a root cookie that was removed by
              // sign-out. The asset exception must not admit a fresh page.
              const navigations: HeadersInit[] = [
                { cookie: sameCookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
                { cookie: sameCookie, accept: "text/html" },
              ];
              for (const headers of navigations) {
                const page = new Request("https://" + host + "/dashboard", { headers });
                assertEquals((await handler.processRequest(page)).error?.status, 302);
              }
              assertEquals(
                await handler.getTokenForApi(resource("/dashboard", sameCookie)),
                undefined,
              );
              for (const path of ["/_vf/page", "/_vf/project-session", "/_vf/other"]) {
                assertEquals(
                  (await handler.processRequest(resource(path, sameCookie))).error?.status,
                  302,
                );
              }
            }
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
          const denied = await visit("/dashboard", installed);
          assertEquals(denied.status, 403);
          assertEquals(
            denied.headers.getSetCookie().some((c) =>
              c.startsWith("__Host-authToken=;") && c.includes("Max-Age=0")
            ),
            true,
          );
          assertEquals((await visit("/dashboard", "")).status, 302);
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
describe("HTML navigation", () => {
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
  it("validates the exchange client at startup", () => {
    assertThrows(() => createProjectExchange(origin, "", "", origin), Error, "Project session");
  });
  it("preserves internal API path prefixes and the server resolver credential encoding", async () => {
    let valid = false;
    const { server, port } = createMockServer((req) => {
      valid = new URL(req.url).pathname === "/control/internal/project-session" &&
        req.headers.get("authorization") ===
          "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode("test:例")));
      return new Response(null, { status: 401 });
    });
    try {
      const api = "http://127.0.0.1:" + port;
      const exchange = createProjectExchange(api + "/control", "test", "例", api);
      assertEquals(
        await exchange({
          host,
          project_id: "project",
          code: "c".repeat(43),
          code_verifier: "v".repeat(43),
        }),
        null,
      );
      assertEquals(valid, true);
    } finally {
      await server.shutdown();
    }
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
        api,
      );
      const html = (path: string, cookie: string) =>
        new Request(origin + path, {
          headers: { cookie, accept: "text/html,application/xhtml+xml" },
        });
      const preflight = await projectSessionResponse(html("/page", ""), context, exchange);
      const target = new URL(preflight!.headers.get("location")!);
      const start = await projectSessionResponse(
        html(target.pathname + target.search, preflight!.headers.getSetCookie()[0]!.split(";")[0]!),
        context,
        exchange,
      );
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
      assertEquals(failure?.headers.getSetCookie(), [
        cookie.split("=")[0] + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0",
      ]);
      const success = await projectSessionResponse(
        request,
        context,
        () => Promise.resolve({ token: "proof", sessionDigest: "d".repeat(43), expires_in: 30 }),
      );
      assertEquals(success?.headers.get("location"), origin + "/page");
    } finally {
      await server.shutdown();
    }
  });
});
