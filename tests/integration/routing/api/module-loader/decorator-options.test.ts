import "#veryfront/schemas/_test-setup.ts";
import { EsbuildBundler } from "@veryfront/ext-bundler-esbuild";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import type { Bundler } from "#veryfront/extensions/bundler/index.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import {
  prepareDataModule,
  prepareHandlerModule,
  prepareRenderModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { isApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";

// Adapter-backed sources have no host tsconfig for esbuild to discover.
describe("isolated page data decorator options", () => {
  afterAll(() => __setProjectBuildLimiterForTests(undefined)?.close());
  for (const enabled of [true, false]) {
    it(`uses the project snapshot with experimentalDecorators=${enabled}`, async () => {
      const projectDir = await Deno.realPath(await Deno.makeTempDir());
      const previous = tryResolve<Bundler>("Bundler");
      const bundler = new EsbuildBundler();
      const source = `
        function parameter(_target: unknown, _key: unknown, _index: number) {}
        class Subject { field = 1; constructor(@parameter public value: string) {} }
        export function getServerData() { return new Subject("decorated").value; }
        export default function Page() { return null; }
      `;
      const files = new Map([
        [join(projectDir, "app/decor/page.tsx"), source],
        [
          join(projectDir, "tsconfig.json"),
          JSON.stringify({
            extends: "./base.json",
            compilerOptions: { experimentalDecorators: enabled },
          }),
        ],
      ]);
      files.set(
        join(projectDir, "base.json"),
        JSON.stringify({ compilerOptions: { useDefineForClassFields: false } }),
      );
      const adapter = {
        ...denoAdapter,
        fs: Object.assign(Object.create(denoAdapter.fs), {
          async stat(path: string) {
            if (!files.has(path)) {
              throw new Deno.errors.NotFound("Fixture file not found");
            }
            return Promise.resolve({
              isFile: true,
              isDirectory: false,
              size: files.get(path)!.length,
            });
          },
          async readFileBytesWithinLimit(path: string, maximumBytes: number) {
            const bytes = new TextEncoder().encode(await this.readFile(path));
            if (bytes.byteLength > maximumBytes) throw new RangeError("Fixture exceeds limit");
            return bytes;
          },
          async readFile(path: string) {
            const content = files.get(path);
            if (content === undefined) throw new Deno.errors.NotFound("Fixture file not found");
            return content;
          },
        }),
      };
      try {
        register("Bundler", bundler);
        const prepare = () =>
          prepareDataModule({
            projectDir,
            modulePath: join(projectDir, "app/decor/page.tsx"),
            adapter,
          });
        if (enabled) {
          const prepared = await prepare();
          const module = await import(
            `data:text/javascript,${encodeURIComponent(prepared.source)}`
          );
          assertEquals(module.getServerData(), "decorated");
          assertStringIncludes(prepared.source, "this.field = 1");
          // Local projects retain the same inherited class-field semantics.
          await Deno.mkdir(join(projectDir, "app/decor"), { recursive: true });
          for (const [path, content] of files) await Deno.writeTextFile(path, content);
          const local = await prepareDataModule({
            projectDir,
            modulePath: join(projectDir, "app/decor/page.tsx"),
            adapter: denoAdapter,
          });
          assertStringIncludes(local.source, "this.field = 1");
          for (const prepareSibling of [prepareHandlerModule, prepareRenderModule]) {
            await prepareSibling({
              projectDir,
              modulePath: join(projectDir, "app/decor/page.tsx"),
              adapter,
            });
          }
        } else {
          const error = await assertRejects(prepare, Error, "experimental decorators");
          assertStringIncludes(error.message, "app/decor/page.tsx");
          assertEquals(isApiImportRejection(error), true);
        }
      } finally {
        unregister("Bundler");
        if (previous) register("Bundler", previous);
        await bundler.stop();
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  }
});
