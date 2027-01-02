// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  __clearTranspiledModuleSourceCacheForTests,
  prepareDataModule,
  prepareRenderModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import {
  __setProjectBuildLimiterForTests,
  ProjectBuildLimiter,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";

const projectDir = "/virtual/imports-read-together";
const imported = Array.from({ length: 64 }, (_, index) => `file${index}`);
const unusedImports = imported.map((name) => `if (false) void import("./${name}.ts");`).join("\n");
const COMPONENTS = Array.from({ length: 20 }, (_, index) => `C${index}`);
const REQUEST = {
  projectSlug: "one",
  projectId: "project-1",
  token: "invented",
  productionMode: true,
  releaseId: "release-1",
};
const PAGE = `import * as all from "../components/all.ts";
export const getServerData = () => ({ props: { count: Object.keys(all).length } });
export default function Page() {
  if (false) void import("../components/unused.ts");
  return <p>{Object.keys(all).join()}</p>;
}`;

/** The module's imports, written in each of the ways that name a project file. */
const SPELLINGS = {
  "with their endings": (name: string) => `./${name}.tsx`,
  "without endings": (name: string) => `./${name}`,
  "from the project's folder": (name: string) => `@/components/${name}.tsx`,
};

describe("integration/routing/api imports read together", () => {
  beforeEach(__clearTranspiledModuleSourceCacheForTests);
  afterEach(__clearTranspiledModuleSourceCacheForTests);

  const KINDS = {
    "page data": async (options: Parameters<typeof prepareDataModule>[0]) =>
      (await prepareDataModule(options)).source,
    "a page": async (options: Parameters<typeof prepareDataModule>[0]) =>
      (await prepareRenderModule(options)).module.source,
  };

  for (const [kind, prepare] of Object.entries(KINDS)) {
    for (const [spelling, specifier] of Object.entries(SPELLINGS)) {
      it(`reads the imports of ${kind} at the same time when named ${spelling}`, async () => {
        const build = async (isHosted: boolean) => {
          __clearTranspiledModuleSourceCacheForTests();
          const adapter = createMockAdapter();
          const files: Record<string, string> = {
            "package.json": "{}",
            "app/page.tsx": PAGE,
            "components/all.ts": COMPONENTS.map((name) =>
              `export { ${name} } from "${specifier(name)}";`
            ).join("\n"),
          };
          for (const name of COMPONENTS) {
            files[`components/${name}.tsx`] = `export const ${name} = () => <i>${name}</i>;`;
          }
          for (const [path, source] of Object.entries(files)) {
            adapter.fs.files.set(join(projectDir, path), source);
          }
          // The reads wait for each other. Read one by one, they give up waiting.
          const together = Promise.withResolvers<boolean>();
          const giveUp = setTimeout(() => together.resolve(false), isHosted ? 20_000 : 0);
          let waiting = 0;
          let isUnusedRead = false;
          const readFile = adapter.fs.readFile.bind(adapter.fs);
          Object.assign(adapter.fs, {
            isVeryfrontAdapter: () => isHosted,
            isMultiProjectMode: () => false,
            getUnderlyingAdapter: () => adapter.fs,
            getAdapterType: () => "test",
            readFile: async (path: string) => {
              // The build drops this import, so it doesn't wait for the file.
              if (path.endsWith("/unused.ts")) {
                isUnusedRead = true;
                return await new Promise<string>(() => {});
              }
              if (!/\/C\d+(?:\.tsx)?$/.test(path)) return await readFile(path);
              if (++waiting === 10) together.resolve(true);
              await together.promise;
              return await readFile(path);
            },
          });
          const source = await runWithRequestContext(
            REQUEST,
            () => prepare({ projectDir, modulePath: join(projectDir, "app/page.tsx"), adapter }),
          );
          const areReadTogether = await together.promise;
          clearTimeout(giveUp);
          return { source, areReadTogether, isUnusedRead };
        };
        const hosted = await build(true);
        assertEquals(hosted.areReadTogether, true);
        assertEquals(hosted.isUnusedRead, true);
        // Reading ahead changes when a file is read, not what the module holds.
        assertEquals(hosted.source, (await build(false)).source);
      });
    }
  }

  const LIMITED: Record<
    string,
    (options: Parameters<typeof prepareRenderModule>[0]) => Promise<unknown>
  > = {
    "page data": prepareDataModule,
    "a page": prepareRenderModule,
    "a page that gives way": (options) =>
      prepareRenderModule({ ...options, giveWay: () => Promise.resolve() }),
  };
  for (const [kind, prepare] of Object.entries(LIMITED)) {
    it(`starts no more reads ahead for ${kind} when the build runs out of time`, async () => {
      // On a busy computer the time can be up before the build reads the imports.
      let buildBudgetMs = 500;
      while (true) {
        assert(buildBudgetMs < 60_000, "the build never read its imports");
        __clearTranspiledModuleSourceCacheForTests();
        const adapter = createMockAdapter();
        adapter.fs.files.set(join(projectDir, "package.json"), "{}");
        adapter.fs.files.set(
          join(projectDir, "app/page.tsx"),
          `${unusedImports}
import { blocked } from "./blocked.ts";
export const getServerData = () => ({ props: { blocked } });
export default () => <p>{blocked}</p>;`,
        );
        const started: string[] = [];
        const answer = Promise.withResolvers<void>();
        const readFile = adapter.fs.readFile.bind(adapter.fs);
        Object.assign(adapter.fs, {
          isVeryfrontAdapter: () => true,
          isMultiProjectMode: () => false,
          getUnderlyingAdapter: () => adapter.fs,
          getAdapterType: () => "test",
          readFile: async (path: string) => {
            // The required import keeps the build waiting. The bundler drops the
            // unreachable imports, so reads of those files can only be read ahead.
            if (path.endsWith("/blocked.ts")) return await new Promise<string>(() => {});
            if (!/\/file\d+\.ts$/.test(path)) return await readFile(path);
            started.push(path);
            await answer.promise;
            return "export const " + path.slice(path.lastIndexOf("/") + 1, -3) + " = 1;";
          },
        });
        const limiter = new ProjectBuildLimiter({ buildBudgetMs }, null);
        const previous = __setProjectBuildLimiterForTests(limiter);
        try {
          await assertRejects(
            () =>
              runWithRequestContext(
                REQUEST,
                () =>
                  prepare({ projectDir, modulePath: join(projectDir, "app/page.tsx"), adapter }),
              ),
            ProjectBuildLimitError,
          );
        } finally {
          __setProjectBuildLimiterForTests(previous);
          limiter.close();
        }
        const atDeadline = started.length;
        answer.resolve();
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 1));
        assertEquals(started.length, atDeadline);
        assert(atDeadline <= 32, `${atDeadline} files were read ahead`);
        if (atDeadline === 32) break;
        buildBudgetMs *= 2;
      }
    });
  }
});
