import "#veryfront/schemas/_test-setup.ts";

import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  removeStickyCookieFromPublicCacheableResponse,
  withSourceSnapshotDisclosure,
} from "./response-headers.ts";

function getSetCookies(headers: Headers): string[] {
  const getSetCookie = headers.getSetCookie;
  if (typeof getSetCookie === "function") {
    return getSetCookie.call(headers);
  }

  const values: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() === "set-cookie") values.push(value);
  }
  return values;
}

describe("proxy response headers", () => {
  it("removes the load-balancer cookie from public page-data responses", async () => {
    const headers = new Headers({
      "Cache-Control": "public, max-age=60, stale-while-revalidate=1800",
      "Content-Type": "application/json",
    });
    headers.append("Set-Cookie", "lb=server-a; Path=/; HttpOnly; SameSite=Lax");

    const response = removeStickyCookieFromPublicCacheableResponse(
      new Response('{"ok":true}', { headers }),
    );

    assertEquals(getSetCookies(response.headers), []);
    assertEquals(await response.text(), '{"ok":true}');
  });

  it("preserves application cookies while removing lb on public cacheable responses", () => {
    const headers = new Headers({
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": "text/javascript",
    });
    headers.append("Set-Cookie", "lb=server-a; Path=/; HttpOnly");
    headers.append("Set-Cookie", "session=keep; Path=/; HttpOnly");

    const response = removeStickyCookieFromPublicCacheableResponse(
      new Response("export const ok = true;", { headers }),
    );

    assertEquals(getSetCookies(response.headers), ["session=keep; Path=/; HttpOnly"]);
  });

  it("removes the sticky cookie from an s-maxage only shared-cacheable response", () => {
    const headers = new Headers({
      "Cache-Control": "public, s-maxage=600",
      "Content-Type": "text/html",
    });
    headers.append("Set-Cookie", "lb=server-a; Path=/; HttpOnly");
    headers.append("Set-Cookie", "session=keep; Path=/; HttpOnly");

    const response = removeStickyCookieFromPublicCacheableResponse(
      new Response("html", { headers }),
    );

    assertEquals(
      getSetCookies(response.headers),
      ["session=keep; Path=/; HttpOnly"],
      "s-maxage marks the response shared-cacheable so lb must be stripped",
    );

    const zeroHeaders = new Headers({ "Cache-Control": "public, s-maxage=0" });
    zeroHeaders.append("Set-Cookie", "lb=server-a; Path=/; HttpOnly");
    const zeroResponse = removeStickyCookieFromPublicCacheableResponse(
      new Response("html", { headers: zeroHeaders }),
    );

    assertEquals(
      getSetCookies(zeroResponse.headers),
      ["lb=server-a; Path=/; HttpOnly"],
      "s-maxage=0 is not a shared-cacheable lifetime",
    );
  });

  it("leaves non-cacheable sticky-cookie responses untouched", () => {
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "Set-Cookie": "lb=server-a; Path=/; HttpOnly",
    });

    const response = removeStickyCookieFromPublicCacheableResponse(
      new Response("html", { headers }),
    );

    assertEquals(getSetCookies(response.headers), ["lb=server-a; Path=/; HttpOnly"]);
  });

  it("treats malformed or ambiguous cache lifetimes as non-cacheable", () => {
    for (
      const cacheControl of [
        "public, max-age=+60",
        "public, max-age=1e3",
        "public, max-age=0x10",
        "public, max-age=60, max-age=120",
        'public, max-age="60',
        "public=yes, max-age=60",
      ]
    ) {
      const response = removeStickyCookieFromPublicCacheableResponse(
        new Response("html", {
          headers: {
            "Cache-Control": cacheControl,
            "Set-Cookie": "lb=server-a; Path=/; HttpOnly",
          },
        }),
      );
      assertEquals(
        getSetCookies(response.headers),
        ["lb=server-a; Path=/; HttpOnly"],
        cacheControl,
      );
    }
  });

  it("parses quoted commas without inventing cache-control directives", () => {
    const response = removeStickyCookieFromPublicCacheableResponse(
      new Response("html", {
        headers: {
          "Cache-Control": 'extension="one,two", public, max-age="60"',
          "Set-Cookie": "lb=server-a; Path=/; HttpOnly",
        },
      }),
    );

    assertEquals(getSetCookies(response.headers), []);
  });

  it("strips the source snapshot header unless the request passed the preview gate", async () => {
    const rendered = () =>
      new Response("<html></html>", {
        status: 200,
        headers: { "x-veryfront-source-snapshot": "veryfront-source-snapshot-multiset-v1:abc" },
      });

    const stripped = withSourceSnapshotDisclosure(rendered(), false);
    const disclosed = withSourceSnapshotDisclosure(rendered(), true);

    assertEquals(stripped.headers.has("x-veryfront-source-snapshot"), false);
    assertEquals(stripped.status, 200);
    assertEquals(await stripped.text(), "<html></html>");
    assertEquals(
      disclosed.headers.get("x-veryfront-source-snapshot"),
      "veryfront-source-snapshot-multiset-v1:abc",
    );
  });
});
