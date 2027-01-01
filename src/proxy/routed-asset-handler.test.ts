import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ProxyContext } from "./handler.ts";
import { handleRoutedAssetRequest, parseRoutedAssets } from "./routed-asset-handler.ts";
import { computeHashBytes } from "#veryfront/utils/hash-utils.ts";

const bytes = new TextEncoder().encode("export default 1;");
const hash = await computeHashBytes(bytes);
const url = new URL(`https://sample.example/_vf/assets/${hash}.js`);
const context = {
  token: "synthetic-token",
  projectId: "synthetic-project",
  isLocalProject: false,
} as ProxyContext;

function upstream(policy = "private, no-store"): Response {
  return new Response(bytes, {
    headers: {
      "Content-Type": "text/javascript",
      "Cache-Control": policy,
      "X-Veryfront-Asset-Protocol": "1",
    },
  });
}

describe("routed asset responses", () => {
  it("parses the operator switch", () => {
    for (const raw of [undefined, "", "false"]) assertEquals(parseRoutedAssets(raw), false);
    assertEquals(parseRoutedAssets("true"), true);
    assertThrows(() => parseRoutedAssets("yes"), TypeError);
  });

  it("evaluates each routed request before reading bytes", async () => {
    let calls = 0;
    let reads = 0;
    const options = {
      apiBaseUrl: "https://api.example/v1",
      resolveContext: async () =>
        ++calls === 1 ? context : {
          ...context,
          error: { status: 403, message: "Unavailable" },
        },
      fetchImpl: (() => {
        reads++;
        return Promise.resolve(upstream());
      }) as typeof fetch,
    };
    const first = await handleRoutedAssetRequest(new Request(url), url, options);
    assertEquals(first?.status, 200);
    assertEquals(first?.headers.get("cache-control"), "private, no-store");
    const second = await handleRoutedAssetRequest(
      new Request(url, {
        headers: { "If-None-Match": hash },
      }),
      url,
      options,
    );
    assertEquals(second?.status, 403);
    assertEquals(second?.headers.get("cache-control"), "no-store");
    assertEquals(reads, 1);
    assertEquals(calls, 2);
  });

  it("uses the resolved project and credential with the configured API prefix", async () => {
    const response = await handleRoutedAssetRequest(new Request(url), url, {
      apiBaseUrl: "https://api.example/v1",
      resolveContext: async () => context,
      fetchImpl: ((input, init) => {
        assertEquals(
          String(input),
          `https://api.example/v1/release-assets/${hash}?project_id=synthetic-project`,
        );
        assertEquals(new Headers(init?.headers).get("authorization"), "Bearer synthetic-token");
        assertEquals(init?.redirect, "error");
        return Promise.resolve(upstream("public, max-age=31536000, immutable"));
      }) as typeof fetch,
    });
    assertEquals(response?.status, 200);
    assertEquals(response?.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assertEquals(await response?.text(), "export default 1;");
  });

  it("validates returned bytes and content types", async () => {
    for (
      const upstreamResponse of [
        new Response("other", {
          headers: { "Content-Type": "text/javascript", "X-Veryfront-Asset-Protocol": "1" },
        }),
        new Response(bytes, {
          headers: { "Content-Type": "text/html", "X-Veryfront-Asset-Protocol": "1" },
        }),
      ]
    ) {
      const response = await handleRoutedAssetRequest(new Request(url), url, {
        apiBaseUrl: "https://api.example",
        resolveContext: async () => context,
        fetchImpl: (() => Promise.resolve(upstreamResponse)) as typeof fetch,
      });
      assertEquals(response?.status, 502);
      assertEquals(response?.headers.get("cache-control"), "no-store");
    }
  });

  it("retains HEAD semantics", async () => {
    const response = await handleRoutedAssetRequest(new Request(url, { method: "HEAD" }), url, {
      apiBaseUrl: "https://api.example",
      resolveContext: async () => context,
      fetchImpl: (() => Promise.resolve(upstream())) as typeof fetch,
    });
    assertEquals(response?.status, 200);
    assertEquals(await response?.text(), "");
    assertEquals(response?.headers.get("content-length"), String(bytes.byteLength));
  });
});

describe("routed asset page responses", () => {
  it("retains the page redirect", async () => {
    const response = await handleRoutedAssetRequest(new Request(url), url, {
      apiBaseUrl: "https://api.example",
      resolveContext: async () => ({
        ...context,
        error: {
          status: 401,
          message: "Sign in",
          redirectUrl: "https://studio.example/sign-in",
        },
      }),
    });
    assertEquals(response?.status, 302);
    assertEquals(response?.headers.get("location"), "https://studio.example/sign-in");
    assertEquals(response?.headers.get("cache-control"), "no-store");
  });

  it("retains self-contained page styling", async () => {
    const response = await handleRoutedAssetRequest(
      new Request(url, {
        headers: { Accept: "text/html" },
      }),
      url,
      {
        apiBaseUrl: "https://api.example",
        resolveContext: async () => ({
          ...context,
          error: {
            status: 403,
            message: "Unavailable",
            switchAccountUrl: "https://studio.example/sign-in",
          },
        }),
      },
    );
    assertEquals(response?.status, 403);
    const html = await response!.text();
    assertStringIncludes(html, "<style>");
    assertEquals(html.includes("/_vf/assets/"), false);
  });
});

it("serves routed stylesheet responses", async () => {
  const css = new TextEncoder().encode("body { color: blue; }");
  const cssHash = await computeHashBytes(css);
  const cssUrl = new URL(`https://sample.example/_vf/assets/${cssHash}.css`);
  const response = await handleRoutedAssetRequest(new Request(cssUrl), cssUrl, {
    apiBaseUrl: "https://api.example",
    resolveContext: async () => context,
    fetchImpl: (() =>
      Promise.resolve(
        new Response(css, {
          headers: {
            "Content-Type": "text/css",
            "Cache-Control": "private, no-store",
            "X-Veryfront-Asset-Protocol": "1",
          },
        }),
      )) as typeof fetch,
  });
  assertEquals(response?.status, 200);
  assertEquals(response?.headers.get("content-type"), "text/css");
  assertEquals(response?.headers.get("cache-control"), "private, no-store");
  assertEquals(await response?.text(), "body { color: blue; }");
});

it("requires the routed upstream protocol", async () => {
  const response = await handleRoutedAssetRequest(new Request(url), url, {
    apiBaseUrl: "https://api.example",
    resolveContext: async () => context,
    fetchImpl: (() =>
      Promise.resolve(
        new Response(bytes, {
          headers: {
            "Content-Type": "text/javascript",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        }),
      )) as typeof fetch,
  });
  assertEquals(response?.status, 502);
  assertEquals(response?.headers.get("cache-control"), "no-store");
});
