import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { OpenAPIDocsHandler } from "./openapi-docs.handler.ts";
import type { HandlerContext } from "../types.ts";

function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/tmp/test-project",
    adapter: {
      name: "test",
      env: { get: () => undefined },
    },
    securityConfig: {},
    isLocalProject: true,
    config: {
      openapi: {
        enabled: true,
        docs: true,
        title: "Test Docs",
        paths: { docs: "/_docs", json: "/_openapi.json" },
      },
    } as HandlerContext["config"],
    ...overrides,
  } as unknown as HandlerContext;
}

describe("server/handlers/request/openapi-docs.handler", () => {
  for (const isLocalProject of [false, undefined]) {
    it(`refuses docs when isLocalProject is ${isLocalProject}`, async () => {
      const handler = new OpenAPIDocsHandler();
      const result = await handler.handle(
        new Request("https://example.test/_docs"),
        makeCtx({ isLocalProject }),
      );
      assertEquals(result.response?.status, 503);
      assertEquals(
        result.response?.headers.get("cache-control"),
        "no-cache, no-store, must-revalidate",
      );
      assertEquals(await result.response!.json(), {
        error: "Isolated OpenAPI generation is unavailable",
      });
    });
  }

  it("continues for unrelated paths on installed projects", async () => {
    const result = await new OpenAPIDocsHandler().handle(
      new Request("https://example.test/other"),
      makeCtx({ isLocalProject: false }),
    );
    assertEquals(result.response, undefined);
  });

  it("adds matching nonces to inline docs assets", async () => {
    const handler = new OpenAPIDocsHandler();
    const result = await handler.handle(new Request("http://localhost/_docs"), makeCtx());
    const response = result.response!;
    const body = await response.text();
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
    assertEquals(body.includes('data-url="/_openapi.json"'), true);

    // Local projects do not emit CSP, but generated assets still share one nonce.
    assertEquals(response.headers.get("content-security-policy"), null);
    assertEquals(response.headers.get("content-security-policy-report-only"), null);
    const nonceMatch = body.match(/<style nonce="([^"]+)"/);

    assertEquals(Boolean(nonceMatch), true);
    const nonce = nonceMatch![1]!;

    assertEquals(body.includes(`<style nonce="${nonce}">`), true);
    const configStart = body.indexOf('id="api-reference"');
    assertEquals(configStart > -1, true, "the inline Scalar config script must be emitted");
    const configBlock = body.slice(configStart, body.indexOf("></script>", configStart));
    assertEquals(
      configBlock.includes(`nonce="${nonce}"`),
      true,
      "the inline Scalar config script must carry the response nonce",
    );
    assertEquals(
      body.match(/nonce="/g)?.length,
      3,
      "every nonce-bearing element must be rebound",
    );
    assertEquals(
      body.includes(
        `<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference" nonce="${nonce}"></script>`,
      ),
      true,
    );
  });
});
