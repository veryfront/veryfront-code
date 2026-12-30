import "#veryfront/schemas/_test-setup.ts";
import { isSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import type { HandlerContext } from "../types.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { MarkdownPreviewHandler } from "./markdown-preview.handler.ts";
import { GitHubFSAdapter } from "#veryfront/platform/adapters/fs/github/adapter.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  preparePreviewDocumentSourceSnapshot,
  seedPreviewDocumentSourceSnapshot,
} from "../request/source-snapshot-freshness.ts";

function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/project",
    ...overrides,
  } as HandlerContext;
}

describe("MarkdownPreviewHandler.metadata.enabled", () => {
  it("is enabled for a local project", () => {
    const handler = new MarkdownPreviewHandler();
    const ctx = makeCtx({ isLocalProject: true });
    assertEquals(handler.metadata.enabled?.(ctx), true);
  });

  it("is enabled for host-derived preview (mode: preview)", () => {
    // After VULN-SRV-1/2 fix, requestContext.mode === 'preview' only happens
    // when the Host / X-Forwarded-Host is server-trusted preview. The
    // x-environment client header is ignored — see request-context.test.ts.
    const handler = new MarkdownPreviewHandler();
    const ctx = makeCtx({
      isLocalProject: false,
      requestContext: { mode: "preview" } as HandlerContext["requestContext"],
    });
    assertEquals(handler.metadata.enabled?.(ctx), true);
  });

  it("is NOT enabled for a non-local production request", () => {
    const handler = new MarkdownPreviewHandler();
    const ctx = makeCtx({
      isLocalProject: false,
      requestContext: { mode: "production" } as HandlerContext["requestContext"],
    });
    assertEquals(handler.metadata.enabled?.(ctx), false);
  });

  it("is NOT enabled when no request context and not a local project", () => {
    const handler = new MarkdownPreviewHandler();
    const ctx = makeCtx({ isLocalProject: false });
    assertEquals(handler.metadata.enabled?.(ctx), false);
  });
});

it("MarkdownPreviewHandler keeps malformed YAML out of logs on fallback", async () => {
  const adapter = createMockAdapter();
  adapter.fs.files.set("/project/README.md", "---\ntitle: [SourceMarker\n---\n# Hello");
  const ctx = makeCtx({ isLocalProject: true, adapter });
  const records: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => records.push(entry));
  try {
    const result = await new MarkdownPreviewHandler().handle(
      new Request("http://localhost/README.md"),
      ctx,
    );
    assertEquals(result.continue, true);
    assertEquals(JSON.stringify(records).includes("SourceMarker"), false);
    assertEquals(records.find((entry) => entry.message === "Error rendering markdown")?.context, {
      rule: "frontmatter",
    });
  } finally {
    unsubscribe();
  }
});

it("MarkdownPreviewHandler admits the resolver result before reading", async () => {
  let reads = 0;
  const handler = new MarkdownPreviewHandler();
  const ctx = {
    projectDir: "/project",
    isLocalProject: true,
    adapter: {
      fs: {
        resolveFile: () => Promise.resolve("../outside/secret.md"),
        readFile: () => {
          reads += 1;
          return Promise.resolve("secret");
        },
      },
    },
  } as unknown as HandlerContext;

  const result = await handler.handle(new Request("http://localhost/README.md"), ctx);
  assertEquals(result.continue, true);
  assertEquals(reads, 0);
});

it("MarkdownPreviewHandler does not read a hidden file the resolver returns", async () => {
  const adapter = createMockAdapter();
  adapter.fs.files.set("/project/docs/.notes.md", "# Hidden");
  adapter.fs.files.set("/project/docs/notes.md", "# Shown");
  adapter.fs.files.set("/project/pages/docs/notes.md", "# Page");
  const request = async (resolved: string) => {
    adapter.fs.resolveFile = (path) => Promise.resolve(path === "docs/notes.md" ? resolved : null);
    const result = await new MarkdownPreviewHandler().handle(
      new Request("https://tenant.example/docs/notes.md"),
      makeCtx({ adapter, isLocalProject: true, securityConfig: null }),
    );
    return await result.response?.text() ?? "";
  };
  assertStringIncludes(await request("docs/notes.md"), "Shown</h1>");
  adapter.fs.files.set("/project/docs/notes.mdx", "# Component");
  assertEquals((await request("docs/notes.mdx")).includes("Component"), false);
  // A page has an address of its own.
  assertEquals((await request("pages/docs/notes.md")).includes("Page"), false);
  assertEquals((await request("docs/.notes.md")).includes("Hidden"), false);
});

it("MarkdownPreviewHandler leaves files of the page directories to page rendering", async () => {
  const adapter = createMockAdapter();
  for (const file of ["content/notes.md", "docs/notes.md"]) {
    adapter.fs.files.set(`/project/${file}`, "# Notes");
  }
  const request = (pathname: string, directories: Record<string, string>) =>
    new MarkdownPreviewHandler().handle(
      new Request(`https://tenant.example${pathname}`),
      makeCtx({ adapter, isLocalProject: true, securityConfig: null, config: { directories } }),
    );
  for (const pages of ["content", "./content/"]) {
    assertEquals((await request("/content/notes.md", { pages })).continue, true, pages);
    assertEquals((await request("/docs/notes.md", { pages })).response?.status, 200, pages);
  }
  assertEquals((await request("/docs/notes.md", { pages: "." })).response?.status, 200);
});

it("MarkdownPreviewHandler does not hand a hidden file to page rendering", async () => {
  const adapter = createMockAdapter();
  const files = ["pages/.notes.md", ".veryfront/notes.md", "pages/docs/shown.md"];
  for (const file of files) adapter.fs.files.set(`/project/${file}`, "# Notes");
  adapter.fs.resolveFile = (path) => {
    const relative = path.replace("/project/", "");
    return Promise.resolve(files.includes(relative) ? relative : null);
  };
  const request = (pathname: string) =>
    new MarkdownPreviewHandler().handle(
      new Request(`https://tenant.example${pathname}`),
      makeCtx({
        adapter,
        isLocalProject: true,
        securityConfig: null,
        config: { router: "pages" },
      }),
    );
  for (const pathname of ["/docs/shown.md", "/.veryfront/chat", "/items/.notes"]) {
    assertEquals((await request(pathname)).continue, true, pathname);
  }
  for (
    const pathname of [
      "/.notes.md",
      "/.veryfront/notes.md",
      "/docs/pages/.notes.md",
      "/docs/app/.notes.md",
      "//.notes.md",
      "/.notes.md/",
    ]
  ) {
    assertEquals((await request(pathname)).response?.status, 404, pathname);
  }
});

it("MarkdownPreviewHandler renders sanitized HTML without the host-execution grant", async () => {
  const adapter = createMockAdapter();
  adapter.fs.files.set(
    "/project/README.md",
    [
      "---",
      'title: "</title><script>titleScript()</script>"',
      'description: "\\"><script>descriptionScript()</script>"',
      "---",
      "# Readme",
      "<script>bodyScript()</script>",
      '<img src="x" onerror="imageScript()">',
      "",
      "[link](javascript:linkScript())",
    ].join("\n"),
  );
  Object.assign(adapter.fs, {
    isMultiProjectMode: () => true,
    runWithContext: (_slug: string, _token: string, fn: () => Promise<unknown>) => fn(),
  });

  const result = await new MarkdownPreviewHandler().handle(
    new Request("https://tenant.example/README.md"),
    makeCtx({ adapter, isLocalProject: false, securityConfig: null }),
  );

  assertEquals(result.response?.status, 200);
  const html = await result.response!.text();
  assertStringIncludes(html, "Readme</h1>");
  assertStringIncludes(html, "<a>link</a>");
  for (const unsafe of ["<script>", "bodyScript", "onerror", "linkScript"]) {
    assertEquals(html.includes(unsafe), false, unsafe);
  }
});

describe("MarkdownPreviewHandler host-execution capability", () => {
  it("renders once the host grants execution", async () => {
    let reads = 0;
    const ctx = {
      projectDir: "/remote/project",
      projectSlug: "project",
      proxyToken: "token",
      isLocalProject: false,
      requestContext: { mode: "preview" },
      adapter: {
        fs: {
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
          readFile: () => {
            reads++;
            return Promise.resolve("# Readme\n");
          },
        },
      },
      securityConfig: null,
      allowHostProjectCodeExecution: true,
    } as unknown as HandlerContext;

    const result = await new MarkdownPreviewHandler().handle(
      new Request("https://tenant.example/README.md"),
      ctx,
    );

    assertEquals(
      result.response?.status,
      200,
      "a granted shared executor must serve the rendered preview",
    );
    assertEquals(
      result.response?.headers.get("content-type"),
      "text/html; charset=utf-8",
      "the granted preview must be served as HTML",
    );
    assertStringIncludes(
      await result.response!.text(),
      "Readme",
      "the rendered HTML must carry the markdown heading",
    );
    // Not merely "did not 503": the granted request has to actually reach the
    // shared filesystem, otherwise a fallthrough returning no response passes.
    assertNotEquals(reads, 0, "the granted path must reach the project source read");
  });
});

it("MarkdownPreviewHandler rejects a generation newer than its bound config", async () => {
  let sourceVersion = 1;
  let sourceReads = 0;
  const ctx = {
    projectDir: "/remote/project",
    projectSlug: "project",
    projectId: "project-1",
    proxyToken: "token",
    isLocalProject: false,
    requestContext: { branch: "feature", mode: "preview" },
    parsedDomain: { branch: null },
    adapter: {
      fs: {
        isMultiProjectMode: () => true,
        runWithContext: async (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
        ) => {
          sourceVersion = 2;
          return await fn();
        },
        getSourceSnapshotIdentity: () => "branch:project:feature",
        getSourceSnapshotVersion: () => sourceVersion,
        readFile: () => {
          sourceReads++;
          return Promise.resolve("# stale");
        },
      },
    },
    securityConfig: null,
    allowHostProjectCodeExecution: true,
  } as unknown as HandlerContext;
  seedPreviewDocumentSourceSnapshot(ctx, {
    identity: "branch:project:feature",
    version: 1,
  });

  const rejection = await assertRejects(() =>
    new MarkdownPreviewHandler().handle(
      new Request("https://tenant.example/notes.md"),
      ctx,
    )
  );

  assertInstanceOf(rejection, VeryfrontError);
  assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
  assertEquals(sourceReads, 0, "Markdown must reject before reading the newer generation");
});

it("MarkdownPreviewHandler rejects a generation that changes during rendering", async () => {
  let sourceVersion = 1;
  let sourceReads = 0;
  const ctx = {
    projectDir: "/remote/project",
    projectSlug: "project",
    projectId: "project-1",
    proxyToken: "token",
    isLocalProject: false,
    requestContext: { branch: "feature", mode: "preview" },
    parsedDomain: { branch: null },
    adapter: {
      fs: {
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        symlinkSemantics: "none" as const,
        isMultiProjectMode: () => true,
        isContextualMode: () => true,
        runWithContext: async (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
        ) => await fn(),
        ensureSourceSnapshotFresh: () => Promise.resolve(),
        getSourceSnapshotIdentity: () => "branch:project:feature",
        getSourceSnapshotVersion: () => sourceVersion,
        exists: () => Promise.resolve(true),
        stat: () =>
          Promise.resolve({
            isFile: true,
            isDirectory: false,
            isSymlink: false,
            size: 0,
            mtime: new Date(),
          }),
        readFile: () => {
          sourceReads++;
          sourceVersion++;
          return Promise.resolve("# newer generation");
        },
      },
    },
    securityConfig: null,
    allowHostProjectCodeExecution: true,
  } as unknown as HandlerContext;
  seedPreviewDocumentSourceSnapshot(ctx, {
    identity: "branch:project:feature",
    version: sourceVersion,
  });

  const rejection = await assertRejects(() =>
    new MarkdownPreviewHandler().handle(
      new Request("https://tenant.example/notes.md"),
      ctx,
    )
  );

  assertInstanceOf(rejection, VeryfrontError);
  assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
  assertEquals(isSourceSnapshotChangedError(rejection), true);
  assertEquals(sourceReads, 1, "the post-render check must observe the generation that was read");
});

it("MarkdownPreviewHandler rejects a generation that keeps moving as a snapshot change", async () => {
  let sourceVersion = 1;
  let reclassifications = 0;
  const ctx = {
    projectDir: "/remote/project",
    projectSlug: "project",
    projectId: "project-1",
    proxyToken: "token",
    isLocalProject: false,
    requestContext: { branch: "feature", mode: "preview" },
    parsedDomain: { branch: null },
    adapter: {
      fs: {
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        symlinkSemantics: "none" as const,
        isMultiProjectMode: () => true,
        isContextualMode: () => true,
        runWithContext: async (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
        ) => await fn(),
        ensureSourceSnapshotFresh: () => Promise.resolve(),
        getSourceSnapshotIdentity: () => "branch:project:feature",
        getSourceSnapshotVersion: () => sourceVersion,
        exists: () => Promise.resolve(true),
        stat: () =>
          Promise.resolve({
            isFile: true,
            isDirectory: false,
            isSymlink: false,
            size: 0,
            mtime: new Date(),
          }),
        readFile: () => {
          sourceVersion++;
          return Promise.resolve("# moving generation");
        },
      },
    },
    securityConfig: null,
    allowHostProjectCodeExecution: true,
  } as unknown as HandlerContext;
  await preparePreviewDocumentSourceSnapshot(ctx, () => {
    reclassifications++;
    return Promise.resolve({ continue: true });
  });

  const rejection = await assertRejects(() =>
    new MarkdownPreviewHandler().handle(
      new Request("https://tenant.example/notes.md"),
      ctx,
    )
  );

  assertInstanceOf(rejection, VeryfrontError);
  assertEquals(rejection.status, 503);
  assertEquals(isSourceSnapshotChangedError(rejection), true);
  assertEquals(reclassifications > 0, true);
});

it("MarkdownPreviewHandler admits and reads through a real wrapped GitHub adapter", async () => {
  const originalFetch = globalThis.fetch;
  let contentReads = 0;
  globalThis.fetch = (input) => {
    const url = String(input);
    if (url.includes("/git/trees/")) {
      return Promise.resolve(Response.json({
        sha: "tree",
        tree: [{
          path: "README.md",
          mode: "100644",
          type: "blob",
          sha: "readme",
          size: 7,
        }],
        truncated: false,
      }));
    }
    if (url.includes("/contents/README.md")) {
      contentReads += 1;
      const content = "---\nprose: false\n---\n# Hello";
      return Promise.resolve(Response.json({
        type: "file",
        name: "README.md",
        path: "README.md",
        sha: "readme",
        size: content.length,
        content: btoa(content),
        encoding: "base64",
        download_url: null,
      }));
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };

  const github = new GitHubFSAdapter({
    type: "github",
    projectDir: "/project",
    github: { token: "token", owner: "owner", repo: "repo" },
  });
  const fs = new FSAdapterWrapper(github);
  try {
    const result = await new MarkdownPreviewHandler().handle(
      new Request("http://localhost/README.md"),
      makeCtx({
        isLocalProject: true,
        adapter: { fs } as unknown as HandlerContext["adapter"],
      }),
    );
    assertEquals(result.continue, true);
    assertEquals(contentReads, 1);
  } finally {
    await fs.shutdown();
    globalThis.fetch = originalFetch;
  }
});
