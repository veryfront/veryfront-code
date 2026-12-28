import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { getAdapter } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { RSCHandler } from "./index.ts";
import type { HandlerContext } from "../../types.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";

function createMockAdapter(
  overrides: Partial<RuntimeAdapter["fs"]> = {},
): RuntimeAdapter {
  return {
    id: "memory",
    name: "mock",
    capabilities: {
      typescript: true,
      jsx: true,
      fileWatcher: false,
      shell: false,
      kvStore: false,
      workers: false,
    },
    fs: {
      exists: () => Promise.resolve(false),
      readFile: () => Promise.resolve(""),
      writeFile: () => Promise.resolve(),
      readDir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      stat: () => Promise.resolve({ isFile: false, isDirectory: false, size: 0, mtime: null }),
      ...overrides,
    },
    env: {
      get: () => undefined,
      set: () => {},
      delete: () => {},
      toObject: () => ({}),
    },
    server: { createHandler: () => () => new Response() },
    serve: () => Promise.resolve({ close: () => Promise.resolve() } as any),
  } as unknown as RuntimeAdapter;
}

function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/tmp/test-project",
    adapter: createMockAdapter(),
    securityConfig: {},
    config: { experimental: { rsc: true } } as HandlerContext["config"],
    parsedDomain: { allowIframeEmbed: false } as HandlerContext["parsedDomain"],
    ...overrides,
  } as HandlerContext;
}

describe("server/handlers/request/rsc", () => {
  it("renders a dot-named page only in local development", async () => {
    await withTempDir(async (projectDir) => {
      for (const name of [".notes", "open"]) {
        await mkdir(`${projectDir}/app/${name}`, { recursive: true });
        await writeTextFile(
          `${projectDir}/app/${name}/page.tsx`,
          "export default function Page() { return <p>Page body</p>; }",
        );
      }
      const adapter = await getAdapter();
      const statuses = async (endpoint: string) => {
        const results: Record<string, [number | undefined, boolean]> = {};
        for (
          const [name, overrides] of Object.entries(
            {
              production: { resolvedEnvironment: "production", isLocalProject: false },
              preview: { resolvedEnvironment: "preview", isLocalProject: false },
              local: { resolvedEnvironment: "preview", isLocalProject: true },
            } satisfies Record<string, Partial<HandlerContext>>,
          )
        ) {
          const { response } = await new RSCHandler().handle(
            new Request(`http://localhost/_veryfront/rsc/${endpoint}`),
            makeCtx({ projectDir, adapter, allowHostProjectCodeExecution: true, ...overrides }),
          );
          const body = await response?.text();
          results[name] = [response?.status, body?.includes("Page body") ?? false];
        }
        return results;
      };

      const shown: [number, boolean] = [200, true];
      const hidden: [number, boolean] = [404, false];
      for (
        const endpoint of [
          "render/.notes",
          "stream/.notes",
          "stream/open?page=/.notes",
          "stream/open?page=%5C.notes",
        ]
      ) {
        assertEquals(
          await statuses(endpoint),
          { production: hidden, preview: hidden, local: shown },
          endpoint,
        );
      }
      assertEquals(
        await statuses("render/open"),
        { production: shown, preview: shown, local: shown },
      );
    }, { prefix: "vf-rsc-dot-page-" });
  });

  it("keeps the CSP nonce aligned with inline page bootstrap scripts", async () => {
    const handler = new RSCHandler();
    const result = await handler.handle(
      new Request("http://localhost/_veryfront/rsc/page"),
      makeCtx(),
    );

    const response = result.response!;
    const html = await response.text();
    // Either header carries the policy: the floor is served report-only
    // until a project opts in, and this asserts nonce alignment either way.
    const csp = // Reported first: the enforced header carries only the directives that
      // bind, and the nonce lives in the reported `script-src`.
      response.headers.get("content-security-policy-report-only") ??
        response.headers.get("content-security-policy") ?? "";
    const nonceMatch = csp.match(/nonce-([^' ;]+)/);

    assertEquals(Boolean(nonceMatch), true);
    const nonce = nonceMatch![1]!;

    assertEquals(
      html.includes(`<script nonce="${nonce}">window.__VERYFRONT_DEV__ = true;</script>`),
      true,
    );
    assertEquals(html.includes(`<script type="module" nonce="${nonce}">`), true);
  });

  it("passes app router client module requests through without the experimental RSC flag", async () => {
    const handler = new RSCHandler();

    const result = await handler.handle(
      new Request("http://localhost/_veryfront/rsc/module"),
      makeCtx({
        config: {} as HandlerContext["config"],
      }),
    );

    const response = result.response!;
    assertEquals(response.status, 400);
    assertEquals(await response.text(), "Missing rel query parameter");
  });

  /**
   * Multi-project adapter that only serves reads while runWithContext is
   * active, and records the arguments it was warmed with.
   */
  function createMultiProjectAdapter(): {
    adapter: RuntimeAdapter;
    runWithContextArgs: () => unknown[] | undefined;
  } {
    let contextActive = false;
    let runWithContextArgs: unknown[] | undefined;
    const adapter = createMockAdapter();

    adapter.fs = {
      ...adapter.fs,
      symlinkSemantics: "none",
      readFileBytesWithinLimit: (path: string, _byteLimit: number) => {
        if (!contextActive) {
          throw new Error("missing multi-project context");
        }
        return Promise.reject(new Deno.errors.NotFound(path));
      },
      isVeryfrontAdapter: () => true,
      getUnderlyingAdapter: () => ({}),
      isMultiProjectMode: () => true,
      isContextualMode: () => false,
      runWithContext: async (
        slug: string,
        token: string,
        fn: () => Promise<unknown>,
        projectId?: string,
        options?: unknown,
      ) => {
        runWithContextArgs = [slug, token, projectId, options];
        contextActive = true;
        try {
          return await fn();
        } finally {
          contextActive = false;
        }
      },
    } as RuntimeAdapter["fs"];

    return { adapter, runWithContextArgs: () => runWithContextArgs };
  }

  function multiProjectCtx(
    adapter: RuntimeAdapter,
    overrides: Partial<HandlerContext> = {},
  ): HandlerContext {
    return makeCtx({
      adapter,
      projectSlug: "customer-operations-agent",
      projectId: "proj-123",
      proxyToken: "proxy-token",
      releaseId: "rel-123",
      environmentName: "Preview",
      resolvedEnvironment: "preview",
      requestContext: {
        slug: "customer-operations-agent",
        branch: "main",
        mode: "preview",
        token: "proxy-token",
      },
      ...overrides,
    });
  }

  const MODULE_REQUEST_URL = "http://localhost/_veryfront/rsc/module?rel=app%2Fpage.tsx";

  it("serves app router client module requests inside the multi-project filesystem context", async () => {
    const handler = new RSCHandler();
    const { adapter, runWithContextArgs } = createMultiProjectAdapter();

    const result = await handler.handle(
      new Request(MODULE_REQUEST_URL),
      multiProjectCtx(adapter),
    );

    const response = result.response!;
    assertEquals(response.status, 404);
    assertEquals(runWithContextArgs()?.[0], "customer-operations-agent");
    assertEquals(runWithContextArgs()?.[1], "proxy-token");
    assertEquals(runWithContextArgs()?.[2], "proj-123");
    assertEquals(runWithContextArgs()?.[3], {
      productionMode: false,
      releaseId: "rel-123",
      branch: "main",
      environmentName: "Preview",
    });
  });

  it("warms the multi-project context in production mode for a production environment", async () => {
    const handler = new RSCHandler();
    const { adapter, runWithContextArgs } = createMultiProjectAdapter();

    await handler.handle(
      new Request(MODULE_REQUEST_URL),
      multiProjectCtx(adapter, {
        resolvedEnvironment: "production",
        requestContext: {
          slug: "customer-operations-agent",
          branch: "main",
          mode: "production",
          token: "proxy-token",
        },
      }),
    );

    assertEquals(
      runWithContextArgs()?.[3],
      {
        productionMode: true,
        releaseId: "rel-123",
        branch: "main",
        environmentName: "Preview",
      },
      "a production environment must warm the context in production mode",
    );
  });

  it("warms the multi-project context in production mode when the filesystem config forces it", async () => {
    const handler = new RSCHandler();
    const { adapter, runWithContextArgs } = createMultiProjectAdapter();

    await handler.handle(
      new Request(MODULE_REQUEST_URL),
      multiProjectCtx(adapter, {
        config: {
          experimental: { rsc: true },
          fs: { veryfront: { productionMode: true } },
        } as unknown as HandlerContext["config"],
      }),
    );

    assertEquals(
      runWithContextArgs()?.[3],
      {
        productionMode: true,
        releaseId: "rel-123",
        branch: "main",
        environmentName: "Preview",
      },
      "config.fs.veryfront.productionMode must force production mode over a preview environment",
    );
  });
});
