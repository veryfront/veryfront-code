import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  getProjectReact,
  getReactDOMServer,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

// Deno's browser renderer owns a process-lifetime MessageChannel. Node must
// load its renderer inside the fixture's environment, alongside its JSX runtime.
if (isDeno) await Promise.all([getProjectReact(), getReactDOMServer()]);

const origin = "https://installed.example.test";
const allowedOrigin = "https://client.example.test";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId: "release-one" },
  binding: { allocationId: "allocation-one", invocationId: "invocation-one", generation: 1 },
  environmentId: "environment-one",
  configurationId: "configuration-one",
};
const configuration = {
  projectId: "project-one",
  projectSlug: "project-one",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application surfaces", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-surfaces-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    await mkdir(`${projectDir}/pages/.secret`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" }, security: { cors: { origin: ["${allowedOrigin}"] } } };`,
    );
    await writeTextFile(
      `${projectDir}/pages/index.tsx`,
      "export default function Home() { return <h1>Installed application home</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/pages/.secret/page.tsx`,
      "export default function HiddenPage() { return <h1>Hidden installed page content</h1>; }",
    );
    await writeTextFile(
      `${projectDir}/pages/api/echo.ts`,
      `export function GET(ctx) { return Response.json({ method: "GET", query: ctx.query.get("q") }); }
       export async function POST(ctx) { return Response.json({ method: "POST", body: await ctx.request.text() }); }`,
    );
    await writeTextFile(
      `${projectDir}/pages/api/stream.ts`,
      `const streams = new Map();
       export function GET(ctx) {
         const id = ctx.query.get("id");
         const action = ctx.query.get("action");
         if (action === "state") {
           const { emitted, closed, canceled, reason } = streams.get(id);
           return Response.json({ emitted, closed, canceled, reason });
         }
         if (action === "finish") {
           const state = streams.get(id);
           for (const chunk of ["second café\\n", "last\\n"]) {
             state.controller.enqueue(new TextEncoder().encode(chunk));
             state.emitted++;
           }
           state.controller.close();
           state.closed = true;
           return new Response(null, { status: 204 });
         }
         const state = { emitted: 0, closed: false, canceled: false, reason: null };
         streams.set(id, state);
         const body = new ReadableStream({
           start(controller) {
             state.controller = controller;
             controller.enqueue(new TextEncoder().encode("first\\n"));
             state.emitted++;
           },
           cancel(reason) {
             state.canceled = true;
             state.reason = reason;
           }
         });
         return new Response(body, { status: 206, headers: { "content-type": "text/plain; charset=utf-8" } });
       }`,
    );
    await writeTextFile(
      `${projectDir}/middleware.ts`,
      `export default async function middleware(ctx, next) {
        const response = await next();
        response?.headers.set("x-installed-middleware", "applied");
        return response;
      }`,
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation,
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
  });

  afterAll(async () => {
    try {
      await runtime?.close();
    } finally {
      const { projectIsolation } = await import(
        "#veryfront/server/runtime-handler/project-isolation.ts"
      );
      projectIsolation.shutdown();
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  it("serves the fixture page as HTML with the project middleware header", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(response.status, 200);
    assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertStringIncludes(await response.text(), "Installed application home");
  });

  it("serves fresh nonce-bearing release HTML even for a matching page ETag", async () => {
    // The installed runtime uses bootstrapProd and a fixed release source. Its
    // response nonce disables the nonce-free SSR 304 branch, even in release mode.
    const request = (etag?: string) =>
      runtime.handle(
        new Request(`${origin}/`, {
          headers: {
            accept: "text/html",
            origin: allowedOrigin,
            ...(etag ? { "if-none-match": etag } : {}),
          },
        }),
      );
    async function assertPage(response: Response): Promise<string> {
      assertEquals(response.status, 200);
      assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
      assert(response.headers.get("etag"), "Expected the installed release page to carry an ETag");
      assertEquals(response.headers.get("access-control-allow-origin"), allowedOrigin);
      assertEquals(response.headers.get("x-installed-middleware"), "applied");
      const csp = [
        response.headers.get("content-security-policy"),
        response.headers.get("content-security-policy-report-only"),
      ].join(" ");
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      assert(nonce, "Expected a response nonce in the page CSP");
      const html = await response.text();
      assertStringIncludes(html, "Installed application home");
      assertStringIncludes(html, `nonce="${nonce}"`);
      return nonce;
    }

    const first = await request();
    const firstNonce = await assertPage(first);
    const etag = first.headers.get("etag")!;

    const matching = await request(etag);
    assertEquals(matching.headers.get("etag"), etag, "Expected a stable page ETag across nonces");
    assert((await assertPage(matching)) !== firstNonce, "Expected a fresh nonce on revalidation");

    const different = await request('"different-page-etag"');
    await assertPage(different);
  });

  it("hides /.secret/page like an unknown page without serving its content", async () => {
    const path = "/.secret/page";
    const hidden = await runtime.handle(
      new Request(`${origin}${path}`, { headers: { accept: "text/html" } }),
    );
    const hiddenBody = await hidden.text();
    const unknown = await runtime.handle(
      new Request(`${origin}/unknown-page`, { headers: { accept: "text/html" } }),
    );
    await unknown.text();
    assertEquals(hidden.status, unknown.status, `${path} must answer like an unknown page`);
    assert(
      !hiddenBody.includes("Hidden installed page content"),
      `${path} must not serve the hidden page's rendered content`,
    );
  });

  it("answers page HEAD with GET's status and content type and no body", async () => {
    const get = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    assertEquals(get.status, 200);
    assertStringIncludes(get.headers.get("content-type") ?? "", "text/html");
    assertStringIncludes(await get.text(), "Installed application home");

    const head = await runtime.handle(
      new Request(`${origin}/`, { method: "HEAD", headers: { accept: "text/html" } }),
    );
    assertEquals(head.status, get.status);
    assertEquals(head.headers.get("content-type"), get.headers.get("content-type"));
    assertEquals(await head.text(), "");
  });

  it("serves the fixture API GET with its query and middleware header", async () => {
    const response = await runtime.handle(new Request(`${origin}/api/echo?q=installed`));
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(await response.json(), { method: "GET", query: "installed" });
  });

  it("redirects doubled-slash page GET and HEAD paths but lets POST fall through", async () => {
    const url = `${origin}//?x=1`;
    for (const method of ["GET", "HEAD"]) {
      const response = await runtime.handle(
        new Request(url, { method, headers: { accept: "text/html" }, redirect: "manual" }),
      );
      assertEquals(response.status, 308, method);
      assertEquals(response.headers.get("location"), "/?x=1", method);
      assertEquals(
        response.headers.get("cache-control"),
        "no-cache, no-store, must-revalidate",
        method,
      );
      assertEquals(response.headers.get("x-installed-middleware"), "applied", method);
      await response.arrayBuffer();
    }

    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await page.text();
    const headers = csrfMutationHeadersFor(url, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin, accept: "text/html" } });
    assert(headers.has("x-csrf-token"), "Page must issue a CSRF token for the mutation");
    const response = await runtime.handle(new Request(url, { method: "POST", headers }));
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("location"), null);
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    await response.arrayBuffer();
  });

  it("echoes a POST body using the CSRF cookies issued by the page", async () => {
    const page = await runtime.handle(
      new Request(`${origin}/`, { headers: { accept: "text/html" } }),
    );
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await page.text();
    const headers = csrfMutationHeadersFor(`${origin}/api/echo`, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin, "content-type": "text/plain" } });
    assert(headers.has("x-csrf-token"), "Page must issue a CSRF token for the mutation");
    const response = await runtime.handle(
      new Request(`${origin}/api/echo`, {
        method: "POST",
        headers,
        body: "installed body with unicode: café",
      }),
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("x-installed-middleware"), "applied");
    assertEquals(await response.json(), {
      method: "POST",
      body: "installed body with unicode: café",
    });
  });

  it("answers preflight with the configured CORS origin and exported methods", async () => {
    const response = await runtime.handle(
      new Request(`${origin}/api/echo`, {
        method: "OPTIONS",
        headers: { origin: allowedOrigin, "access-control-request-method": "POST" },
      }),
    );
    assertEquals(response.status, 204);
    assertEquals(response.headers.get("access-control-allow-origin"), allowedOrigin);
    assertEquals(response.headers.get("access-control-allow-methods"), "GET, HEAD, POST, OPTIONS");
    await response.arrayBuffer();
  });

  it("rejects an aborted application request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Synthetic caller abort"));
    await assertRejects(
      () => runtime.handle(new Request(`${origin}/api/echo`, { signal: controller.signal })),
      Error,
      "Synthetic caller abort",
    );
  });

  it("delivers the first API chunk before the fixture emits the rest", async () => {
    const url = `${origin}/api/stream?id=complete`;
    // This deadline fails a buffering regression instead of leaving the suite hung.
    const caller = new AbortController();
    const deadline = setTimeout(() => caller.abort(new Error("Stream did not progress")), 10_000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await runtime.handle(new Request(url, { signal: caller.signal }));
      assertEquals(response.status, 206);
      assertEquals(response.headers.get("content-type"), "text/plain; charset=utf-8");
      assertEquals(response.headers.get("x-installed-middleware"), "applied");
      assert(response.body);
      reader = response.body.getReader();
      const first = await reader.read();
      assertEquals(first.done, false);
      const decoder = new TextDecoder();
      let body = decoder.decode(first.value, { stream: true });
      assertEquals(body, "first\n");
      const state = await runtime.handle(
        new Request(`${url}&action=state`, { signal: caller.signal }),
      );
      assertEquals(await state.json(), {
        emitted: 1,
        closed: false,
        canceled: false,
        reason: null,
      });
      const finish = await runtime.handle(
        new Request(`${url}&action=finish`, { signal: caller.signal }),
      );
      assertEquals(finish.status, 204);
      await finish.arrayBuffer();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
      assertEquals(body, "first\nsecond café\nlast\n");
    } finally {
      clearTimeout(deadline);
      await reader?.cancel();
      reader?.releaseLock();
    }
  });

  it("propagates mid-stream body cancellation to the fixture producer", async () => {
    const url = `${origin}/api/stream?id=cancel`;
    const caller = new AbortController();
    const deadline = setTimeout(() => caller.abort(new Error("Stream did not cancel")), 10_000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await runtime.handle(new Request(url, { signal: caller.signal }));
      assertEquals(response.status, 206);
      assertEquals(response.headers.get("x-installed-middleware"), "applied");
      assert(response.body);
      reader = response.body.getReader();
      const first = await reader.read();
      assertEquals(first.done, false);
      assertEquals(new TextDecoder().decode(first.value), "first\n");
      await reader.cancel("Caller stopped reading");
      assertEquals(await reader.read(), { done: true, value: undefined });
      const state = await runtime.handle(
        new Request(`${url}&action=state`, { signal: caller.signal }),
      );
      assertEquals(await state.json(), {
        emitted: 1,
        closed: false,
        canceled: true,
        reason: "Caller stopped reading",
      });
    } finally {
      clearTimeout(deadline);
      await reader?.cancel();
      reader?.releaseLock();
    }
    // The following close case also verifies settlement after this cancellation.
  });

  it("settles on close, closes idempotently and rejects later requests", async () => {
    await runtime.close();
    await runtime.settled;
    await runtime.close();
    await assertRejects(
      () => runtime.handle(new Request(`${origin}/`, { headers: { accept: "text/html" } })),
      Error,
      "Installed application closed",
    );
  });
});
