import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { loadTemplateFromDirectory } from "#veryfront/templates/loader.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { transformToESM } from "#veryfront/transforms/pipeline/index.ts";
import { frameworkFileCache } from "#veryfront/transforms/pipeline/stages/ssr-vf-modules/constants.ts";
import { runWithCacheDir } from "#veryfront/utils/cache-dir.ts";
import {
  prepareStarterModules,
  STARTER_FRAMEWORK_IMPORTS,
  STARTER_PACKAGES,
} from "#veryfront/server/starter-module-preparation.ts";

const config = {} as VeryfrontConfig;

/** Empty, so a package another test downloaded cannot answer instead. */
const withStarterCacheDir = (fn: (cacheDir: string) => Promise<void>) =>
  withTempDir(fn, { prefix: "veryfront-starter-modules-" });

describe("server/starter-module-preparation", () => {
  it("covers every page import of the ai-agent starter", async () => {
    const files = (await loadTemplateFromDirectory("ai-agent"))
      .filter(({ path }) => path.startsWith("app/") && path.endsWith(".tsx"));
    assert(files.length > 0);

    const prepared = new Set<string>([
      ...STARTER_FRAMEWORK_IMPORTS,
      ...STARTER_PACKAGES.map(({ name, version }) => `${name}@${version}`),
    ]);
    const missing = files.flatMap(({ content }) =>
      [...content.matchAll(/^import\s+(?!type\b)(?:[^"']*?from\s+)?["']([^"'.][^"']*)["']/gm)]
        .map((match) => match[1]!)
    ).filter((specifier) => specifier !== "react" && !prepared.has(specifier));

    assertEquals(missing, []);
  });

  it("leaves no framework module for a new project's page to compile", async () => {
    const projectDir = "/srv/app";
    const adapter = {
      fs: { readFile: () => Promise.reject(new Error("No such file")) },
    } as unknown as RuntimeAdapter;
    const page = (await loadTemplateFromDirectory("ai-agent"))
      .find(({ path }) => path === "app/page.tsx")!;
    // Framework modules import React, so every package download gets an answer.
    const emptyPackage = () =>
      Promise.resolve(
        new Response("export default {};", {
          headers: { "content-type": "application/javascript" },
        }),
      );

    await withStarterCacheDir((cacheDir) =>
      withMockFetch(emptyPackage, () =>
        runWithCacheDir(cacheDir, async () => {
          assertEquals(await prepareStarterModules({ projectDir, config }), true);
          const compiled = frameworkFileCache.size;
          assert(compiled > 0);

          await transformToESM(page.content, `${projectDir}/app/page.tsx`, projectDir, adapter, {
            projectId: "new-project",
            ssr: true,
            dev: false,
            moduleServerOrigin: "https://new-project.example.com",
            dependencyPinningCacheKey: "off",
          });
          assertEquals(frameworkFileCache.size, compiled);
        }))
    );
  });

  it("gives up at the time limit when package downloads never answer", async () => {
    let requests = 0;
    // Ignores its abort signal too, so only the time limit can end the wait.
    const hang = () => {
      requests++;
      return new Promise<Response>(() => {});
    };
    await withStarterCacheDir((cacheDir) =>
      withMockFetch(hang, async () => {
        const startedAt = performance.now();
        assertEquals(
          await runWithCacheDir(
            cacheDir,
            () => prepareStarterModules({ projectDir: "/srv/app", config, timeoutMs: 3_000 }),
          ),
          false,
        );
        assert(requests > 0, "preparation must have reached the downloads");
        assert(performance.now() - startedAt < 5_000);
      })
    );
  });
});
