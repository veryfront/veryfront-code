import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { filterProjectCookies } from "#veryfront/security/http/project-cookies.ts";
import { getHostedServiceTokenFromRequest } from "../agent/service/auth.ts";
import { parseProjectDomain } from "../server/utils/domain-parser.ts";
import { createProxyContextHeaders, type ProxyContext } from "./handler.ts";
import { checkProtectedProxyAccess } from "./proxy-access-control.ts";

const platform = "authToken=shared; __Host-authToken=host; __Host-projectFlow-tab=state";

function forwardedCookies(host: string, cookie: string) {
  const ctx: ProxyContext = {
    host,
    parsedDomain: parseProjectDomain(host),
    isLocalProject: false,
    contentSourceId: "fixture",
    environment: "production",
  };
  return createProxyContextHeaders(new Headers({ cookie }), ctx).get("cookie");
}

describe("platform cookies at the hosted project boundary", () => {
  it("keeps every platform cookie out of hosted project requests", () => {
    for (const host of ["demo.preview.veryfront.org", "demo.production.veryfront.com"]) {
      assertEquals(forwardedCookies(host, platform + "; theme=dark"), "theme=dark");
      assertEquals(forwardedCookies(host, platform), null);
    }
  });

  it("leaves a custom domain its own host-only cookies", () => {
    assertEquals(
      forwardedCookies("custom.example.invalid", platform),
      "__Host-authToken=host; __Host-projectFlow-tab=state",
    );
  });

  it("drops platform cookies a project tries to set and keeps its own", async () => {
    const headers = new Headers({ "content-type": "text/plain" });
    for (
      const pair of [
        "authToken=a; Domain=veryfront.org",
        "__Host-authToken=b",
        "__Host-projectFlow-tab=c",
        "theme=dark",
      ]
    ) headers.append("set-cookie", pair + "; Secure; Path=/");
    const filtered = filterProjectCookies(new Response("page", { status: 201, headers }));
    assertEquals(filtered.headers.getSetCookie(), ["theme=dark; Secure; Path=/"]);
    assertEquals(filtered.headers.get("content-type"), "text/plain");
    assertEquals([filtered.status, await filtered.text()], [201, "page"]);
  });

  it("does not log redirect parameters during authentication", async () => {
    const messages: string[] = [];
    const log = (msg: string, meta?: unknown) => messages.push(JSON.stringify([msg, meta]));
    for (const userToken of [undefined, "invalid"]) {
      const error = await checkProtectedProxyAccess({
        url: new URL("https://demo.preview.veryfront.org/page?code=private-value"),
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
    assertEquals(messages.length > 0, true);
    assertEquals(messages.some((message) => message.includes("private-value")), false);
  });

  it("uses the bearer when a request carries two session cookies", () => {
    const token = (cookie: string) =>
      getHostedServiceTokenFromRequest(
        new Request("https://service.example.invalid/", {
          headers: { cookie, authorization: "Bearer explicit" },
        }),
      );
    assertEquals(token("authToken=stale; theme=dark; authToken=other"), "explicit");
    assertEquals(token("theme=dark; authToken=only"), "only");
  });
});
