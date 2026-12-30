import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { IMPORT_SPECIFIER_LIMIT, MDX_SOURCE_LIMIT } from "#veryfront/errors";
import { createCacheBackend } from "#veryfront/cache/backend.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { makeTempDirWithOptions, withEnv } from "#veryfront/testing/deno-compat.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";
import { snippetCacheKey, snippetScope } from "#veryfront/rendering/snippet-renderer.ts";

Deno.test("module admission returns a public MDX size diagnostic", async () => {
  await ensureDefaultParserContracts();
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-module-admission-" });
  try {
    await Deno.mkdir(`${projectDir}/pages`);
    await Deno.writeTextFile(
      `${projectDir}/pages/reference.mdx`,
      "Ordinary reference prose. ".repeat(11000),
    );
    const response = await serveModule(
      new Request("http://localhost/_vf_modules/pages/reference.mdx"),
      { projectId: "module-admission-diagnostic", projectDir, adapter: denoAdapter, dev: false },
    );
    assertEquals(response.status, 500);
    assertStringIncludes(
      await response.text(),
      "MDX source exceeds 262144 characters. Split the content into smaller documents.",
    );
  } finally {
    await stop();
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("cross-project MDX returns the same public size diagnostic", async () => {
  await ensureDefaultParserContracts();
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-cross-admission-" });
  try {
    const response = await withMockFetch(
      () => Promise.resolve(new Response("x".repeat(262145))),
      () =>
        serveModule(
          new Request("http://localhost/_vf_modules/_cross/reference/@/page.mdx"),
          { projectId: "cross-admission", projectDir, adapter: denoAdapter, dev: false },
        ),
    );
    assertEquals(response.status, MDX_SOURCE_LIMIT.status);
    assertEquals(
      await response.text(),
      '// Transform Error\nthrow new Error("MDX source exceeds 262144 characters. Split the content into smaller documents.");',
    );
  } finally {
    await stop();
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("local SSR snippet reports the import-map prefix limit", async () => {
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-snippet-admission-" });
  try {
    await withEnv({ VF_CACHE_BACKEND: "disk", VF_DISK_CACHE_DIR: projectDir }, async () => {
      const projectId = "snippet-admission";
      const hash = "a790edeba13ccca8";
      const scope = snippetScope({ isLocalProject: true });
      const cache = await createCacheBackend({ keyPrefix: "snippet" });
      await cache.set(
        snippetCacheKey(projectId, hash, scope),
        JSON.stringify({
          projectId,
          scope,
          filePath: "pages/reference",
          projectSlug: projectId,
          frontmatter: {},
          code: `import "pkg/${"a".repeat(8189)}";`,
        }),
        600,
      );
      await Deno.writeTextFile(
        `${projectDir}/deno.json`,
        JSON.stringify({ imports: { "pkg/": "./lib/" } }),
      );
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/_snippets/${hash}.js?ssr=true`),
        {
          projectId,
          projectUUID: projectId,
          projectDir,
          adapter: denoAdapter,
          dev: false,
          isLocalProject: true,
          allowSSRModuleMode: true,
        },
      );
      const body = await response.text();
      assertEquals(response.status, IMPORT_SPECIFIER_LIMIT.status, body.slice(0, 120));
      assertEquals(
        body,
        '// Transform Error\nthrow new Error("Import specifier exceeds 8192 characters");',
      );
    });
  } finally {
    await stop();
    await Deno.remove(projectDir, { recursive: true });
  }
});
