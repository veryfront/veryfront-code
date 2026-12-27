import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { createProxyErrorResponse, isBrowserNavigation } from "./error-response.ts";
import { createProxyAuthRedirectBuilder } from "./proxy-access-control.ts";

const PAGE_URL = "https://secret-project.preview.veryfront.com/admin/billing?plan=pro";
const SWITCH_ACCOUNT_URL = createProxyAuthRedirectBuilder()(new URL(PAGE_URL));
const ACCESS_DENIED = {
  status: 403,
  message: "Access denied",
  switchAccountUrl: SWITCH_ACCOUNT_URL,
};
const ACCESS_DENIED_JSON = JSON.stringify({ error: "Access denied", status: 403 });

function request(headers: Record<string, string>, method = "GET"): Request {
  return new Request(PAGE_URL, { method, headers });
}

/** Undo HTML attribute escaping, to compare a written link with its source. */
function unescapeAttribute(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((match) =>
    unescapeAttribute(match[1]!)
  );
}

describe("createProxyErrorResponse", () => {
  it("renders a not found HTML page for missing preview projects", async () => {
    const response = createProxyErrorResponse({
      status: 404,
      message: "Preview project not found",
      slug: "project-not-found",
    });

    assertEquals(response.status, 404);
    assertEquals(response.headers.get("Content-Type"), "text/html; charset=utf-8");
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");

    const body = await response.text();
    assertStringIncludes(body, "<title>404 Not Found");
    assertStringIncludes(body, "The page you requested could not be found.");
    assertStringIncludes(body, 'class="logomark"');
    assertStringIncludes(body, '<html lang="en" class="light">');
    assertEquals(body.includes("<a "), false, "the 404 page offers no link");
    assertEquals(
      body.includes("Preview project not found"),
      false,
      "the 404 page must not echo the internal error message",
    );
  });

  it("renders the same not found HTML page for a missing release", async () => {
    const response = createProxyErrorResponse({
      status: 502,
      message: "Release not found for project",
      slug: "release-not-found",
    });

    assertEquals(response.status, 404);
    assertEquals(response.headers.get("Content-Type"), "text/html; charset=utf-8");
    assertEquals(response.headers.get("Cache-Control"), "no-store");

    const body = await response.text();
    assertStringIncludes(body, "<title>404 Not Found");
    assertStringIncludes(body, "The page you requested could not be found.");
    assertStringIncludes(body, 'class="logomark"');
    assertStringIncludes(body, '<html lang="en" class="light">');
    assertEquals(body.includes("<a "), false, "the 404 page offers no link");
    assertEquals(
      body.includes("Release not found for project"),
      false,
      "the 404 page must not echo the internal error message",
    );
  });

  it("preserves sign-in redirects for protected projects", () => {
    const response = createProxyErrorResponse({
      status: 302,
      message: "Authentication required",
      redirectUrl: "https://veryfront.com/sign-in?from=%2F",
    });

    assertEquals(response.status, 302);
    assertEquals(response.headers.get("Location"), "https://veryfront.com/sign-in?from=%2F");
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(response.headers.get("Referrer-Policy"), "no-referrer");
  });

  it("keeps generic errors as JSON", async () => {
    const response = createProxyErrorResponse({
      status: 502,
      message: "Failed to authenticate preview request",
    });

    assertEquals(response.status, 502);
    assertEquals(response.headers.get("Content-Type"), "application/json; charset=utf-8");
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
    assertEquals(
      await response.text(),
      JSON.stringify({
        error: "Failed to authenticate preview request",
        status: 502,
      }),
    );
  });
  describe("a signed-in visitor the access gate refused", () => {
    const navigations: Array<[string, Request]> = [
      ["Sec-Fetch-Mode: navigate", request({ "Sec-Fetch-Mode": "navigate", Accept: "*/*" })],
      [
        "a form post navigation",
        request({ "Sec-Fetch-Mode": "navigate", Accept: "text/html" }, "POST"),
      ],
      [
        "a browser Accept header without fetch metadata",
        request({ Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }),
      ],
      ["HEAD preferring HTML", request({ Accept: "text/html, application/json;q=0.5" }, "HEAD")],
    ];

    for (const [name, req] of navigations) {
      it(`draws the page for ${name}`, async () => {
        const response = createProxyErrorResponse(ACCESS_DENIED, req);

        assertEquals(response.status, 403);
        assertEquals(response.headers.get("Content-Type"), "text/html; charset=utf-8");
        assertEquals(response.headers.get("Cache-Control"), "no-store");
        assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
        assertEquals(response.headers.get("Vary"), "Accept");
        assertEquals(response.headers.get("Location"), null);

        const body = await response.text();
        assertStringIncludes(body, "<title>403 ");
        assertStringIncludes(body, 'class="logomark"');
        assertStringIncludes(body, '<html lang="en" class="light">');
        assertStringIncludes(body, ">Switch account</a>");
        assertEquals(hrefs(body), [SWITCH_ACCOUNT_URL], "one link, the redirect builder's");
      });
    }

    const apiRequests: Array<[string, Request | undefined]> = [
      ["no request (WebSocket upgrade path)", undefined],
      ["fetch() asking for HTML", request({ "Sec-Fetch-Mode": "cors", Accept: "text/html" })],
      ["same-origin fetch", request({ "Sec-Fetch-Mode": "same-origin", Accept: "*/*" })],
      ["a client that accepts anything", request({ Accept: "*/*" })],
      ["a client with no Accept header", request({})],
      ["a JSON client", request({ Accept: "application/json" })],
      ["JSON preferred over HTML", request({ Accept: "application/json, text/html;q=0.9" })],
      ["HTML refused outright", request({ Accept: "text/html;q=0, */*" })],
      ["a POST without fetch metadata", request({ Accept: "text/html" }, "POST")],
    ];

    for (const [name, req] of apiRequests) {
      it(`keeps the JSON body for ${name}`, async () => {
        const response = createProxyErrorResponse(ACCESS_DENIED, req);

        assertEquals(response.status, 403);
        assertEquals(response.headers.get("Content-Type"), "application/json; charset=utf-8");
        assertEquals(response.headers.get("Cache-Control"), "no-store");
        assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
        assertEquals(response.headers.get("Vary"), "Accept");
        assertEquals(await response.text(), ACCESS_DENIED_JSON);
      });
    }

    it("says nothing about what is behind the address", async () => {
      const response = createProxyErrorResponse(
        ACCESS_DENIED,
        request({ "Sec-Fetch-Mode": "navigate" }),
      );
      const body = await response.text();

      // The address appears once, percent-encoded inside the sign-in link, and
      // nowhere as text: no host, project name, path or query.
      const withoutLink = body.replace(/<a\b[^>]*>/g, "");
      for (
        const detail of ["secret-project", "preview", "admin", "billing", "plan", "Access denied"]
      ) {
        assertEquals(withoutLink.includes(detail), false, `page shows "${detail}"`);
      }
      assertEquals(/project|environment|owner|member/i.test(withoutLink), false);
    });

    it("drops the button rather than link anywhere but an HTTPS address", async () => {
      for (
        const switchAccountUrl of [
          "javascript:alert(1)",
          "http://veryfront.com/sign-in",
          "//evil.example/sign-in",
          "/sign-in",
          "https://user:pass@veryfront.com/sign-in",
          'https://veryfront.com/"><script>alert(1)</script>',
        ]
      ) {
        const response = createProxyErrorResponse(
          { ...ACCESS_DENIED, switchAccountUrl },
          request({ "Sec-Fetch-Mode": "navigate" }),
        );
        const body = await response.text();

        assertEquals(response.status, 403);
        assertEquals(body.includes("<script>alert(1)"), false, switchAccountUrl);
        for (const href of hrefs(body)) {
          const link = new URL(href);
          assertEquals(link.protocol, "https:", switchAccountUrl);
          assertEquals(link.host, "veryfront.com", switchAccountUrl);
          assertEquals(link.username + link.password, "", switchAccountUrl);
        }
      }
    });

    it("leaves a 403 from anywhere else as JSON, even for a navigation", async () => {
      const response = createProxyErrorResponse(
        { status: 403, message: "Access denied" },
        request({ "Sec-Fetch-Mode": "navigate", Accept: "text/html" }),
      );

      assertEquals(response.headers.get("Content-Type"), "application/json; charset=utf-8");
      assertEquals(await response.text(), ACCESS_DENIED_JSON);
    });

    it("lets fetch metadata decide whenever a browser sends it", () => {
      assertEquals(isBrowserNavigation(request({ "Sec-Fetch-Mode": "Navigate" })), true);
      assertEquals(
        isBrowserNavigation(request({ "Sec-Fetch-Mode": "no-cors", Accept: "text/html" })),
        false,
      );
    });
  });
});
