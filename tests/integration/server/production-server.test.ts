/**
 * Production Server Tests
 *
 * Tests production server functionality:
 * - Static asset serving with caching headers
 * - App Router and Pages Router rendering
 * - API routes
 * - Security headers (CSP, CORS, etc.)
 * - Error handling
 * - Performance and concurrency
 */

import { ensureTestSchemaValidator } from "#veryfront/schemas/_test-setup.ts";

import { assert, assertEquals, assertExists } from "#veryfront/testing/assert";
import { join } from "#veryfront/compat/path";
import { afterAll, describe, it } from "#veryfront/testing/bdd";
import { mkdir, writeTextFile } from "#veryfront/testing/deno-compat";

import { restoreLogs } from "../../_helpers/log-guard.ts";
import { buildProduction } from "../../../src/build/production-build/index.ts";
import { createMockAdapter } from "../../../src/platform/adapters/mock.ts";
import { FSAdapterWrapper } from "../../../src/platform/adapters/fs/wrapper.ts";
import { MultiProjectFSAdapter } from "../../../src/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import type { RuntimeAdapter } from "../../../src/platform/adapters/base.ts";
import type { BootstrapResult } from "../../../src/server/bootstrap.ts";
import { startProductionServer } from "../../../src/server/production-server.ts";
import {
  isServerInitialized,
  setServerInitialized,
} from "../../../src/server/handlers/monitoring/health.handler.ts";
import {
  __resetServerShuttingDownForTests,
  markServerShuttingDown,
} from "../../../src/server/shutdown-state.ts";
import { TestDataFactory } from "../../fixtures/test-data-factory.ts";
import { withTestContext } from "../../_helpers/context.ts";
import { cleanupBundler } from "../../../src/rendering/cleanup.ts";
import { invalidateProjectMiddlewareCache } from "../../../src/server/runtime-handler/project-middleware.ts";
import { registerTailwindExtension } from "../../../src/html/styles-builder/__tests__/css-processor-setup.ts";
import { deleteEnv, getHostEnv, setEnv } from "../../../src/platform/compat/process.ts";

/**
 * Read the served policy from whichever header carries it. The platform floor
 * is served `-Report-Only` by default; a `security.csp` declaration,
 * `VERYFRONT_CSP`, or `VERYFRONT_CSP_ENFORCE` selects enforced delivery
 * instead. These fixtures declare none of those; the assertions below are about
 * policy content and nonce alignment, not delivery mode.
 */
/**
 * The complete policy, whichever header carries it.
 *
 * Both are served: the reported header carries the whole policy, and the
 * enforced one carries only the directives that bind. Callers here assert on
 * policy content, so the reported header is the one they want.
 */
function readCsp(headers: Headers): string | null {
  return headers.get("content-security-policy-report-only") ??
    headers.get("content-security-policy");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe(
  "ProductionServer",
  {
    sanitizeResources: false,
    sanitizeOps: false,
  },
  () => {
    afterAll(async () => {
      await cleanupBundler();
      restoreLogs();
    });

    describe(
      "Production Server - Static Assets",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("serves static files with correct headers", async () => {
          await withTestContext("prod-static-assets", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1" });

            await writeTextFile(
              join(context.projectDir, "public", "test.txt"),
              "This is a test static file",
            );
            await writeTextFile(
              join(context.projectDir, "public", "styles.css"),
              "body { margin: 0; }",
            );
            // The build now fails when it produces zero pages, so the static
            // asset fixture needs at least one route.
            await mkdir(join(context.projectDir, "pages"), { recursive: true });
            await writeTextFile(
              join(context.projectDir, "pages", "index.mdx"),
              "# Static Assets Fixture",
            );

            await registerTailwindExtension();
            await buildProduction({
              projectDir: context.projectDir,
              outputDir: join(context.projectDir, "dist"),
              enableSplitting: false,
              enableCompression: false,
              enablePrefetch: false,
            });

            const server = await context.createProductionServer();

            const txtResponse = await fetch(`http://127.0.0.1:${server.port}/test.txt`);
            const txtContent = await txtResponse.text();

            assertEquals(txtResponse.status, 200, "Should serve text files");
            assertEquals(txtContent, "This is a test static file", "Should serve correct content");

            const cacheControl = txtResponse.headers.get("cache-control");
            assert(
              cacheControl === "public, max-age=3600" ||
                cacheControl === "no-cache, no-store, must-revalidate",
              `Should include cache control header, got: ${cacheControl}`,
            );

            const cssResponse = await fetch(`http://127.0.0.1:${server.port}/styles.css`);
            const cssContent = await cssResponse.text();

            assertEquals(cssResponse.status, 200, "Should serve CSS files");
            assertEquals(cssContent, "body { margin: 0; }", "Should serve correct CSS");
            assertEquals(
              cssResponse.headers.get("content-type"),
              "text/css; charset=utf-8",
              "Should set correct content-type for CSS",
            );
          });
        });

        it("handles 404 for missing files", async () => {
          await withTestContext("production-basic-404", async (context) => {
            const server = await context.createProductionServer();

            const res = await fetch(`http://127.0.0.1:${server.port}/missing.txt`);
            assertEquals(res.status, 404);
            await res.text();
          });
        });

        for (const forwarding of ["0", "1"]) {
          it(`keeps production routes stable with forwarding=${forwarding}`, async () => {
            await withTestContext("production-routes", async (context) => {
              context.setEnv({
                NODE_ENV: "production",
                VERYFRONT_TRUST_FORWARDED_HEADERS: forwarding,
              });
              const { projectDir } = context;
              await mkdir(join(projectDir, "notes"), { recursive: true });
              await writeTextFile(join(projectDir, "README.md"), "# Project");
              await writeTextFile(join(projectDir, "notes", "example.md"), "# Example");
              const port = await context.allocatePort();
              const server = await startProductionServer({
                projectDir,
                port,
                bindAddress: "127.0.0.1",
                defaultEnvironment: "production",
              });
              try {
                await server.ready;
                const cases = [
                  ["/README.md"],
                  ["/README.md?x-environment=preview"],
                  ["/notes/example.md?x-environment=preview"],
                  ["/_ws?x-environment=preview"],
                  ["/_veryfront/hmr.js?x-environment=preview"],
                  ["/README.md", "preview"],
                ] as const;
                for (const [path, environment] of cases) {
                  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
                    headers: {
                      "x-forwarded-host": "app.example.test",
                      "x-forwarded-proto": "https",
                      ...(environment && { "x-environment": environment }),
                    },
                  });
                  await response.body?.cancel();
                  assertEquals(response.status, 404, `${path} (environment: ${environment})`);
                }
              } finally {
                await server.stop();
              }
            });
          });
        }

        it("handles concurrent requests efficiently", async () => {
          await withTestContext("prod-concurrent", async (context) => {
            for (let i = 0; i < 5; i++) {
              await writeTextFile(
                join(context.projectDir, "public", `file${i}.txt`),
                `Content ${i}`,
              );
            }

            const server = await context.createProductionServer();

            const start = performance.now();
            const responses = await Promise.all(
              Array.from(
                { length: 5 },
                (_, i) => fetch(`http://127.0.0.1:${server.port}/file${i}.txt`),
              ),
            );
            const duration = performance.now() - start;

            for (const [i, response] of responses.entries()) {
              assertEquals(response.status, 200, `Request ${i} should succeed`);
              assertEquals(
                await response.text(),
                `Content ${i}`,
                `Should return correct content for file ${i}`,
              );
            }

            assert(
              duration < 200,
              `Should handle 5 concurrent requests within 200ms, took ${duration.toFixed(2)}ms`,
            );
          });
        });
      },
    );

    describe(
      "Production Server - App Router",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("serves App Router pages with layouts", async () => {
          await withTestContext("prod-app-router", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1" });

            await mkdir(join(context.projectDir, "app"), { recursive: true });
            await writeTextFile(
              join(context.projectDir, "app", "layout.tsx"),
              TestDataFactory.createAppLayout(),
            );
            await writeTextFile(
              join(context.projectDir, "app", "page.tsx"),
              `export default function HomePage() {
          return <h1>App Router Home</h1>;
        }`,
            );

            await registerTailwindExtension();
            await buildProduction({
              projectDir: context.projectDir,
              outputDir: join(context.projectDir, "dist"),
              enableSplitting: false,
              enableCompression: false,
              enablePrefetch: false,
            });

            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/`);
            const html = await response.text();

            assertEquals(response.status, 200, "Should serve App Router pages");
            assert(html.includes("App Router Home"), "Should render page content");
            assert(html.includes("<html"), "Should include layout wrapper");
          });
        });

        it("keeps static App Router inline bootstrap tags aligned with the response CSP nonce", async () => {
          await withTestContext("prod-app-router-csp-static-html", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1" });

            await mkdir(join(context.projectDir, "app"), { recursive: true });
            await writeTextFile(
              join(context.projectDir, "app", "page.tsx"),
              `"use client";

              export default function HomePage() {
                return <h1>Nonce-safe App Router</h1>;
              }`,
            );

            await registerTailwindExtension();
            await buildProduction({
              projectDir: context.projectDir,
              outputDir: join(context.projectDir, "dist"),
              enableSplitting: false,
              enableCompression: false,
              enablePrefetch: false,
            });

            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/`);
            const html = await response.text();

            assertEquals(response.status, 200, "Should serve built App Router HTML");
            const csp = readCsp(response.headers) ?? "";
            const nonceMatch = csp.match(/nonce-([^' ;]+)/);
            assertExists(nonceMatch, "CSP should include a nonce");
            const nonce = nonceMatch[1]!;

            assert(
              html.includes(`<script type="importmap" nonce="${nonce}">`),
              "Static App Router importmap should use the response nonce",
            );
            assert(
              new RegExp(
                `<script\\b(?=[^>]*\\btype="module")(?=[^>]*\\bnonce="${
                  escapeRegExp(nonce)
                }")[^>]*>`,
                "u",
              ).test(html),
              "Hydratable App Router bootstrap module should use the response nonce",
            );
          });
        });
      },
    );

    describe(
      "Production Server - API Routes",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("handles API routes", async () => {
          await withTestContext("production-basic-api", async (context) => {
            await mkdir(join(context.projectDir, "app", "api", "hello"), { recursive: true });
            await writeTextFile(
              join(context.projectDir, "app", "api", "hello", "route.ts"),
              `export function GET() {
            return Response.json({ message: "Hello API" });
          }`,
            );

            const server = await context.createProductionServer();

            const res = await fetch(`http://127.0.0.1:${server.port}/api/hello`);
            assertEquals(res.status, 200);
            assertEquals((await res.json()).message, "Hello API");
          });
        });
      },
    );

    describe(
      "Production Server - Security",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("sets default CSP in production", async () => {
          await withTestContext("prod-csp-nonce", async (context) => {
            await writeTextFile(
              join(context.projectDir, "pages", "index.tsx"),
              `export default function Home() { return <h1>CSP Test</h1>; }`,
            );

            const server = await context.createProductionServer();

            const res = await fetch(`http://127.0.0.1:${server.port}/`);
            assertEquals(res.status, 200, "Should serve the page");
            const csp = readCsp(res.headers);
            assert(csp !== null, "CSP should be set by default in production");
            assert(
              csp!.includes("default-src 'self'"),
              "Default CSP should include default-src 'self'",
            );
            assert(
              csp!.includes("script-src 'self' 'nonce-"),
              "Default CSP should include nonce-based script-src",
            );
            await res.text();
          });
        });

        it("sets security headers", async () => {
          await withTestContext("production-basic-security", async (context) => {
            await writeTextFile(
              join(context.projectDir, "app", "page.tsx"),
              `export default function Page() { return <div>Security Test</div>; }`,
            );

            const server = await context.createProductionServer();

            const res = await fetch(`http://127.0.0.1:${server.port}/`);
            assertEquals(res.status, 200);
            assertEquals(res.headers.get("x-content-type-options"), "nosniff");
            await res.text();
          });
        });

        it("sets basic security headers by default", async () => {
          await withTestContext("prod-security-headers", async (context) => {
            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/`);

            assertEquals(
              response.headers.get("x-content-type-options"),
              "nosniff",
              "Should prevent MIME sniffing",
            );
            assertEquals(
              response.headers.get("x-frame-options"),
              "DENY",
              "Should prevent framing by default",
            );
            const csp = readCsp(response.headers);
            assert(csp !== null, "Default CSP should be set in production");
            assert(
              csp!.includes("default-src 'self'"),
              "Default CSP should restrict default-src",
            );

            await response.text();
          });
        });

        it("handles CORS preflight requests without CORS headers when cors disabled", async () => {
          await withTestContext("prod-cors-preflight", async (context) => {
            await mkdir(join(context.projectDir, "pages", "api"), { recursive: true });
            await writeTextFile(
              join(context.projectDir, "pages", "api", "hello.ts"),
              `export const GET = () => Response.json({ message: "Hello" });`,
            );

            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/api/hello`, {
              method: "OPTIONS",
            });

            assertEquals(response.status, 204, "Should return 204 for preflight");
            assertEquals(
              response.headers.get("access-control-allow-origin"),
              null,
              "Should not include CORS headers when cors is disabled by default",
            );

            await response.body?.cancel();
          });
        });
      },
    );

    describe(
      "Production Server - Pages Router",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("renders MDX pages with frontmatter", async () => {
          await withTestContext("prod-mdx-rendering", async (context) => {
            const mdxContent = TestDataFactory.createMDXPage({
              title: "Test Page",
              content: "This is a **test** page with *emphasis*.",
              frontmatter: {
                author: "Test Author",
                date: "2024-01-01",
              },
            });

            await writeTextFile(join(context.projectDir, "pages", "test.mdx"), mdxContent);

            const server = await context.createProductionServer();

            const response = await fetch(`http://127.0.0.1:${server.port}/test`);
            const html = await response.text();

            assertEquals(response.status, 200, "Should render MDX page");
            assert(html.includes("Test Page") || html.includes("<h1>"), "Should render page title");
          });
        });

        it("keeps built Pages Router hydration tags aligned with the response CSP nonce", async () => {
          await withTestContext("prod-pages-router-csp-static-html", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1" });

            await writeTextFile(
              join(context.projectDir, "pages", "index.tsx"),
              `export default function Home() {
                return <h1>Nonce-safe Pages Router</h1>;
              }`,
            );

            await buildProduction({
              projectDir: context.projectDir,
              outputDir: join(context.projectDir, "dist"),
              enableSplitting: false,
              enableCompression: false,
              enablePrefetch: false,
            });

            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/`);
            const html = await response.text();

            assertEquals(response.status, 200, "Should serve built Pages Router HTML");
            const csp = readCsp(response.headers) ?? "";
            const nonceMatch = csp.match(/nonce-([^' ;]+)/);
            assertExists(nonceMatch, "CSP should include a nonce");
            const nonce = nonceMatch[1]!;

            assert(
              html.includes(`<script type="importmap" nonce="${nonce}">`),
              "Pages Router importmap should use the response nonce",
            );
            assert(
              html.includes(
                `id="veryfront-hydration-data" type="application/json" nonce="${nonce}"`,
              ),
              "Pages Router hydration payload should use the response nonce",
            );
          });
        });
      },
    );

    describe(
      "Production Server - Project middleware",
      () => {
        it("does not republish readiness when startup settles after shutdown begins", async () => {
          const mockAdapter = createMockAdapter();
          let publishListen: (() => void) | undefined;
          const controller = new AbortController();
          const adapter: RuntimeAdapter = {
            ...mockAdapter,
            serve: (_handler, options) => {
              publishListen = () =>
                options.onListen?.({
                  hostname: options.hostname ?? "127.0.0.1",
                  port: options.port ?? 0,
                });
              return Promise.resolve({
                stop: () => Promise.resolve(),
                addr: {
                  hostname: options.hostname ?? "127.0.0.1",
                  port: options.port ?? 0,
                },
              });
            },
          };

          let server: Awaited<ReturnType<typeof startProductionServer>> | undefined;
          setServerInitialized(false);
          try {
            server = await startProductionServer({
              projectDir: "/app",
              port: 0,
              bindAddress: "127.0.0.1",
              adapter,
              signal: controller.signal,
              bootstrapResult: {
                adapter,
                config: { fs: { veryfront: { proxyMode: true } } },
                usingFSAdapter: false,
                fsAdapterType: "MockRuntimeAdapter",
                extensionLoader: {} as BootstrapResult["extensionLoader"],
              },
            });

            markServerShuttingDown();
            controller.abort();
            publishListen?.();
            await server.ready;

            assertEquals(isServerInitialized(), false);
          } finally {
            await server?.stop();
            setServerInitialized(false);
            __resetServerShuttingDownForTests();
          }
        });

        it("does not read project middleware before proxy request context exists", async () => {
          ensureTestSchemaValidator();
          const multiProjectFs = new MultiProjectFSAdapter({
            veryfront: {
              apiBaseUrl: "https://api.example.com",
              proxyMode: true,
              cache: { enabled: false },
            },
          });
          const mockAdapter = createMockAdapter();
          let serveCalled = false;

          const proxyAdapter: RuntimeAdapter = {
            ...mockAdapter,
            fs: new FSAdapterWrapper(multiProjectFs),
            serve: (_handler, options) => {
              serveCalled = true;
              const hostname = options.hostname ?? "127.0.0.1";
              const port = options.port ?? 0;
              options.onListen?.({ hostname, port });
              return Promise.resolve({
                stop: () => Promise.resolve(),
                addr: { hostname, port },
              });
            },
          };

          let server: Awaited<ReturnType<typeof startProductionServer>> | undefined;
          try {
            server = await startProductionServer({
              projectDir: "/app",
              port: 0,
              bindAddress: "127.0.0.1",
              adapter: proxyAdapter,
              bootstrapResult: {
                adapter: proxyAdapter,
                config: {
                  fs: {
                    type: "veryfront",
                    veryfront: {
                      apiBaseUrl: "https://api.example.com",
                      proxyMode: true,
                    },
                  },
                },
                usingFSAdapter: true,
                fsAdapterType: "MultiProjectFSAdapter",
                extensionLoader: {} as BootstrapResult["extensionLoader"],
              },
            });
            await server.ready;

            assert(serveCalled, "Proxy production server must reach its listening state");
          } finally {
            await server?.stop();
            multiProjectFs.dispose();
          }
        });

        it("refuses shared proxy middleware after trusted request context is resolved", async () => {
          ensureTestSchemaValidator();
          const trustEnvName = "VERYFRONT_TRUST_FORWARDED_HEADERS";
          const originalProxyTrust = getHostEnv(trustEnvName);
          const projectSlug = "shared-middleware-project";
          const projectId = "shared-middleware-project-id";
          const releaseId = "shared-middleware-release";
          const middlewareSource = `export default function projectMiddleware() {
            return new Response("shared middleware", {
              status: 418,
              headers: { "x-shared-middleware": "applied" },
            });
          }`;
          let middlewareSourceReads = 0;
          const readMiddlewareSource = (path: string) => {
            if (path === "/app/middleware.ts") {
              middlewareSourceReads++;
              return middlewareSource;
            }
            throw new Deno.errors.NotFound(path);
          };
          const projectFs = {
            exists: (path: string) => Promise.resolve(path === "/app/middleware.ts"),
            readFile: (path: string) => Promise.resolve(readMiddlewareSource(path)),
            readTextFile: (path: string) => Promise.resolve(readMiddlewareSource(path)),
            readOptionalTextFile: (path: string) =>
              Promise.resolve(
                path === "/app/middleware.ts" ? readMiddlewareSource(path) : undefined,
              ),
          };
          const resolvedContexts: Array<{
            projectSlug: string;
            projectId?: string;
            productionMode?: boolean;
            releaseId?: string | null;
          }> = [];
          const manager = {
            getAdapter(
              resolvedSlug: string,
              _token: string,
              resolvedProjectId?: string,
              productionMode?: boolean,
              resolvedReleaseId?: string | null,
            ) {
              resolvedContexts.push({
                projectSlug: resolvedSlug,
                projectId: resolvedProjectId,
                productionMode,
                releaseId: resolvedReleaseId,
              });
              return Promise.resolve(projectFs);
            },
            getStats: () => ({ adapters: 0, stats: [] }),
            dispose: () => {},
          };
          const multiProjectFs = new MultiProjectFSAdapter({
            veryfront: {
              apiBaseUrl: "https://api.example.com",
              proxyMode: true,
              cache: { enabled: false },
            },
          }, manager as never);

          const mockAdapter = createMockAdapter();
          let servedHandler: ((request: Request) => Promise<Response> | Response) | undefined;
          const proxyAdapter: RuntimeAdapter = {
            ...mockAdapter,
            fs: new FSAdapterWrapper(multiProjectFs),
            serve: (handler, options) => {
              servedHandler = handler;
              const hostname = options.hostname ?? "127.0.0.1";
              const port = options.port ?? 0;
              options.onListen?.({ hostname, port });
              return Promise.resolve({
                stop: () => Promise.resolve(),
                addr: { hostname, port },
              });
            },
          };

          let server: Awaited<ReturnType<typeof startProductionServer>> | undefined;
          setEnv(trustEnvName, "1");
          try {
            server = await startProductionServer({
              projectDir: "/app",
              port: 0,
              bindAddress: "127.0.0.1",
              adapter: proxyAdapter,
              bootstrapResult: {
                adapter: proxyAdapter,
                config: {
                  fs: {
                    type: "veryfront",
                    veryfront: {
                      apiBaseUrl: "https://api.example.com",
                      proxyMode: true,
                    },
                  },
                },
                usingFSAdapter: true,
                fsAdapterType: "MultiProjectFSAdapter",
                extensionLoader: {} as BootstrapResult["extensionLoader"],
              },
            });
            await server.ready;
            assertExists(servedHandler);

            const response = await servedHandler(
              new Request(`https://${projectSlug}.production.veryfront.com/protected`, {
                headers: {
                  "x-project-slug": projectSlug,
                  "x-project-id": projectId,
                  "x-release-id": releaseId,
                  "x-token": "request-token",
                },
              }),
            );

            assertEquals(response.status, 503);
            assertEquals(response.headers.get("cache-control"), "no-store");
            assertEquals(response.headers.get("content-type"), "application/problem+json");
            const problem = await response.json();
            assertEquals(problem.title, "Project execution unavailable");
            assertEquals(middlewareSourceReads, 0);
            assert(
              resolvedContexts.length >= 1 &&
                resolvedContexts.every((context) =>
                  context.projectSlug === projectSlug &&
                  context.projectId === projectId
                ),
              "Every filesystem lookup must use the resolved project context",
            );
            assert(
              resolvedContexts.some((context) =>
                context.productionMode === true && context.releaseId === releaseId
              ),
              "Middleware loading must use production release context",
            );
          } finally {
            if (originalProxyTrust === undefined) deleteEnv(trustEnvName);
            else setEnv(trustEnvName, originalProxyTrust);
            invalidateProjectMiddlewareCache(projectSlug, projectId);
            await server?.stop();
            multiProjectFs.dispose();
          }
        });

        it("applies root middleware.ts to requests", async () => {
          await withTestContext("prod-project-middleware", async (context) => {
            await writeTextFile(
              join(context.projectDir, "public", "open.txt"),
              "open content",
            );
            await writeTextFile(
              join(context.projectDir, "middleware.ts"),
              `export default async function gate(
                c: { req: Request },
                next: () => Promise<Response | undefined>,
              ): Promise<Response | undefined> {
                if (c.req.headers.get("x-gate") !== "open") {
                  return new Response("blocked", { status: 401 });
                }
                const response = await next();
                response?.headers.set("x-gate-passed", "1");
                return response;
              }
              `,
            );

            const server = await context.createProductionServer();

            const blocked = await fetch(`http://127.0.0.1:${server.port}/open.txt`);
            assertEquals(
              blocked.status,
              401,
              "Middleware must reject requests without the expected header",
            );
            assertEquals(await blocked.text(), "blocked");

            const allowed = await fetch(`http://127.0.0.1:${server.port}/open.txt`, {
              headers: { "x-gate": "open" },
            });
            assertEquals(
              allowed.status,
              200,
              "Middleware must pass matching requests through to the handler",
            );
            assertEquals(await allowed.text(), "open content");
            assertEquals(
              allowed.headers.get("x-gate-passed"),
              "1",
              "Middleware must run around the handler response",
            );
          });
        });
      },
    );

    describe(
      "Production Server - Error Handling",
      { sanitizeResources: false, sanitizeOps: false },
      () => {
        it("returns 404 page for non-existent routes", async () => {
          await withTestContext("prod-404-page", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1" });

            await writeTextFile(
              join(context.projectDir, "pages", "index.tsx"),
              `export default function Home() { return <h1>Home</h1>; }`,
            );

            await buildProduction({
              projectDir: context.projectDir,
              outputDir: join(context.projectDir, "dist"),
              enableSplitting: false,
              enableCompression: false,
              enablePrefetch: false,
            });

            const server = await context.createProductionServer();

            const response = await fetch(`http://127.0.0.1:${server.port}/non-existent-page`);
            const html = await response.text();

            assertEquals(response.status, 404, "Should return 404 status");
            assert(
              html.includes("Page Not Found") || html.includes("404"),
              "Should show 404 message",
            );
            assert(
              html.includes("non-existent-page") || html.includes("/non-existent-page"),
              "Should include requested path",
            );
          });
        });

        it("handles errors securely in production mode", async () => {
          await withTestContext("prod-error-security", async (context) => {
            context.setEnv({ VF_CACHE_ALLOW_CLOSE: "1", NODE_ENV: "production" });

            await writeTextFile(
              join(context.projectDir, "pages", "error.mdx"),
              `# Error Page\n\n<UndefinedComponent />`,
            );

            const server = await context.createProductionServer();
            const response = await fetch(`http://127.0.0.1:${server.port}/error`);
            await response.text();

            assert(
              response.status === 404 || response.status === 500,
              `Should return error status (got ${response.status})`,
            );
          });
        });
      },
    );
  },
);
