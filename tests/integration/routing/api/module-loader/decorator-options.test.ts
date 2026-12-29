import { loadModule } from "#veryfront/rendering/orchestrator/module-loader/index.ts";
import "#veryfront/schemas/_test-setup.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CIRCUIT_BREAKER_THRESHOLD } from "#veryfront/modules/react-loader/ssr-module-loader/index.ts";
import { loadComponentFromSource } from "#veryfront/modules/react-loader/component-loader.ts";
import { transformToESM } from "#veryfront/transforms/esm/index.ts";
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

  const decoratedPage = `
    let index = -1;
    function parameter(_target: unknown, _key: unknown, n: number) { index = n; }
    class Subject { constructor(@parameter public value: string) {} }
    export function getServerData() {
      return { props: { message: new Subject("decorated").value + "-" + index } };
    }
    export default function Page({ message }: { message: string }) {
      return <main>{message + "-render-" + index}</main>;
    }
  `;

  it("renders decorated page data on cold and cached SSR loads and observes config changes", async () => {
    await withPage(decoratedPage, '{"extends":"./base"}', async (options, files) => {
      const { projectDir, modulePath, adapter } = options;
      const base = join(projectDir, "base.json");
      files.set(base, '{"compilerOptions":{"experimentalDecorators":true}}');
      const prepared = await prepareDataModule(options);
      const data = await import(`data:text/javascript,${encodeURIComponent(prepared.source)}`);
      const { props } = data.getServerData();
      assertEquals(props.message, "decorated-0");
      const load = () =>
        loadComponentFromSource(decoratedPage, modulePath, projectDir, adapter, {
          dev: false,
          mode: "preview",
          contentSourceId: "preview",
          dependencyPinningCacheKey: "off",
        });
      for (let attempt = 0; attempt < 2; attempt++) {
        const Page = await load();
        assertStringIncludes(
          renderToStaticMarkup(createElement(Page, props)),
          "decorated-0-render-0",
        );
      }
      files.set(base, '{"compilerOptions":{"experimentalDecorators":false}}');
      for (let failure = 0; failure < CIRCUIT_BREAKER_THRESHOLD; failure++) {
        await assertRejects(load, Error, "experimental decorators");
      }
      await assertRejects(load, Error, "temporarily blocked");
      // The corrected configuration must not inherit the previous failures.
      files.set(base, '{"compilerOptions":{"experimentalDecorators":true}}');
      assertStringIncludes(
        renderToStaticMarkup(createElement(await load(), props)),
        "decorated-0-render-0",
      );
    });
  });

  for (const parameter of [false, true]) {
    it(`refreshes undecorated importers after config changes (parameter=${parameter})`, async () => {
      const source = `import { value } from "./subject.ts";
        export default function Page() { return <main>{value}</main>; }`;
      await withPage(source, "{}", async ({ projectDir, modulePath, adapter }, files) => {
        files.set(
          join(projectDir, "app/decor/subject.ts"),
          parameter
            ? `
          let index = -1;
          function parameter(_target: unknown, _key: unknown, n: number) { index = n; }
          class Subject { constructor(@parameter public value: string) {} }
          export const value = new Subject("dependency").value + index;
        `
            : `
          export let value = "";
          function decorator(...args: unknown[]) { value = args.length === 1 ? "legacy" : "standard"; }
          @decorator class Subject {}
          export { Subject };
        `,
        );
        await Deno.mkdir(join(projectDir, "app/decor"), { recursive: true });
        await Deno.writeTextFile(
          join(projectDir, "app/decor/subject.ts"),
          files.get(join(projectDir, "app/decor/subject.ts"))!,
        );
        const load = () =>
          loadComponentFromSource(source, modulePath, projectDir, adapter, {
            dev: false,
            mode: "preview",
            contentSourceId: "preview",
            dependencyPinningCacheKey: "off",
          });
        if (parameter) {
          for (let failure = 0; failure < CIRCUIT_BREAKER_THRESHOLD; failure++) {
            await assertRejects(load, Error, "experimental decorators");
          }
          await assertRejects(load, Error, "temporarily blocked");
        } else {
          assertStringIncludes(renderToStaticMarkup(createElement(await load())), "standard");
        }
        files.set(
          join(projectDir, "tsconfig.json"),
          '{"compilerOptions":{"experimentalDecorators":true}}',
        );
        assertStringIncludes(
          renderToStaticMarkup(createElement(await load())),
          parameter ? "dependency0" : "legacy",
        );
      });
    });
  }

  it("refreshes the orchestrator loaded-module cache after decorator configuration changes", async () => {
    const source = `export { value } from "./subject.ts";`;
    await withPage(source, "{}", async ({ projectDir, modulePath, adapter }, files) => {
      const subject = `export let value = "";
        function decorator(...args: unknown[]) { value = args.length === 1 ? "legacy" : "standard"; }
        @decorator class Subject {}
        export { Subject };`;
      files.set(join(projectDir, "app/decor/subject.ts"), subject);
      await Deno.mkdir(join(projectDir, "app/decor"), { recursive: true });
      await Deno.writeTextFile(modulePath, source);
      await Deno.writeTextFile(join(projectDir, "app/decor/subject.ts"), subject);
      const config = {
        projectDir,
        adapter,
        mode: "development" as const,
        moduleCache: new Map<string, string>(),
        esmCache: new Map<string, string>(),
      };
      assertEquals((await loadModule(modulePath, config)).value, "standard");
      files.set(
        join(projectDir, "tsconfig.json"),
        '{"compilerOptions":{"experimentalDecorators":true}}',
      );
      assertEquals((await loadModule(modulePath, config)).value, "legacy");
      files.set(join(projectDir, "tsconfig.json"), "{}");
      assertEquals((await loadModule(modulePath, config)).value, "standard");
    });
  });

  it("keys browser compilation by the project decorator setting", async () => {
    const source = `
      function parameter() {}
      class Subject { constructor(@parameter public value: string) {} }
      export default function Page() { return <main>{new Subject("browser").value}</main>; }
    `;
    await withPage(
      source,
      '{"compilerOptions":{"experimentalDecorators":true}}',
      async (options, files) => {
        const { projectDir, modulePath, adapter } = options;
        const compile = () =>
          transformToESM(source, modulePath, projectDir, adapter, {
            projectId: projectDir,
            dev: false,
            ssr: false,
            dependencyPinningCacheKey: "off",
          });
        assertStringIncludes(await compile(), "browser");
        files.set(join(projectDir, "tsconfig.json"), "{}");
        await assertRejects(compile, Error, "experimental decorators");
      },
    );
  });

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
