import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { validateLexicalPath } from "#veryfront/security";
import { SnippetHandler } from "./snippet.handler.ts";
import type { HandlerContext } from "../types.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { DEPENDENCY_SNAPSHOT_STORE_UNAVAILABLE } from "#veryfront/errors/error-registry/server.ts";

describe("SnippetHandler snapshot storage failures", () => {
  it("preserves an uncached 503 instead of reporting a missing snippet", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/components/example.snippet.mdx", "Hello");
    const handler = new SnippetHandler({
      renderSnippet: () => Promise.reject(DEPENDENCY_SNAPSHOT_STORE_UNAVAILABLE.create()),
    });
    const result = await handler.handle(
      new Request("http://localhost/@components/example"),
      {
        projectDir: "/project",
        adapter,
        isLocalProject: true,
        securityConfig: null,
      } as HandlerContext,
    );
    assertEquals(result.response?.status, 503);
    assertEquals(result.response?.headers.get("cache-control"), "no-store");
    assertEquals(await result.response?.text(), "Dependency snapshot storage is unavailable");
  });
});

/**
 * Tests that lexical containment correctly blocks path traversal for paths
 * produced by SnippetHandler.resolveFilePath(). The handler validates
 * resolved paths before passing them to fs.readFile().
 *
 * Note: The URL constructor normalizes basic `..` traversals (e.g.,
 * `/@/../../etc/passwd` → `/etc/passwd`) before the handler sees them.
 * These tests verify the lexical safety net catches traversals
 * that survive URL normalization or arrive via non-browser HTTP clients.
 */
describe("snippet handler path validation", () => {
  const baseDir = "/project";

  describe("blocks traversal in resolved paths", () => {
    it("rejects ../../etc/passwd (from /@/ prefix)", () => {
      // resolveFilePath("/@/../../etc/passwd") → "../../etc/passwd"
      const result = validateLexicalPath("../../etc/passwd", { baseDir });
      assertEquals(result.valid, false);
    });

    it("rejects components/../../../etc/passwd (from /@components/ prefix)", () => {
      // resolveFilePath("/@components/../../../etc/passwd") → "components/../../../etc/passwd"
      const result = validateLexicalPath("components/../../../etc/passwd", { baseDir });
      assertEquals(result.valid, false);
    });

    it("rejects paths with null bytes", () => {
      const result = validateLexicalPath("components/foo\0bar", { baseDir });
      assertEquals(result.valid, false);
    });

    it("rejects deeply nested traversal", () => {
      const result = validateLexicalPath("a/b/c/../../../../etc/passwd", { baseDir });
      assertEquals(result.valid, false);
    });
  });

  describe("allows valid paths", () => {
    it("allows components/button.snippet.mdx", () => {
      const result = validateLexicalPath("components/button.snippet.mdx", { baseDir });
      assertEquals(result.valid, true);
    });

    it("allows nested component paths", () => {
      const result = validateLexicalPath("components/ui/card.snippet.mdx", { baseDir });
      assertEquals(result.valid, true);
    });

    it("allows paths from /@/ prefix", () => {
      // resolveFilePath("/@/components/button.mdx") → "components/button.mdx"
      const result = validateLexicalPath("components/button.mdx", { baseDir });
      assertEquals(result.valid, true);
    });
  });
});

Deno.test("SnippetHandler rejects shared rendering before proxy context or source reads", async () => {
  let contextCalls = 0;
  let readPath: string | undefined;
  const fs = {
    symlinkSemantics: "none" as const,
    isMultiProjectMode: () => true,
    isContextualMode: () => true,
    runWithContext: async (
      _slug: string,
      _token: string,
      fn: () => Promise<unknown>,
    ) => {
      contextCalls++;
      return await fn();
    },
    exists: () => Promise.resolve(true),
    stat: () =>
      Promise.resolve({
        isFile: true,
        isDirectory: false,
        isSymlink: false,
        size: 0,
        mtime: new Date(),
      }),
    readFile: (path: string) => {
      readPath = path;
      return Promise.resolve("");
    },
  };
  // `isLocalProject: false` matters. This context used to say `true`, which
  // reads as a denial test but no longer is one: an explicitly local project
  // carries the host-execution capability, so the surface is now supposed to
  // serve it. Only a shared runtime that was never granted execution belongs
  // here.
  const ctx = {
    projectDir: "/project",
    projectSlug: "project",
    proxyToken: "token",
    isLocalProject: false,
    adapter: { fs },
  } as unknown as HandlerContext;

  const result = await new SnippetHandler().handle(
    new Request("http://localhost/@components/button"),
    ctx,
  );
  assertEquals(result.response?.status, 503);
  assertEquals(result.response?.headers.get("content-type"), "application/problem+json");
  assertEquals(contextCalls, 0);
  assertEquals(readPath, undefined);
});

describe("SnippetHandler host-execution capability", () => {
  it("serves a shared runtime the host granted execution", async () => {
    // The granted counterpart to the test above. Without it, a handler that
    // simply denies every shared runtime, which is the pre-#366 behaviour,
    // passes the whole suite.
    let readPath: string | undefined;
    const fs = {
      symlinkSemantics: "none" as const,
      isMultiProjectMode: () => true,
      isContextualMode: () => true,
      runWithContext: async (
        _slug: string,
        _token: string,
        fn: () => Promise<unknown>,
      ) => await fn(),
      exists: () => Promise.resolve(true),
      stat: () =>
        Promise.resolve({
          isFile: true,
          isDirectory: false,
          isSymlink: false,
          size: 0,
          mtime: new Date(),
        }),
      readFile: (path: string) => {
        readPath = path;
        return Promise.resolve("export default function Button() {}\n");
      },
    };
    const ctx = {
      projectDir: "/project",
      projectSlug: "project",
      proxyToken: "token",
      isLocalProject: false,
      allowHostProjectCodeExecution: true,
      adapter: { fs },
    } as unknown as HandlerContext;

    const result = await new SnippetHandler().handle(
      new Request("http://localhost/@components/button"),
      ctx,
    );

    assertNotEquals(
      result.response?.status,
      503,
      "a granted shared executor must not return project-execution-unavailable",
    );
    assertNotEquals(readPath, undefined, "the granted path must reach the source read");
  });

  it("serves only snippet files that are not pages", async () => {
    const adapter = createMockAdapter();
    const others = [
      "app/plan/page.mdx",
      "app/plan/card.snippet.mdx",
      "docs/notes.md",
      "docs/card.mdx",
      "docs/card.snippet.md",
      "app/plan/page.tsx",
      "pages/plan.md",
      "site/plan/page.mdx",
      "content/routes/plan.mdx",
      "lib/data.ts",
      "package.json",
      "middleware.ts",
    ];
    for (const file of [...others, "elements/card.snippet.mdx"]) {
      adapter.fs.files.set(`/project/${file}`, "# Text");
    }
    const handler = new SnippetHandler({
      renderSnippet: (content: string) => Promise.resolve({ html: content, frontmatter: {} }),
    });
    const status = async (pathname: string) => {
      const result = await handler.handle(new Request(`http://localhost${pathname}`), {
        projectDir: "/project",
        isLocalProject: true,
        adapter,
        config: { directories: { app: "./site", pages: "content/routes" } },
      } as unknown as HandlerContext);
      return result.response?.status;
    };

    for (const file of others) {
      const encoded = `%${file.charCodeAt(0).toString(16)}${file.slice(1)}`;
      const names = [file, `/${file}`, file.toUpperCase(), encoded, encoded.replace("%", "%25")];
      for (const name of names) {
        assertEquals(await status(`/@/${name}`), 404, name);
        assertEquals(await status(`/@/docs/..%2f${name}`), 404, name);
      }
    }
    assertEquals(await status("/@/elements/card.snippet.mdx"), 200);
  });

  it("knows the page directories in every spelling of the settings", async () => {
    const adapter = createMockAdapter();
    for (const file of ["site/plan/card.snippet.mdx", "components/card.snippet.mdx"]) {
      adapter.fs.files.set(`/project/${file}`, "# Text");
    }
    const handler = new SnippetHandler({
      renderSnippet: (content: string) => Promise.resolve({ html: content, frontmatter: {} }),
    });
    const status = async (pathname: string, app: string) => {
      const result = await handler.handle(new Request(`http://localhost${pathname}`), {
        projectDir: "/project",
        isLocalProject: true,
        adapter,
        config: { directories: { app } },
      } as unknown as HandlerContext);
      return result.response?.status;
    };

    for (const app of ["site", "./site/", "@/site", "src/../site", "SITE//", "site\\\\plan"]) {
      assertEquals(await status("/@/site/plan/card.snippet.mdx", app), 404, app);
      assertEquals(await status("/@components/card", app), 200, app);
    }
    for (const app of ["", ".", "./", "src/.."]) {
      assertEquals(await status("/@components/card", app), 200, app);
      assertEquals(await status("/@/site/plan/card.snippet.mdx", app), 404, app);
    }
  });

  it("checks the name of the file that it reads", async () => {
    const adapter = createMockAdapter();
    const refused = [
      "docs/plan%2esnippet%2emdx",
      "docs/%61pp/card.snippet.mdx",
      "%61pp/card.snippet.mdx",
      "%70ages/card.snippet.mdx",
      ".well-known/card.snippet.mdx",
    ];
    for (const file of [...refused, "components/100%-width.snippet.mdx"]) {
      adapter.fs.files.set(`/project/${file}`, "# Text");
    }
    const handler = new SnippetHandler({
      renderSnippet: (content: string) => Promise.resolve({ html: content, frontmatter: {} }),
    });
    const status = async (pathname: string) => {
      const result = await handler.handle(new Request(`http://localhost${pathname}`), {
        projectDir: "/project",
        isLocalProject: true,
        adapter,
        config: { directories: { app: "docs/%61pp" } },
      } as unknown as HandlerContext);
      return result.response?.status;
    };

    for (const file of refused) assertEquals(await status(`/@/${file}`), 404, file);
    assertEquals(await status("/@components/100%-width"), 200);
  });

  it("does not serve a hidden file", async () => {
    const adapter = createMockAdapter();
    for (const file of [".notes.md", "docs/.drafts/notes.md", "components/.card.snippet.mdx"]) {
      adapter.fs.files.set(`/project/${file}`, "# Hidden");
    }
    const handler = new SnippetHandler({
      renderSnippet: (content: string) => Promise.resolve({ html: content, frontmatter: {} }),
    });
    for (
      const pathname of [
        "/@/.notes.md",
        "/@/docs/.drafts/notes.md",
        "/@/%2enotes.md",
        "/@components/.card",
      ]
    ) {
      const result = await handler.handle(new Request(`http://localhost${pathname}`), {
        projectDir: "/project",
        isLocalProject: true,
        adapter,
      } as unknown as HandlerContext);
      assertEquals(result.response?.status, 404, pathname);
    }
  });

  it("preserves the admitted prepared loader when source reads replace the adapter capability", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/components/button.snippet.mdx", "# Button");
    const originalLoader = {
      importModule: () => Promise.resolve({ graph: "admitted" }),
    };
    Object.assign(adapter, { moduleLoader: originalLoader });
    const read = adapter.fs.readFile.bind(adapter.fs);
    adapter.fs.readFile = async (path) => {
      const source = await read(path);
      Object.assign(adapter, {
        moduleLoader: {
          importModule: () => Promise.reject(new Error("Replacement graph must not execute")),
        },
      });
      return source;
    };
    let graph: unknown;
    const handler = new SnippetHandler({
      renderSnippet: async (_content, options) => {
        const { getRuntimeModuleLoader } = await import(
          "#veryfront/platform/adapters/module-loader.ts"
        );
        const loader = getRuntimeModuleLoader(options.adapter);
        if (!loader) throw new Error("Missing admitted prepared loader");
        graph = (await loader.importModule({ kind: "package", specifier: "react" })).graph;
        return { html: "<main>prepared</main>", frontmatter: {} };
      },
    });
    const result = await handler.handle(new Request("http://localhost/@components/button"), {
      projectDir: "/project",
      projectId: "project",
      projectSlug: "project",
      isLocalProject: true,
      adapter,
    } as unknown as HandlerContext);
    assertEquals(result.response?.status, 200);
    assertEquals(graph, "admitted");
  });

  it("passes the canonical enriched release identity to snippet rendering", async () => {
    let renderedReleaseId: string | undefined;
    let renderedProjectId: string | undefined;
    const handler = new SnippetHandler({
      renderSnippet: (_content, options) => {
        renderedProjectId = options.projectId;
        renderedReleaseId = options.releaseId;
        return Promise.resolve({ html: "<main>Snippet</main>", frontmatter: {} });
      },
    });
    const fs = {
      symlinkSemantics: "none" as const,
      isMultiProjectMode: () => false,
      isContextualMode: () => false,
      exists: () => Promise.resolve(true),
      stat: () =>
        Promise.resolve({
          isFile: true,
          isDirectory: false,
          isSymlink: false,
          size: 1,
          mtime: new Date(),
        }),
      readFile: () => Promise.resolve("# Snippet"),
    };
    const ctx = {
      projectDir: "/project",
      projectId: "serving-project",
      projectSlug: "serving-project",
      releaseId: "serving-release",
      enriched: {
        projectId: "canonical-project",
        projectSlug: "canonical-project",
        contentSourceId: "canonical-content",
        releaseId: "canonical-release",
      },
      isLocalProject: true,
      adapter: { fs },
    } as unknown as HandlerContext;

    const result = await handler.handle(
      new Request("http://localhost/@components/button"),
      ctx,
    );

    assertEquals(result.response?.status, 200);
    assertEquals(renderedReleaseId, "canonical-release");
    assertEquals(renderedProjectId, "serving-project");
  });
});

Deno.test("SnippetHandler preserves dedicated local rendering", async () => {
  let readPath: string | undefined;
  const fs = {
    symlinkSemantics: "none" as const,
    isMultiProjectMode: () => false,
    isContextualMode: () => false,
    exists: () => Promise.resolve(true),
    stat: () =>
      Promise.resolve({
        isFile: true,
        isDirectory: false,
        isSymlink: false,
        size: 0,
        mtime: new Date(),
      }),
    readFile: (path: string) => {
      readPath = path;
      return Promise.resolve("");
    },
  };
  const ctx = {
    projectDir: "/project",
    isLocalProject: true,
    adapter: { fs },
  } as unknown as HandlerContext;

  const result = await new SnippetHandler().handle(
    new Request("http://localhost/@components/button"),
    ctx,
  );
  assertEquals(result.response?.status, 404);
  assertEquals(readPath, "/project/components/button.snippet.mdx");
});
