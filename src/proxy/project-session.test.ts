import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createHostedServiceAuth,
  getHostedServiceTokenFromRequest,
} from "../agent/service/auth.ts";
import { checkProtectedProxyAccess } from "./proxy-access-control.ts";
import {
  extractUserToken,
  resolveProxyRequestToken,
  sessionDigest,
  stripUserTokenCookie,
} from "./proxy-token-resolution.ts";
import { filterProjectCookies, projectSessionResponse } from "./project-session.ts";
import { parseProjectDomain } from "../server/utils/domain-parser.ts";
import { createProxyContextHeaders, type ProxyContext } from "./handler.ts";
import { readPlatformCookie, SESSION_FLOW } from "../security/http/project-cookies.ts";

const shared = "authToken=legacy-fixture";
const local = "__Host-authToken=host-fixture";
const mixed = shared + "; " + local;

function resolve(cookie: string, scope: "preview" | "production") {
  const url = new URL("https://project.preview.localhost/");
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
  const userToken = extractUserToken(cookie);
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
  it("selects only the unambiguous host credential for verification", () => {
    assertEquals(extractUserToken(mixed), "host-fixture");
    assertEquals(extractUserToken(local), "host-fixture");
    assertEquals(extractUserToken(mixed + "; " + local), undefined);
  });
  it("never forwards the raw host proof or a competing legacy token for preview access", async () => {
    for (const scope of ["production", "preview"] as const) {
      const url = new URL("https://project." + scope + ".veryfront.org/");
      for (const cookie of [mixed, local, mixed + "; " + local, shared]) {
        const resolved = await resolveProxyRequestToken({
          req: new Request(url, { headers: { cookie } }),
          url,
          scope,
          host: url.host,
          projectSlug: "project",
          config: { projectSessions: true, apiClientId: "", apiClientSecret: "" },
          tokenManager: { getToken: () => Promise.reject(new Error("unexpected lookup")) },
          tokenFetchErrorMessage: "unexpected",
        });
        assertEquals(resolved.userToken, undefined);
        assertEquals(resolved.token, undefined);
        assertEquals(resolved.projectSession, undefined);
      }
    }
  });
  it("keeps both credentials out of application cookies", () => {
    assertEquals(stripUserTokenCookie(mixed + "; theme=dark") === "theme=dark", true);
  });
  it("keeps a custom domain application cookie separate from the platform session", async () => {
    const url = new URL("https://custom.example.invalid/");
    const cookie = mixed + "; __Host-projectFlow-session=app";
    const req = new Request(url, { headers: { cookie } });
    const ctx: ProxyContext = {
      host: url.host,
      parsedDomain: parseProjectDomain(url.host),
      isLocalProject: false,
      contentSourceId: "fixture",
      environment: "production",
    };
    const result = await resolveProxyRequestToken({
      req,
      url,
      host: url.host,
      projectSlug: undefined,
      scope: "production",
      config: { projectSessions: true, apiClientId: "", apiClientSecret: "" },
      tokenManager: { getToken: () => Promise.reject(new Error("unexpected lookup")) },
      tokenFetchErrorMessage: "unexpected",
    });
    assertEquals(result.userToken, "legacy-fixture");
    const headers = createProxyContextHeaders(req.headers, ctx);
    assertEquals(headers.get("cookie"), local + "; __Host-projectFlow-session=app");
    assertEquals(getHostedServiceTokenFromRequest(new Request(url, { headers })), null);
    assertEquals(getHostedServiceTokenFromRequest(req), "legacy-fixture");
  });
  it("keeps the explicit service credential independent of both project cookies", () => {
    const url = "https://project.preview.veryfront.org/";
    const req = new Request(url, {
      headers: { cookie: mixed, authorization: "Bearer host-fixture" },
    });
    assertEquals(getHostedServiceTokenFromRequest(req), "host-fixture");
    assertEquals(
      getHostedServiceTokenFromRequest(new Request(url, { headers: { cookie: mixed } })),
      null,
    );
  });
  it("never uses a local application cookie as the remote preview credential", async () => {
    assertEquals((await resolve(mixed, "preview")).token, "legacy-fixture");
    assertEquals((await resolve(local, "preview")).token, undefined);
  });
  it("classifies trailing-dot project authorities before service credential selection", () => {
    const url = "https://project.preview.veryfront.org.:8443";
    const req = new Request(url, { headers: { cookie: mixed, authorization: "Bearer explicit" } });
    assertEquals(getHostedServiceTokenFromRequest(req), "explicit");
    assertEquals(
      getHostedServiceTokenFromRequest(
        new Request("https://agent.test/", {
          headers: { host: "project.preview.veryfront.org.", cookie: shared },
        }),
      ),
      null,
    );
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
      tokenManager: { getToken: () => Promise.reject(new Error("unexpected lookup")) },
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
            : Promise.reject(new Error("invalid token")),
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
  async function begin(
    request: Request,
    ctx: ProxyContext,
    exchange: Parameters<typeof projectSessionResponse>[2],
    callbackCookies = request.headers.get("cookie") ?? "",
  ) {
    const preflight = await projectSessionResponse(request, ctx, exchange);
    const target = new URL(preflight!.headers.get("location")!);
    assertEquals(target.origin + target.pathname, origin + "/_vf/project-session");
    const flow = preflight!.headers.getSetCookie()[0]!.split(";")[0]!;
    const headers = new Headers(request.headers);
    headers.set("cookie", [flow, callbackCookies].filter(Boolean).join("; "));
    return projectSessionResponse(new Request(target, { headers }), ctx, exchange);
  }
  it("accepts a trusted API session with a stale cookie scoped only to the initial page", async () => {
    const exchange = () =>
      Promise.resolve({ token: "proof", sessionDigest: "d".repeat(43), expires_in: 300 });
    const start = await begin(navigation("/dashboard"), context, exchange, "");
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const result = await projectSessionResponse(
      navigation(
        "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
        flow,
      ),
      context,
      exchange,
    );
    assertEquals(result?.headers.get("location"), origin + "/dashboard");
    assertEquals(
      result?.headers.getSetCookie().some((v) => v.startsWith("__Host-authToken=proof~")),
      true,
    );
  });
  it("can renew when only the callback path still sees an unchanged denied proof", async () => {
    const exchange = () =>
      Promise.resolve({ token: "renewed", expires_in: 300, sessionDigest: "d".repeat(43) });
    const first = (await projectSessionResponse(navigation("/page", mixed), context, exchange))!;
    const path = new URL(first.headers.get("location")!);
    const denied = { ...context, error: { status: 403, message: "Denied" } };
    const start = await projectSessionResponse(
      navigation(
        path.pathname + path.search,
        local + "; " + first.headers.getSetCookie()[0]!.split(";")[0]!,
      ),
      denied,
      exchange,
    );
    assertEquals(start?.status, 302);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const result = await projectSessionResponse(
      navigation(
        "/_vf/project-session?code=" + "k".repeat(43) + "&state=" + await sessionDigest(challenge),
        local + "; " + start!.headers.getSetCookie()[0]!.split(";")[0]!,
      ),
      denied,
      exchange,
    );
    assertEquals(
      result?.headers.getSetCookie().some((v) => v.startsWith("__Host-authToken=renewed~")),
      true,
    );
  });
  it("leaves a newer project cookie alone on a denied overlapping callback", async () => {
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const start = await begin(navigation("/second", ""), context, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const response = await projectSessionResponse(
      navigation(
        "/_vf/project-session?state=" + await sessionDigest(challenge),
        flow + "; " + local,
      ),
      { ...context, error: { status: 403, message: "Denied" } },
      exchange,
    );
    assertEquals(response?.headers.getSetCookie().map((v) => v.split("=")[0]), [
      flow.split("=")[0],
    ]);
  });
  it("leaves an unconfigured development proxy's existing sign-in response intact", async () => {
    assertEquals(await projectSessionResponse(navigation("/page"), context, undefined), undefined);
    assertEquals(
      (await projectSessionResponse(navigation("/_vf/project-session"), context, undefined))
        ?.status,
      503,
    );
  });
  it("moves dotted navigations to the canonical host before setting a host-only flow cookie", async () => {
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const jar = new Map<string, string>();
    const visit = async (url: string) => {
      const hostname = new URL(url).hostname;
      const response = await projectSessionResponse(
        new Request(url, {
          headers: {
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            cookie: jar.get(hostname) ?? "",
          },
        }),
        context,
        exchange,
      );
      const cookie = response?.headers.getSetCookie()[0];
      if (cookie) jar.set(hostname, cookie.split(";")[0]!);
      return response!.headers.get("location")!;
    };
    const canonical = await visit(origin + "./page?q=1");
    assertEquals(jar.size, 0);
    assertEquals(canonical, origin + "/page?q=1");
    const begin = await visit(canonical);
    assertEquals(jar.has(host), true);
    assertEquals(new URL(await visit(begin)).origin, "https://api.veryfront.org");
  });
  it("uses the canonical project origin even if the request supplies a port", async () => {
    const start = await projectSessionResponse(navigation("/page"), {
      ...context,
      requestAuthority: host + ":8443",
    }, () => Promise.reject(new Error("exchange unavailable")));
    assertEquals(new URL(start!.headers.get("location")!).origin, origin);
  });
  it("preserves upstream failures when a callback has no project id", async () => {
    for (const status of [502, 503]) {
      const failure = await projectSessionResponse(navigation("/_vf/project-session"), {
        ...context,
        projectId: undefined,
        error: { status, message: "unavailable" },
      }, () => Promise.reject(new Error("exchange unavailable")));
      assertEquals(failure?.status, status);
    }
  });
  it("keeps oversized public preview URLs available but never skips a protected gate", async () => {
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const publicPage = { ...context, error: undefined };
    const request = navigation("/page?q=" + "%2F".repeat(900));
    assertEquals(await projectSessionResponse(request, publicPage, exchange), undefined);
    assertEquals((await projectSessionResponse(request, context, exchange))?.status, 414);
    const small = (await projectSessionResponse(navigation("/page?q="), publicPage, exchange))!;
    const size = small.headers.getSetCookie()[0]!.split(";")[0]!.split("=")[1]!.length;
    const atLimit = navigation("/page?q=" + "a".repeat(3800 - size));
    assertEquals(await projectSessionResponse(atLimit, publicPage, exchange), undefined);
    assertEquals((await projectSessionResponse(atLimit, context, exchange))?.status, 414);
  });
  it("does not expire another tab's session on a protected callback without a proof", async () => {
    const exchange = () => Promise.reject(new Error("unexpected exchange"));
    const start = await begin(navigation("/dashboard", ""), context, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const response = await projectSessionResponse(
      navigation("/_vf/project-session?state=" + await sessionDigest(challenge), flow),
      context,
      exchange,
    );
    assertEquals(new URL(response!.headers.get("location")!).origin, "https://veryfront.org");
    assertEquals(response?.headers.getSetCookie(), [
      flow.split("=")[0] + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0",
    ]);
  });
  it("expires the previously installed proof when sign-in is required again", async () => {
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const flow = await begin(navigation("/dashboard", local), context, exchange);
    const challenge = new URL(flow!.headers.get("location")!).searchParams.get("code_challenge")!;
    const signedOut = await projectSessionResponse(
      navigation(
        "/_vf/project-session?state=" + await sessionDigest(challenge),
        local + "; " + flow!.headers.getSetCookie()[0]!.split(";")[0]!,
      ),
      context,
      exchange,
    );
    assertEquals(
      signedOut?.headers.getSetCookie().some((c) =>
        c.startsWith("__Host-authToken=;") && c.includes("Max-Age=0")
      ),
      true,
    );
  });
  it("keeps a public page available when the browser refuses the first flow cookie", async () => {
    const preview = { ...context, error: undefined };
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const first = await projectSessionResponse(
      navigation("/read?a=1&__vf_preview_anonymous=0"),
      preview,
      exchange,
    );
    const path = new URL(first!.headers.get("location")!);
    const withoutCookie = navigation(path.pathname + path.search);
    const fallback = await projectSessionResponse(withoutCookie, preview, exchange);
    assertEquals(fallback?.status, 302);
    const next = new URL(fallback!.headers.get("location")!);
    assertEquals(next.origin + next.pathname, origin + "/read");
    assertEquals(next.searchParams.get("a"), "1");
    assertEquals(next.searchParams.getAll("__vf_preview_anonymous"), ["1"]);
    assertEquals(
      await projectSessionResponse(navigation(next.pathname + next.search), preview, exchange),
      undefined,
    );
    assertEquals((await projectSessionResponse(withoutCookie, context, exchange))?.status, 400);
    path.searchParams.set("return", "//outside.invalid");
    assertEquals(
      (await projectSessionResponse(navigation(path.pathname + path.search), preview, exchange))
        ?.status,
      400,
    );
    path.searchParams.set("return", "//[");
    assertEquals(
      (await projectSessionResponse(navigation(path.pathname + path.search), preview, exchange))
        ?.status,
      400,
    );
  });
  it("keeps optional exchange failures anonymous while a protected gate stays closed", async () => {
    const preview = { ...context, error: undefined };
    for (
      const [exchange, status] of [[() => Promise.resolve(null), 401], [
        () => Promise.reject(new Error("unavailable")),
        503,
      ]] as const
    ) {
      const start = await begin(navigation("/story?q=1"), preview, exchange);
      const challenge = new URL(start!.headers.get("location")!).searchParams.get(
        "code_challenge",
      )!;
      const cookie = start!.headers.getSetCookie()[0]!.split(";")[0]!;
      const callback = navigation(
        "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
        shared + "; " + cookie,
      );
      const fallback = await projectSessionResponse(callback, preview, exchange);
      assertEquals(fallback?.headers.get("location"), origin + "/story?q=1");
      assertEquals(fallback!.headers.getSetCookie()[0]!.includes("Max-Age=0"), true);
      const anonymous = fallback!.headers.getSetCookie()[1]!.split(";")[0]!;
      assertEquals(anonymous.startsWith("__Host-projectFlow-anonymous="), true);
      assertEquals(
        await projectSessionResponse(
          navigation("/story?q=1", shared + "; " + anonymous),
          preview,
          exchange,
        ),
        undefined,
      );
      const denied = await projectSessionResponse(callback, context, exchange);
      assertEquals(denied?.status, status);
      const cleared = denied!.headers.getSetCookie();
      assertEquals(cleared.length, 1);
      assertEquals(cleared[0]!.split("=")[0], cookie.split("=")[0]);
      assertEquals(cleared[0]!.includes("Max-Age=0"), true);
    }
  });
  it("uses the preview protection status when only the callback has a session", async () => {
    const preview = { ...context, error: undefined };
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const start = await begin(navigation("/story", mixed), preview, exchange, local);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = navigation(
      "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
      local + "; " + flow,
    );
    const verified = { ...preview, hasProjectSession: true };
    const protectedResult = await projectSessionResponse(
      callback,
      { ...verified, discloseSourceSnapshot: true },
      exchange,
    );
    assertEquals(protectedResult?.status, 503);
    assertEquals(protectedResult?.headers.getSetCookie().length, 1);
    const fallback = await projectSessionResponse(callback, verified, exchange);
    assertEquals(fallback?.status, 302);
    assertEquals(fallback?.headers.get("location"), origin + "/story");
    const anonymous = fallback!.headers.getSetCookie()[1]!.split(";")[0]!;
    assertEquals(
      await projectSessionResponse(
        navigation("/story", shared + "; " + anonymous),
        preview,
        exchange,
      ),
      undefined,
    );
  });
  it("lets a successful overlapping exchange replace an anonymous fallback", async () => {
    const preview = { ...context, error: undefined };
    const exchange = () =>
      Promise.resolve({ token: "proof", expires_in: 300, sessionDigest: "d".repeat(43) });
    const flows = await Promise.all(["/first", "/second"].map(async (path) => {
      const start = await begin(navigation(path), preview, exchange);
      const challenge = new URL(start!.headers.get("location")!).searchParams.get(
        "code_challenge",
      )!;
      return {
        callback: "/_vf/project-session?code=" + "s".repeat(43) + "&state=" +
          await sessionDigest(challenge),
        flow: start!.headers.getSetCookie()[0]!.split(";")[0]!,
      };
    }));
    const first = await projectSessionResponse(
      navigation(flows[0]!.callback, shared + "; " + flows[0]!.flow),
      preview,
      () => Promise.resolve(null),
    );
    const anonymous = first!.headers.getSetCookie()[1]!.split(";")[0]!;
    const second = await projectSessionResponse(
      navigation(flows[1]!.callback, shared + "; " + flows[1]!.flow + "; " + anonymous),
      preview,
      exchange,
    );
    assertEquals(
      second?.headers.getSetCookie().some((v) => v.startsWith("__Host-authToken=proof~")),
      true,
    );
  });
  it("keeps a successful sign-in when an in-flight anonymous response arrives last", async () => {
    const preview = { ...context, error: undefined };
    const pending = Promise.withResolvers<null>();
    const exchange = () => pending.promise;
    const start = await begin(navigation("/slow"), preview, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const slow = projectSessionResponse(
      navigation(
        "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
        shared + "; " + flow,
      ),
      preview,
      exchange,
    );
    const fast = await begin(navigation("/fast"), preview, exchange);
    const fastChallenge = new URL(fast!.headers.get("location")!).searchParams.get(
      "code_challenge",
    )!;
    const signedIn = await projectSessionResponse(
      navigation(
        "/_vf/project-session?code=" + "f".repeat(43) + "&state=" +
          await sessionDigest(fastChallenge),
        shared + "; " + fast!.headers.getSetCookie()[0]!.split(";")[0]!,
      ),
      preview,
      () =>
        Promise.resolve({ token: "host-fixture", expires_in: 300, sessionDigest: "d".repeat(43) }),
    );
    const proof = signedIn!.headers.getSetCookie()[1]!.split(";")[0]!;
    assertEquals(proof.startsWith("__Host-authToken=host-fixture~"), true);
    pending.resolve(null);
    const fallback = await slow;
    assertEquals(fallback?.headers.get("location"), origin + "/slow");
    const cookies = fallback!.headers.getSetCookie();
    assertEquals(cookies.some((value) => value.startsWith("__Host-authToken=")), false);
    const retry = cookies[1]!.split(";")[0]!;
    assertEquals(stripUserTokenCookie(proof + "; " + retry), undefined);
    assertEquals(extractUserToken(proof + "; " + retry), extractUserToken(proof));
    assertEquals(
      await projectSessionResponse(navigation("/slow", shared + "; " + retry), preview, exchange),
      undefined,
    );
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
      return {
        token: "signed-proof",
        expires_in: 100,
        sessionDigest: await sessionDigest("fixture"),
      };
    };
    const start = await begin(
      navigation("//attacker.invalid/page?a=b", ""),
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
  it("refuses a stale code after sign-out or an account switch", async () => {
    const exchange = async () => ({
      token: "old",
      expires_in: 300,
      sessionDigest: await sessionDigest("legacy-fixture"),
    });
    const start = await begin(navigation("/page"), context, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = "/_vf/project-session?code=" + "s".repeat(43) + "&state=" +
      await sessionDigest(challenge);
    for (const cookie of [flow, flow + "; authToken=new"]) {
      const response = await projectSessionResponse(
        navigation(callback, cookie),
        context,
        exchange,
      );
      assertEquals(response?.status, 409);
      assertEquals(response?.headers.getSetCookie(), [
        flow.split("=")[0] + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0",
      ]);
    }
    const current = await projectSessionResponse(
      navigation(callback, flow + "; authToken=new; " + local),
      { ...context, error: undefined, hasProjectSession: true },
      exchange,
    );
    assertEquals(current?.headers.getSetCookie().map((v) => v.split("=")[0]), [flow.split("=")[0]]);
    const paired = await projectSessionResponse(
      navigation(callback, flow + "; " + shared + "; authToken=extra"),
      context,
      exchange,
    );
    assertEquals(paired?.headers.get("location"), origin + "/page");
    // A surviving cookie for the former account cannot authorize the
    // newly arrived account. Only clear this flow and recheck on return.
    assertEquals(paired?.headers.getSetCookie(), [
      flow.split("=")[0] + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0",
    ]);
  });
  it("returns an anonymous preview once when a legacy cookie applies only to the initial path", async () => {
    const preview = { ...context, error: undefined };
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const start = await begin(navigation("/dashboard"), preview, exchange, "");
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const response = await projectSessionResponse(
      navigation("/_vf/project-session?state=" + await sessionDigest(challenge), flow),
      preview,
      exchange,
    );
    const anonymous = response!.headers.getSetCookie().find((v) =>
      v.startsWith("__Host-projectFlow-anonymous=")
    )!.split(";")[0]!;
    assertEquals(
      await projectSessionResponse(
        navigation("/dashboard", shared + "; " + anonymous),
        preview,
        exchange,
      ),
      undefined,
    );
  });
  it("preserves the host proof when a second tab finishes anonymously", async () => {
    const exchange = () => Promise.reject(new Error("exchange unavailable"));
    const start = await begin(navigation("/second"), context, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!.split(";")[0]!;
    const response = await projectSessionResponse(
      navigation(
        "/_vf/project-session?state=" + await sessionDigest(challenge),
        flow + "; " + local,
      ),
      { ...context, error: undefined, hasProjectSession: true },
      exchange,
    );
    assertEquals(response?.headers.get("location"), origin + "/second");
    assertEquals(response?.headers.getSetCookie().map((v) => v.split("=")[0]), [
      flow.split("=")[0],
    ]);
  });
  it("allows embedded previews to complete the host-only exchange", async () => {
    const frame = (path: string, cookie: string) =>
      new Request(origin + path, {
        headers: {
          cookie,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "cross-site",
        },
      });
    const exchange = () =>
      Promise.resolve({ token: "proof", sessionDigest: "d".repeat(43), expires_in: 300 });
    const start = await begin(frame("/frame", ""), context, exchange);
    const challenge = new URL(start!.headers.get("location")!).searchParams.get("code_challenge")!;
    const flow = start!.headers.getSetCookie()[0]!;
    const response = await projectSessionResponse(
      frame(
        "/_vf/project-session?code=" + "s".repeat(43) + "&state=" + await sessionDigest(challenge),
        flow.split(";")[0]!,
      ),
      context,
      exchange,
    );
    assertEquals(response?.headers.get("location"), origin + "/frame");
    for (const cookie of [flow, ...response!.headers.getSetCookie()]) {
      assertEquals(
        cookie.includes("SameSite=None") && cookie.includes("Secure") &&
          cookie.includes("HttpOnly") && !cookie.includes("Domain="),
        true,
      );
    }
  });
  it("finishes overlapping navigations in either order", async () => {
    const exchange = () =>
      Promise.resolve({ token: "proof", sessionDigest: "d".repeat(43), expires_in: 3600 });
    const flows = await Promise.all(["/first", "/second"].map(async (path) => {
      const start = await begin(navigation(path, ""), context, exchange);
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
    for (const { path, state } of flows.toReversed()) {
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
