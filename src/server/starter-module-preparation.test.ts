import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { loadTemplateFromDirectory } from "#veryfront/templates/loader.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { transformToESM } from "#veryfront/transforms/pipeline/index.ts";
import { frameworkFileCache } from "#veryfront/transforms/pipeline/stages/ssr-vf-modules/constants.ts";
import { runWithCacheDir } from "#veryfront/utils/cache-dir.ts";
import {
  getStarterPreparations,
  prepareStarterModules,
  STARTER_FRAMEWORK_IMPORTS,
  STARTER_PACKAGES,
} from "./starter-module-preparation.ts";

const config = {} as VeryfrontConfig;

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

  it("prepares each package with dependency pinning on and off", () => {
    for (const { name, version } of STARTER_PACKAGES) {
      const modes = getStarterPreparations()
        .filter(({ source }) => source.includes(`from "${name}@${version}"`))
        .map(({ pinning }) => pinning.dependencyPinningCacheKey.split(":")[0]);
      assertEquals(modes.toSorted(), ["off", "on"]);
    }
  });

  it("leaves no framework module for a new project's page to compile", async () => {
    const projectDir = "/srv/app";
    const adapter = {
      fs: { readFile: () => Promise.reject(new Deno.errors.NotFound()) },
    } as unknown as RuntimeAdapter;
    // The unit suite has no network, so the packages after the framework step
    // cannot download. The framework modules are compiled by then.
    await prepareStarterModules({ projectDir, config });
    const compiled = frameworkFileCache.size;
    assert(compiled > 0);

    const page = (await loadTemplateFromDirectory("ai-agent"))
      .find(({ path }) => path === "app/page.tsx")!;
    await transformToESM(page.content, `${projectDir}/app/page.tsx`, projectDir, adapter, {
      projectId: "new-project",
      ssr: true,
      dev: false,
      moduleServerOrigin: "https://new-project.example.com",
      dependencyPinningCacheKey: "off",
    });
    assertEquals(frameworkFileCache.size, compiled);
  });

  it("gives up at the time limit when package downloads never answer", async () => {
    let requests = 0;
    // Ignores its abort signal too, so only the time limit can end the wait.
    const hang = () => {
      requests++;
      return new Promise<Response>(() => {});
    };
    // Empty, so a package another test downloaded cannot answer instead.
    const cacheDir = await Deno.makeTempDir({ prefix: "veryfront-starter-modules-" });
    await __runWithOutboundFetchTransportForTests(
      { fetch: hang, pinnedFetch: hang },
      async () => {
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
      },
    ).finally(() => Deno.remove(cacheDir, { recursive: true }));
  });

  it("stops when the server shuts down", async () => {
    const controller = new AbortController();
    const prepared = prepareStarterModules({
      projectDir: "/srv/app",
      config,
      signal: controller.signal,
    });
    controller.abort();
    assertEquals(await prepared, false);
  });
});
