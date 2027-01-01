import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createProxyErrorResponse } from "./error-response.ts";
import { FakeTime } from "#std/testing/time";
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
  environmentProtected: false,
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
  it("answers a routed redirect with a bodyless status", async () => {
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
    assertEquals(response?.status, 401);
    assertEquals(response?.headers.get("location"), null);
    assertEquals(await response?.text(), "");
    assertEquals(response?.headers.get("cache-control"), "no-store");
  });

  it("keeps page styling separate from routed responses", async () => {
    const error = {
      status: 403,
      message: "Unavailable",
      switchAccountUrl: "https://studio.example/sign-in",
    };
    const response = await handleRoutedAssetRequest(
      new Request(url, { headers: { Accept: "text/html" } }),
      url,
      {
        apiBaseUrl: "https://api.example",
        resolveContext: async () => ({ ...context, error }),
      },
    );
    assertEquals(response?.status, 403);
    assertEquals(await response?.text(), "");
    const page = createProxyErrorResponse(
      error,
      new Request("https://sample.example/", { headers: { Accept: "text/html" } }),
    );
    const html = await page.text();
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

it("rejects unsupported upstream URL configurations before fetching", async () => {
  for (const apiBaseUrl of ["file:///tmp/fixture/", "https://user:pass@api.example/"]) {
    let reads = 0;
    const response = await handleRoutedAssetRequest(new Request(url), url, {
      apiBaseUrl,
      resolveContext: async () => context,
      fetchImpl: (() => {
        reads++;
        return Promise.resolve(upstream());
      }) as typeof fetch,
    });
    assertEquals(response?.status, 502);
    assertEquals(reads, 0);
  }
});

it("applies resolved environment response policy", async () => {
  const response = await handleRoutedAssetRequest(new Request(url), url, {
    apiBaseUrl: "https://api.example",
    resolveContext: async () => ({ ...context, environmentProtected: true }),
    fetchImpl: (() =>
      Promise.resolve(upstream("immutable,public,max-age=31536000"))) as typeof fetch,
  });
  assertEquals(response?.status, 200);
  assertEquals(response?.headers.get("cache-control"), "private, no-store");
});

it("recognizes equivalent immutable policy serialization", async () => {
  const response = await handleRoutedAssetRequest(new Request(url), url, {
    apiBaseUrl: "https://api.example",
    resolveContext: async () => context,
    fetchImpl: (() =>
      Promise.resolve(upstream("immutable,public,max-age=31536000"))) as typeof fetch,
  });
  assertEquals(response?.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

it("coalesces concurrent reads after resolving every caller", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let resolutions = 0;
  let reads = 0;
  const options = {
    apiBaseUrl: "https://api.example",
    resolveContext: () => {
      resolutions++;
      return Promise.resolve(context);
    },
    fetchImpl: (async () => {
      reads++;
      started.resolve();
      await release.promise;
      return upstream();
    }) as typeof fetch,
  };
  const requests = Array.from(
    { length: 64 },
    () => handleRoutedAssetRequest(new Request(url), url, options),
  );
  await started.promise;
  release.resolve();
  const responses = await Promise.all(requests);
  assertEquals(resolutions, 64);
  assertEquals(reads, 1);
  for (const response of responses) assertEquals(await response?.text(), "export default 1;");
  await handleRoutedAssetRequest(new Request(url), url, options);
  assertEquals(reads, 2);
});

it("separates distinct routed load identities", async () => {
  for (
    const alternate of [{ ...context, token: "other-synthetic-token" }, {
      ...context,
      projectId: "other-project",
    }]
  ) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let resolutions = 0;
    let reads = 0;
    const options = {
      apiBaseUrl: "https://api.example",
      resolveContext: () => Promise.resolve(++resolutions === 1 ? context : alternate),
      fetchImpl: (async () => {
        if (++reads === 2) started.resolve();
        await release.promise;
        return upstream();
      }) as typeof fetch,
    };
    const requests = [
      handleRoutedAssetRequest(new Request(url), url, options),
      handleRoutedAssetRequest(new Request(url), url, options),
    ];
    await started.promise;
    release.resolve();
    for (const response of await Promise.all(requests)) assertEquals(response?.status, 200);
    assertEquals(reads, 2);
  }
});

it("lets a surviving caller finish when a shared caller aborts", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  let loadSignal: AbortSignal | undefined;
  const options = {
    apiBaseUrl: "https://api.example",
    resolveContext: () => Promise.resolve(context),
    fetchImpl: (async (_input, init) => {
      loadSignal = init?.signal ?? undefined;
      started.resolve();
      await release.promise;
      return upstream();
    }) as typeof fetch,
  };
  const first = handleRoutedAssetRequest(
    new Request(url, { signal: controller.signal }),
    url,
    options,
  );
  const second = handleRoutedAssetRequest(new Request(url), url, options);
  await started.promise;
  controller.abort();
  assertEquals((await first)?.status, 499);
  assertEquals(loadSignal?.aborted, false);
  release.resolve();
  assertEquals((await second)?.status, 200);
});

it("reports bounded load admission with a retry hint", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let projects = 0;
  let reads = 0;
  const options = {
    apiBaseUrl: "https://api.example",
    resolveContext: () => Promise.resolve({ ...context, projectId: `project-${++projects}` }),
    fetchImpl: (async () => {
      if (++reads === 4) started.resolve();
      await release.promise;
      return upstream();
    }) as typeof fetch,
  };
  const requests = Array.from(
    { length: 260 },
    () => handleRoutedAssetRequest(new Request(url), url, options),
  );
  try {
    await started.promise;
    const response = await handleRoutedAssetRequest(new Request(url), url, options);
    assertEquals(response?.status, 503);
    assertEquals(response?.headers.get("retry-after"), "1");
    assertEquals(response?.headers.get("cache-control"), "no-store");
  } finally {
    release.resolve();
    for (const response of await Promise.all(requests)) assertEquals(response?.status, 200);
  }
});

it("uses conservative response policy for incomplete metadata", async () => {
  const response = await handleRoutedAssetRequest(new Request(url), url, {
    apiBaseUrl: "https://api.example",
    resolveContext: async () => ({ ...context, environmentProtected: undefined }),
    fetchImpl: (() =>
      Promise.resolve(upstream("public, max-age=31536000, immutable"))) as typeof fetch,
  });
  assertEquals(response?.status, 200);
  assertEquals(response?.headers.get("cache-control"), "private, no-store");
});

it("lets a later caller use its own deadline", async () => {
  using time = new FakeTime();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let loadSignal: AbortSignal | undefined;
  const options = {
    apiBaseUrl: "https://api.example",
    resolveContext: () => Promise.resolve(context),
    fetchImpl: (async (_input, init) => {
      loadSignal = init?.signal ?? undefined;
      started.resolve();
      await release.promise;
      return upstream();
    }) as typeof fetch,
  };
  const first = handleRoutedAssetRequest(new Request(url), url, options);
  await started.promise;
  time.tick(9000);
  const second = handleRoutedAssetRequest(new Request(url), url, options);
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  time.tick(1000);
  assertEquals((await first)?.status, 504);
  assertEquals(loadSignal?.aborted, false);
  release.resolve();
  assertEquals((await second)?.status, 200);
});
