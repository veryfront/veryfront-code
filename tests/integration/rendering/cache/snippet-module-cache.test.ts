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
      const code = "export default function Snippet() { return null; }";
      const entry = JSON.stringify({
        code,
        frontmatter: {},
        projectSlug: ownerSlug,
        projectId: ownerId,
      });
      await cache.set(`${ownerId}:${hash}`, entry, 600);
      await cache.set(`another-project:${hash}`, entry, 600);
      await cache.set(hash, JSON.stringify({ code, frontmatter: {}, projectSlug: ownerSlug }), 600);
      assertEquals(getCompiledSnippet(hash, ownerId), undefined);
      const adapter = createMockAdapter();
      const config = validateVeryfrontConfig({});
      const projectDir = "/snippet-cache-project";
      const request = async (projectId: string | undefined, projectSlug: string) => {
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
              environment: "preview",
              branch: null,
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
      assertEquals(getCompiledSnippet(hash, "another-project"), undefined);
      assertEquals((await request("fresh-project", ownerSlug)).status, 404);
      const owner = await request(ownerId, ownerSlug);
      assertEquals(owner.status, 200);
      assertStringIncludes(await owner.text(), "Snippet");
      assertEquals(getCompiledSnippet(hash, ownerId), code);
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
