import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { ContentProcessor } from "#veryfront/extensions/content/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { isValidCacheKey } from "#veryfront/cache/keys.ts";
import { computeHash } from "#veryfront/utils";
import { clearReactVersionCache } from "#veryfront/transforms/esm/package-registry.ts";
import { DEPENDENCY_PINNING_ENV_FLAG } from "#veryfront/release-assets/constants.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { getProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";
import {
  __setHostPageRenderingRefusedForTests,
  SSR_ISOLATION_UNAVAILABLE_DETAIL,
} from "./ssr-isolation-gate.ts";
import {
  buildSnippetModuleUrl,
  clearSnippetCache,
  clearSnippetCacheForProject,
  getCompiledSnippet,
  getCompiledSnippetAsync,
  renderSnippet,
  snippetCacheKey,
  snippetHash,
  snippetScope,
  wrapSnippetInHTMLShell,
} from "./snippet-renderer.ts";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    deleteEnv(name);
  } else {
    setEnv(name, value);
  }
}

/**
 * Drive renderSnippet past its dependency-snapshot guard and into the compile
 * step with a stub ContentProcessor, so both the error path and the cache
 * seeding path are reachable without the MDX extension.
 */
async function withContentProcessor<T>(
  compileMdx: ContentProcessor["compileMdx"],
  fn: () => Promise<T>,
): Promise<T> {
  const previous = tryResolve<ContentProcessor>("ContentProcessor");
  register<ContentProcessor>("ContentProcessor", {
    compileMdx,
    compileMarkdown: compileMdx,
    getRemarkPlugins: () => [],
    getRehypePlugins: () => [],
  });
  try {
    return await fn();
  } finally {
    unregister("ContentProcessor");
    if (previous !== undefined) register<ContentProcessor>("ContentProcessor", previous);
  }
}

/** Compile stub that always succeeds, so renderSnippet reaches its cache write. */
const compileToStubModule: ContentProcessor["compileMdx"] = () =>
  Promise.resolve({
    compiledCode: "export default function Snippet() { return null; }",
    frontmatter: {},
    globals: {},
  });

/**
 * Module server base that cannot be dialled by construction: the port is outside
 * the valid range, so `import()` rejects while parsing the specifier and no
 * socket is ever opened. renderSnippet writes the snippet cache entry before it
 * imports the compiled module, so seeding only needs that import to fail -- and
 * failing at URL-parse time keeps this unit hermetic instead of betting that a
 * fixed "unroutable" port is unused on the host running the suite.
 */
const UNDIALABLE_MODULE_SERVER_URL = "http://127.0.0.1:99999";

const fixtureId = "snippet-cache-project";
const fixtureDir = "/snippet-cache-project";

async function seedSnippet(
  mdxContent: string,
  projectSlug: string,
  isLocalProject = false,
  filePath?: string,
): Promise<string> {
  const adapter = createMockAdapter();
  await withContentProcessor(
    compileToStubModule,
    () =>
      renderSnippet(mdxContent, {
        mode: "production",
        filePath,
        projectDir: fixtureDir,
        projectSlug,
        projectId: isLocalProject ? undefined : fixtureId,
        adapter,
        isLocalProject,
        moduleServerUrl: UNDIALABLE_MODULE_SERVER_URL,
      }),
  );
  const hash = await snippetHash(
    mdxContent,
    isLocalProject ? fixtureDir : fixtureId,
    snippetScope({ isLocalProject }),
    filePath ?? "_snippets/inline",
  );
  assertEquals(
    getCompiledSnippet(
      hash,
      isLocalProject ? fixtureDir : fixtureId,
      snippetScope({ isLocalProject }),
    ) !== undefined,
    true,
    "seeding must leave the compiled snippet in the cache without dialling a module server",
  );
  return hash;
}

describe("prepared snippet admission", () => {
  it("requires an admitted source identifier before inline compilation", async () => {
    const adapter = createMockAdapter();
    let imported = false;
    Object.assign(adapter, {
      moduleLoader: {
        importModule: () => {
          imported = true;
          throw new Error("unknown prepared source");
        },
      },
    });
    let compiled = false;
    await withContentProcessor(() => {
      compiled = true;
      return Promise.resolve({
        compiledCode: "export default () => null",
        frontmatter: {},
        globals: {},
      });
    }, () =>
      assertRejects(
        () =>
          renderSnippet("# inline", {
            adapter,
            projectDir: "/prepared",
            mode: "production",
          }),
        Error,
        "Prepared snippet rendering requires an admitted filePath",
      ));
    assertEquals(compiled, false);
    assertEquals(imported, false);
  });
});

describe("rendering/snippet-renderer", () => {
  describe("buildSnippetModuleUrl", () => {
    it("binds SSR snippet imports to the captured dependency snapshot", () => {
      assertEquals(
        buildSnippetModuleUrl(
          "https://modules.example",
          "snippet-hash",
          123,
          "on:snapshot-a",
        ),
        "https://modules.example/_vf_modules/_snippets/snippet-hash.js?ssr=true&v=123&pins=on%3Asnapshot-a",
      );
    });

    it("preserves the flag-off URL shape", () => {
      assertEquals(
        buildSnippetModuleUrl(
          "https://modules.example",
          "snippet-hash",
          123,
          "off",
        ),
        "https://modules.example/_vf_modules/_snippets/snippet-hash.js?ssr=true&v=123",
      );
    });
  });

  describe("wrapSnippetInHTMLShell", () => {
    it("uses the hydration runtime baked into an aged release", async () => {
      const projectDir = await Deno.makeTempDir({ prefix: "vf-snippet-release-" });
      const agedRuntimePath = "/_veryfront/hydration-runtime.1a2b3c4d.js";
      const adapter = { fs: createFileSystem() } as unknown as RuntimeAdapter;

      try {
        await Deno.mkdir(`${projectDir}/custom-output/_veryfront`, { recursive: true });
        await Deno.writeTextFile(`${projectDir}/custom-output${agedRuntimePath}`, "export {};");

        const html = await wrapSnippetInHTMLShell(
          "<main>Aged snippet</main>",
          { title: "Aged snippet", slug: "aged-snippet" },
          {
            mode: "production",
            projectDir,
            adapter,
            releaseId: "release-aged",
            moduleServerUrl: "http://127.0.0.1:3000",
            config: { build: { outDir: "custom-output" } },
          },
          {
            hash: "snippet-hash",
            moduleServerBase: "http://127.0.0.1:3000",
            dependencyPinningCacheKey: "off",
          },
        );

        assertEquals(html.includes(agedRuntimePath), true);
        assertEquals(html.includes(getProdHydrationModulePath()), false);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  describe("renderSnippet", () => {
    it("rejects shared snippet execution without invoking accessor-backed grants", async () => {
      const adapter = createMockAdapter();
      Object.assign(adapter.fs, { isMultiProjectMode: () => true });
      let accessorCalls = 0;
      let compileCalls = 0;
      const options = {
        mode: "development" as const,
        projectDir: "/shared-snippet",
        projectId: "shared-snippet",
        adapter,
        moduleServerUrl: UNDIALABLE_MODULE_SERVER_URL,
      };
      Object.defineProperty(options, "isLocalProject", {
        get() {
          accessorCalls++;
          return true;
        },
      });
      await withContentProcessor(() => {
        compileCalls++;
        throw new Error("Unadmitted snippet must not compile");
      }, async () => {
        await assertRejects(
          () => renderSnippet("# denied", options),
          undefined,
          "isolated project runtime",
        );
      });
      assertEquals(compileCalls, 0);
      assertEquals(accessorCalls, 0);
    });

    it("refuses before compiling when host page rendering is refused", async () => {
      let compileCalls = 0;
      __setHostPageRenderingRefusedForTests(true);
      try {
        await withContentProcessor(() => {
          compileCalls++;
          throw new Error("Refused snippet must not compile");
        }, async () => {
          await assertRejects(
            () =>
              renderSnippet("# refused", {
                mode: "development",
                projectDir: "/refused-snippet",
                adapter: createMockAdapter(),
                isLocalProject: true,
              }),
            undefined,
            SSR_ISOLATION_UNAVAILABLE_DETAIL,
          );
        });
      } finally {
        __setHostPageRenderingRefusedForTests(undefined);
      }
      assertEquals(compileCalls, 0);
    });

    it("honors an explicit host grant for shared snippet compilation", async () => {
      const adapter = createMockAdapter();
      Object.assign(adapter.fs, { isMultiProjectMode: () => true });
      let compileCalls = 0;
      const previous = getHostEnv(DEPENDENCY_PINNING_ENV_FLAG);
      setEnv(DEPENDENCY_PINNING_ENV_FLAG, "false");
      try {
        const result = await withContentProcessor(() => {
          compileCalls++;
          throw new Error("Admitted snippet compile");
        }, () =>
          renderSnippet(
            "# admitted",
            {
              mode: "development",
              projectDir: "/shared-snippet",
              adapter,
              isLocalProject: false,
              allowHostProjectCodeExecution: true,
              moduleServerUrl: UNDIALABLE_MODULE_SERVER_URL,
            } as Parameters<typeof renderSnippet>[1],
          ));
        assertEquals(compileCalls, 1);
        assertEquals(result.html.includes("Admitted snippet compile"), true);
      } finally {
        restoreEnv(DEPENDENCY_PINNING_ENV_FLAG, previous);
      }
    });

    it("fails before caching when dependency metadata is malformed", async () => {
      const originalFlag = getHostEnv(DEPENDENCY_PINNING_ENV_FLAG);
      const projectDir = "/malformed-snippet-project";
      const projectSlug = "malformed-snippet";
      const mdxContent = "# This must not be cached";
      const hash = (await computeHash(mdxContent + projectSlug)).slice(0, 16);
      const adapter = createMockAdapter();
      const stat = adapter.fs.stat.bind(adapter.fs);
      adapter.fs.stat = async (path) => ({
        ...await stat(path),
        mtime: new Date(1),
      });
      adapter.fs.files.set(`${projectDir}/package.json`, "{not valid json");

      try {
        setEnv(DEPENDENCY_PINNING_ENV_FLAG, "1");
        clearReactVersionCache();

        await assertRejects(
          () =>
            renderSnippet(mdxContent, {
              mode: "production",
              projectDir,
              projectSlug,
              projectId: "project-a",
              adapter,
              isLocalProject: false,
            }),
          Error,
          "Dependency pinning snapshot is unavailable: on:unknown",
        );
        assertEquals(getCompiledSnippet(hash, "project-a", snippetScope({})), undefined);
      } finally {
        restoreEnv(DEPENDENCY_PINNING_ENV_FLAG, originalFlag);
        clearReactVersionCache();
      }
    });

    for (const content of ["hello <SourceMarker>", "<SourceMarker>"]) {
      it(`keeps parser details out of logs for ${content}`, async () => {
        const records: LogEntry[] = [];
        const unsubscribe = __subscribeLogRecordEmitter((entry) => records.push(entry));
        try {
          const { html } = await renderSnippet(content, {
            mode: "development",
            projectDir: "/snippet-error-project",
            projectSlug: "snippet-source-error",
            projectId: "snippet-error-project",
            adapter: createMockAdapter(),
            isLocalProject: false,
          });
          assertStringIncludes(html, "SourceMarker");
          assertEquals(JSON.stringify(records).includes("SourceMarker"), false);
          assertEquals(
            records.find((entry) => entry.message === "Render failed")?.context?.rule,
            "end-tag-mismatch",
          );
        } finally {
          unsubscribe();
        }
      });
    }

    /** Compile stub whose failure message carries attacker-influenced markup. */
    const failWithHostileMessage: ContentProcessor["compileMdx"] = () =>
      Promise.reject(new Error("compile failed <img src=x onerror=1>"));

    async function renderFailingSnippet(mode: "development" | "production"): Promise<string> {
      const adapter = createMockAdapter();
      const result = await withContentProcessor(
        failWithHostileMessage,
        () =>
          renderSnippet("# Never compiles", {
            mode,
            projectDir: "/snippet-error-project",
            projectSlug: `snippet-error-${mode}`,
            projectId: "snippet-error-project",
            adapter,
            isLocalProject: false,
          }),
      );
      return result.html;
    }

    it("keeps server stack frames out of a production error page", async () => {
      const html = await renderFailingSnippet("production");

      assertEquals(
        html.includes('<div class="error-stack">'),
        false,
        "production snippet errors must not emit a stack block",
      );
      assertEquals(
        html.includes(" at "),
        false,
        "production snippet errors must not leak stack frames",
      );
    });

    it("shows the stack on a development error page", async () => {
      const html = await renderFailingSnippet("development");

      assertEquals(
        html.includes('<div class="error-stack">'),
        true,
        "development snippet errors must show the stack",
      );
    });

    it("escapes the compile error message in the error page", async () => {
      const html = await renderFailingSnippet("production");

      assertEquals(
        html.includes("&lt;img src=x onerror=1&gt;"),
        true,
        "the compile error message must be HTML-escaped",
      );
      assertEquals(
        html.includes("<img src=x"),
        false,
        "an attacker-influenced compile error message must never reach the page as markup",
      );
    });
  });

  describe("snippet module requests", () => {
    async function request(hash: string, projectUUID?: string, isLocalProject = false) {
      const { serveModule } = await import("#veryfront/modules/server/module-server.ts");
      return serveModule(
        new Request(`https://fixture-a.example/_vf_modules/_snippets/${hash}.js`),
        {
          projectUUID,
          projectSlug: "fixture-a",
          projectId: fixtureDir,
          projectDir: fixtureDir,
          adapter: createMockAdapter(),
          dev: true,
          isLocalProject,
        },
      );
    }

    it("serves cached snippet modules in their project context", async () => {
      const hash = await seedSnippet("# Module request", "fixture-a");
      try {
        const owner = await request(hash, fixtureId);
        assertEquals(owner.status, 200);
        assertStringIncludes(await owner.text(), "Snippet");
        assertEquals((await request(hash, "another-project")).status, 404);
        assertEquals(getCompiledSnippet(hash, "another-project", snippetScope({})), undefined);
      } finally {
        clearSnippetCacheForProject("fixture-a");
      }
    });

    it("keeps identical content in different files distinct", async () => {
      const left = await seedSnippet("# Same content", "fixture-a", false, "left/card.snippet.mdx");
      const right = await seedSnippet(
        "# Same content",
        "fixture-a",
        false,
        "right/card.snippet.mdx",
      );
      try {
        assertEquals(left === right, false);
        assertEquals((await request(left, fixtureId)).status, 200);
        assertEquals((await request(right, fixtureId)).status, 200);
      } finally {
        clearSnippetCacheForProject("fixture-a");
      }
    });

    it("does not reuse a preview module in a release", async () => {
      const hash = await seedSnippet("# Preview scope", "fixture-a");
      const { serveModule } = await import("#veryfront/modules/server/module-server.ts");
      try {
        const response = await serveModule(
          new Request(`https://fixture-a.example/_vf_modules/_snippets/${hash}.js`),
          {
            projectUUID: fixtureId,
            projectId: fixtureDir,
            projectDir: fixtureDir,
            adapter: createMockAdapter(),
            mode: "production",
            releaseId: "fixture-release",
            isLocalProject: false,
          },
        );
        assertEquals(response.status, 404);
      } finally {
        clearSnippetCacheForProject("fixture-a");
      }
    });

    it("uses the project directory only for explicit local previews", async () => {
      const hash = await seedSnippet("# Local module", "fixture-a", true);
      try {
        assertEquals((await request(hash, undefined, true)).status, 200);
        assertEquals((await request(hash)).status, 404);
      } finally {
        clearSnippetCacheForProject("fixture-a");
      }
    });
  });

  describe("getCompiledSnippet", () => {
    for (const local of [false, true]) {
      it(`preserves two-argument lookups for ${local ? "local" : "remote"} snippets`, async () => {
        const hash = await seedSnippet("# Compatible lookup", "compatible-project", local);
        const projectId = local ? fixtureDir : fixtureId;
        const code = getCompiledSnippet(hash, projectId, snippetScope({ isLocalProject: local }));
        assertEquals(typeof code, "string");
        assertEquals(getCompiledSnippet(hash, projectId), code);
        assertEquals(await getCompiledSnippetAsync(hash, projectId), code);
        assertEquals(getCompiledSnippet(hash, "another-project"), undefined);
        assertEquals(await getCompiledSnippetAsync(hash, "another-project"), undefined);
        assertEquals(
          getCompiledSnippet(hash, projectId, snippetScope({ releaseId: "other" })),
          undefined,
        );
        clearSnippetCacheForProject("compatible-project");
        assertEquals(getCompiledSnippet(hash, projectId), undefined);
        assertEquals(
          getCompiledSnippet(hash, projectId, snippetScope({ isLocalProject: local })),
          undefined,
        );
      });
    }

    it("should return undefined for non-existent hash", () => {
      assertEquals(getCompiledSnippet("nonexistent-hash", fixtureId, snippetScope({})), undefined);
    });

    it("should return undefined for empty hash", () => {
      assertEquals(getCompiledSnippet("", fixtureId, snippetScope({})), undefined);
    });
  });

  describe("clearSnippetCache", () => {
    it("should evict every cached snippet", async () => {
      const hash = await seedSnippet("# Global clear", "clear-all-project");
      assertEquals(
        getCompiledSnippet(hash, fixtureId, snippetScope({})) !== undefined,
        true,
        "the snippet must be cached before clearing",
      );

      clearSnippetCache();

      assertEquals(
        getCompiledSnippet(hash, fixtureId, snippetScope({})),
        undefined,
        "clearSnippetCache must evict every cached snippet",
      );
    });

    it("should be idempotent", async () => {
      const hash = await seedSnippet("# Idempotent clear", "clear-idempotent-project");
      assertEquals(
        getCompiledSnippet(hash, fixtureId, snippetScope({})) !== undefined,
        true,
        "the snippet must be cached before clearing",
      );

      clearSnippetCache();
      clearSnippetCache();

      assertEquals(
        getCompiledSnippet(hash, fixtureId, snippetScope({})),
        undefined,
        "clearing an already empty cache must leave it empty",
      );
    });
  });

  describe("clearSnippetCacheForProject", () => {
    it("should clear without error for unknown project", async () => {
      const hashA = await seedSnippet("# Unknown project A", "project-a");
      const hashB = await seedSnippet("# Unknown project B", "project-b");

      clearSnippetCacheForProject("unknown-project");

      assertEquals(
        getCompiledSnippet(hashA, fixtureId, snippetScope({})) !== undefined,
        true,
        "clearing an unknown project must leave project-a's compiled snippet intact",
      );
      assertEquals(
        getCompiledSnippet(hashB, fixtureId, snippetScope({})) !== undefined,
        true,
        "clearing an unknown project must leave project-b's compiled snippet intact",
      );
      clearSnippetCache();
    });

    it("should not affect other projects", async () => {
      const hashA = await seedSnippet("# Tenant A", "project-a");
      const hashB = await seedSnippet("# Tenant B", "project-b");

      clearSnippetCacheForProject("project-a");

      assertEquals(
        getCompiledSnippet(hashA, fixtureId, snippetScope({})),
        undefined,
        "clearSnippetCacheForProject must evict the target project's compiled snippets",
      );
      assertEquals(
        getCompiledSnippet(hashB, fixtureId, snippetScope({})) !== undefined,
        true,
        "clearing project-a must leave project-b's compiled snippet intact",
      );
      clearSnippetCache();
    });
  });
});

Deno.test("snippet keys satisfy the API cache policy", () => {
  const key = snippetCacheKey(
    "fixture-project",
    "0123456789abcdef",
    snippetScope({
      contentSourceId: "branch:feature/one",
      branch: "feature/one",
    }),
  );
  assertEquals(key.startsWith("v3:"), true);
  assertEquals(
    snippetCacheKey("fixture-project", "0123456789abcdef").startsWith("v3-lookup:"),
    true,
  );
  assertEquals(isValidCacheKey(`snippet:${key}`), true);
});
