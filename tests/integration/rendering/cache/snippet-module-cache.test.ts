import "#veryfront/schemas/_test-setup.ts";
import { createCacheBackend } from "#veryfront/cache/backend.ts";
import { handleModuleServer } from "#veryfront/server/handlers/request/module/module-server-handler.ts";
import { buildEnrichedContext } from "#veryfront/server/context/enriched-context.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import { validateVeryfrontConfig } from "#veryfront/config/schemas/index.ts";
import { ResponseBuilder } from "#veryfront/security/index.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import {
  clearSnippetCacheForProject,
  getCompiledSnippet,
  getCompiledSnippetAsync,
  snippetCacheKey,
  snippetScope,
} from "#veryfront/rendering/snippet-renderer.ts";

describe("shared snippet cache", () => {
  it("serves compiled modules in their project context", async () => {
    const cacheDir = await makeTempDir({ prefix: "vf-snippet-module-" });
    const oldBackend = getHostEnv("VF_CACHE_BACKEND");
    const oldDir = getHostEnv("VF_DISK_CACHE_DIR");
    setEnv("VF_CACHE_BACKEND", "disk");
    setEnv("VF_DISK_CACHE_DIR", cacheDir);
    try {
      const ownerId = "fixture-owner";
      const ownerSlug = "fixture-a";
      const hash = "a790edeba13ccca7";
      const cache = await createCacheBackend({ keyPrefix: "snippet" });
      assertEquals(cache.type, "disk");
      const scope = snippetScope({ contentSourceId: "branch:main" });
      const key = (id: string, value = scope) => snippetCacheKey(id, hash, value);
      const code =
        'import { label } from "./label.ts"; export default function Snippet() { return label; }';
      const entry = JSON.stringify({
        code,
        scope,
        filePath: "/snippet-cache-project/components/card.snippet.mdx",
        frontmatter: {},
        projectSlug: ownerSlug,
        projectId: ownerId,
      });
      const compatibilityHash = "compatibility-fixture";
      await cache.set(snippetCacheKey(ownerId, compatibilityHash), entry, 600);
      await cache.set(snippetCacheKey("another-project", compatibilityHash), entry, 600);
      assertEquals(getCompiledSnippet(compatibilityHash, ownerId), undefined);
      assertEquals(await getCompiledSnippetAsync(compatibilityHash, "another-project"), undefined);
      assertEquals(await getCompiledSnippetAsync(compatibilityHash, ownerId), code);
      assertEquals(getCompiledSnippet(compatibilityHash, ownerId), code);
      assertEquals(getCompiledSnippet(compatibilityHash, ownerId, scope), code);
      await cache.set(key(ownerId), entry, 600);
      await cache.set(
        key(ownerId, snippetScope({ releaseId: "release-a", contentSourceId: "branch:main" })),
        entry,
        600,
      );
      const releaseScope = snippetScope({ releaseId: "release-b", contentSourceId: "branch:main" });
      await cache.set(
        key(ownerId, releaseScope),
        JSON.stringify({ ...JSON.parse(entry), scope: releaseScope }),
        600,
      );
      await cache.set(key("another-project"), entry, 600);
      await cache.set(`${ownerId}:${hash}`, entry, 600);
      await cache.set(hash, JSON.stringify({ code, frontmatter: {}, projectSlug: ownerSlug }), 600);
      const legacyHash = "legacy-fixture-hash";
      await cache.set(`${ownerId}:${legacyHash}`, entry, 600);
      await cache.set(legacyHash, entry, 600);
      assertEquals(await getCompiledSnippetAsync(legacyHash, ownerId, scope), undefined);
      assertEquals(getCompiledSnippet(hash, ownerId, scope), undefined);
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        "/snippet-cache-project/components/label.js",
        'export const label = "fixture";',
      );
      const config = validateVeryfrontConfig({});
      const projectDir = "/snippet-cache-project";
      const request = async (
        projectId: string | undefined,
        projectSlug: string,
        releaseId?: string,
        branch: string | null = null,
      ) => {
        const result = await handleModuleServer(
          new Request(`https://${projectSlug}.example/_vf_modules/_snippets/${hash}.js`),
          {
            projectId,
            projectSlug,
            projectDir,
            adapter,
            isLocalProject: false,
            securityConfig: null,
            enriched: buildEnrichedContext({
              projectId: projectId ?? projectSlug,
              projectSlug,
              projectDir,
              adapter,
              config,
              isLocalProject: false,
              environment: releaseId ? "production" : "preview",
              branch,
              releaseId,
              contentSourceId: "branch:main",
              parsedDomain: parseProjectDomain(`${projectSlug}.example`),
              token: "",
            }),
          },
          () => new ResponseBuilder(),
          (response) => ({ response, continue: false }),
          () => {},
          String,
        );
        return result.response!;
      };
      assertEquals((await request(undefined, ownerId)).status, 404);
      const other = await request("another-project", "fixture-b");
      assertEquals(other.status, 404);
      assertEquals(getCompiledSnippet(hash, "another-project", scope), undefined);
      assertEquals((await request("fresh-project", ownerSlug)).status, 404);
      assertEquals((await request(ownerId, ownerSlug, "release-a")).status, 404);
      assertEquals((await request(ownerId, ownerSlug, undefined, "feature")).status, 404);
      const release = await request(ownerId, ownerSlug, "release-b");
      assertEquals(release.status, 200);
      assertStringIncludes(await release.text(), "components/label.ts.js");
      const localScope = snippetScope({ isLocalProject: true });
      await cache.set(
        key(ownerId, localScope),
        JSON.stringify({
          ...JSON.parse(entry),
          scope: localScope,
        }),
        600,
      );
      const { serveModule } = await import("#veryfront/modules/server/module-server.ts");
      const localSSR = await serveModule(
        new Request(`http://localhost:3000/_vf_modules/_snippets/${hash}.js?ssr=true`),
        {
          projectId: ownerId,
          projectUUID: ownerId,
          projectDir,
          adapter,
          isLocalProject: true,
          allowSSRModuleMode: true,
          dev: true,
        },
      );
      assertEquals(localSSR.status, 200);
      assertStringIncludes(await localSSR.text(), "label.ts.js?ssr=true&v=");
      const owner = await request(ownerId, ownerSlug);
      assertEquals(owner.status, 200);
      const transformed = await owner.text();
      assertStringIncludes(transformed, "Snippet");
      assertStringIncludes(transformed, "components/label.ts.js");
      assertEquals(getCompiledSnippet(hash, ownerId, scope), code);
      assertEquals((await request(ownerId, ownerSlug, "release-a")).status, 404);
      assertEquals((await request(ownerId, ownerSlug, undefined, "feature")).status, 404);
    } finally {
      clearSnippetCacheForProject("fixture-a");
      if (oldBackend === undefined) deleteEnv("VF_CACHE_BACKEND");
      else setEnv("VF_CACHE_BACKEND", oldBackend);
      if (oldDir === undefined) deleteEnv("VF_DISK_CACHE_DIR");
      else setEnv("VF_DISK_CACHE_DIR", oldDir);
      await remove(cacheDir, { recursive: true });
    }
  });
});
