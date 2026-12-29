import "#veryfront/schemas/_test-setup.ts";
import { EsbuildBundler } from "@veryfront/ext-bundler-esbuild";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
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
function withPage(
  source: string,
  config: string,
  run: (
    options: Parameters<typeof prepareDataModule>[0],
    files: Map<string, string>,
  ) => Promise<void>,
) {
  return withTempDir(async (dir) => {
    const projectDir = await Deno.realPath(dir);
    const modulePath = join(projectDir, "app/decor/page.tsx");
    const files = new Map([
      [modulePath, source],
      [join(projectDir, "tsconfig.json"), config],
      [
        join(projectDir, "base.json"),
        JSON.stringify({ compilerOptions: { useDefineForClassFields: false } }),
      ],
    ]);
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

    const previous = tryResolve<Bundler>("Bundler");
    const bundler = new EsbuildBundler();
    try {
      register("Bundler", bundler);
      await run({ projectDir, modulePath, adapter }, files);
    } finally {
      unregister("Bundler");
      if (previous) register("Bundler", previous);
      await bundler.stop();
    }
  });
}

describe("isolated page data decorator options", () => {
  afterAll(() => __setProjectBuildLimiterForTests(undefined)?.close());
  for (const enabled of [true, false]) {
    it(`uses the project snapshot with experimentalDecorators=${enabled}`, async () => {
      const source = `
        function parameter(_target: unknown, _key: unknown, _index: number) {}
        class Subject { field = 1; constructor(@parameter public value: string) {} }
        export function getServerData() { return new Subject("decorated").value; }
        export default function Page() { return null; }
      `;

      const config = JSON.stringify({
        extends: "./base.json",
        compilerOptions: { experimentalDecorators: enabled },
      });
      await withPage(source, config, async (options, files) => {
        const { projectDir } = options;
        if (enabled) {
          const prepared = await prepareDataModule(options);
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
            await prepareSibling(options);
          }
        } else {
          const error = await assertRejects(
            () => prepareDataModule(options),
            Error,
            "experimental decorators",
          );
          assertInstanceOf(error, Error);
          assertStringIncludes(error.message, "app/decor/page.tsx");
          assertEquals(isApiImportRejection(error), true);
        }
      });
    });
  }

  const page = `
    export function getServerData() { return "ordinary"; }
    export default function Page() { return <div>ordinary</div>; }
  `;
  for (
    const config of [
      '{"extends":"@tsconfig/node20/tsconfig.json"}',
      '{"extends":"../../tsconfig.base.json"}',
      "{invalid",
    ]
  ) {
    it(`builds ordinary data and render modules despite unreadable config ${config}`, async () => {
      await withPage(page, config, async (options) => {
        assertStringIncludes((await prepareDataModule(options)).source, "ordinary");
        assertStringIncludes((await prepareRenderModule(options)).module.source, "ordinary");
      });
    });
  }

  it("keeps automatic JSX when a decorator project requests classic JSX", async () => {
    const config = JSON.stringify({
      compilerOptions: { experimentalDecorators: true, jsx: "react" },
    });
    await withPage(page, config, async (options) => {
      const { module } = await prepareRenderModule(options);
      assertStringIncludes(module.source, "vf-worker-render-react:jsx-runtime");
      assertEquals(module.source.includes('React.createElement("div"'), false);
    });
  });

  it("links the server JSX runtime for client boundaries despite project JSX settings", async () => {
    const config = JSON.stringify({
      compilerOptions: { experimentalDecorators: true, jsx: "react-jsx", jsxImportSource: "react" },
    });
    await withPage(page, config, async (options) => {
      const { module } = await prepareRenderModule({
        ...options,
        config: { experimental: { rsc: true } },
        clientBoundaries: true,
      });
      assertStringIncludes(module.source, "veryfront.server-boundary.authored-type");
    });
  });
});
