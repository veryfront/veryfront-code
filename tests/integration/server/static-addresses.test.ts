import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { StaticHandler } from "#veryfront/server/handlers/request/static.handler.ts";
import type { HandlerContext } from "#veryfront/types";

// Exercise the static HTTP boundary with the same contexts used by each server.
describe("static addresses over HTTP", () => {
  for (const storage of ["memory", "disk"] as const) {
    for (const mode of ["preview", "production", "local"] as const) {
      it(`resolves public addresses for ${mode} on ${storage}`, async () => {
        await withTempDir(async (projectDir) => {
          const adapter = storage === "memory" ? createMockAdapter() : await runtime.get();
          for (
            const name of [
              ".notes",
              "sub/.draft",
              ".cache/config",
              "%2enotes",
              ".well-known/security.txt",
              "hello.txt",
            ]
          ) {
            const path = `${projectDir}/public/${name}`;
            await adapter.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
            await adapter.fs.writeFile(path, "fixture");
          }
          const ctx: HandlerContext = {
            projectDir,
            adapter,
            config: {},
            securityConfig: null,
            isLocalProject: mode === "local",
            resolvedEnvironment: mode === "production" ? "production" : "preview",
            requestContext: {
              mode: mode === "production" ? "production" : "preview",
            } as HandlerContext["requestContext"],
          };
          const handler = new StaticHandler();
          const server = Deno.serve(
            { hostname: "127.0.0.1", port: 0, onListen() {} },
            async (request) => {
              const result = await handler.handle(request, ctx);
              return result.response ?? new Response("Not Found", { status: 404 });
            },
          );
          try {
            for (const method of ["GET", "HEAD"]) {
              for (
                const path of [
                  "/.notes",
                  "/sub/.draft",
                  "/.cache/config",
                  "/%2enotes",
                  "/%252enotes",
                ]
              ) {
                const response = await fetch(`http://127.0.0.1:${server.addr.port}${path}`, {
                  method,
                });
                assertEquals(response.status, 404, `${method} ${path}`);
                await response.body?.cancel();
              }
              for (const path of ["/.well-known/security.txt", "/hello.txt"]) {
                const response = await fetch(`http://127.0.0.1:${server.addr.port}${path}`, {
                  method,
                });
                assertEquals(response.status, 200, `${method} ${path}`);
                assertEquals(await response.text(), method === "HEAD" ? "" : "fixture");
              }
            }
            // Authored API routes continue through static misses to API discovery.
            for (const path of ["/.api", "/api/.x"]) {
              assertEquals(
                (await handler.handle(new Request(`http://localhost${path}`), ctx)).continue,
                true,
              );
            }
          } finally {
            await server.shutdown();
          }
        }, { prefix: "vf-static-addresses-" });
      });
    }
  }
});
