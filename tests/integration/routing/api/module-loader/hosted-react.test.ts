import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { computeHash } from "#veryfront/utils";
import {
  loadHandlerModule,
  prepareDataModule,
  prepareHandlerModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import type { AppRouteHandler } from "#veryfront/routing/api/module-loader/types.ts";
import { validateHTTPImports } from "#veryfront/routing/api/module-loader/http-validator.ts";
import {
  __setDependencyStoreForTests,
  type DependencyRequest,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";

// A registry fixture retains the unresolved read that React's CommonJS interop uses.
const REACT = `function read(r, s) { return r[s]; }
export function jsx(type, props) { return { type, props: read({ value: props }, "value") }; }
export const jsxs = jsx;
export const Fragment = "fragment";`;

describe("hosted React API imports", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (const mode of ["published", "preview", "worker"]) {
    it(`links the project's React version for ${mode} API routes`, async () => {
      const projectDir = await makeTempDir();
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        join(projectDir, "package.json"),
        JSON.stringify({ dependencies: { react: "19.1.1" } }),
      );
      adapter.fs.files.set(
        join(projectDir, "lib/view.tsx"),
        `export function view() { return <span>hello</span>; }`,
      );
      adapter.fs.files.set(
        join(projectDir, "app/api/tsx/route.ts"),
        `import { view } from "@/lib/view.tsx";
export function GET() { return new Response(view().props.children); }`,
      );
      const requests: DependencyRequest[] = [];
      const values = new Map<string, string>();
      __setDependencyStoreForTests(
        new DependencyStore({
          local: {
            get: (key) => Promise.resolve(values.get(key) ?? null),
            putIfAbsent(key, value) {
              if (!values.has(key)) values.set(key, value);
              return Promise.resolve(values.get(key)!);
            },
          },
          source: {
            builderVersion: "test.1",
            resolveVersion: () => Promise.resolve("19.1.1"),
            build(request) {
              requests.push(request);
              return Promise.resolve(REACT);
            },
          },
          maxEntryBytes: 10000,
          hash: computeHash,
        }),
      );
      try {
        const options = {
          projectDir,
          adapter,
          modulePath: join(projectDir, "app/api/tsx/route.ts"),
        };
        if (mode === "worker") {
          const prepared = await prepareHandlerModule(options);
          assertStringIncludes(prepared.source, "hello");
        } else {
          const route = await runWithRequestContext({
            projectSlug: "react-repro",
            projectId: "react-repro",
            token: "test-token",
            productionMode: mode === "published",
            branch: mode === "preview" ? "preview" : null,
          }, () => loadHandlerModule({ ...options, allowHostProjectCodeExecution: true }));
          const handler = route?.GET as AppRouteHandler | undefined;
          assertEquals(
            await (await handler?.(new Request("https://example.test/api/tsx"), {
              params: {},
              identity: null,
              env: {},
            }))?.text(),
            "hello",
          );
        }
        assertEquals(requests.map(({ name, version, subpath }) => ({ name, version, subpath })), [{
          name: "react",
          version: "19.1.1",
          subpath: "/jsx-runtime",
        }]);
      } finally {
        __setDependencyStoreForTests();
      }
    });
  }

  it("keeps unresolved reads in arbitrary remote source rejected", async () => {
    await assertRejects(
      () => validateHTTPImports(REACT, ["https://esm.sh"]),
      Error,
      "dynamic code generation",
    );
  });

  it("accepts a translation helper with its own plain table in a data worker", async () => {
    const projectDir = await makeTempDir();
    const adapter = createMockAdapter();
    adapter.fs.files.set(
      join(projectDir, "lib/texts.ts"),
      `const texts = { greeting: "hello" }; export function text(key: string) { return texts[key]; }`,
    );
    adapter.fs.files.set(
      join(projectDir, "app/page.tsx"),
      `import { text } from "@/lib/texts.ts"; export function getServerData() { return { props: { greeting: text("greeting") } }; }`,
    );
    const prepared = await prepareDataModule({
      projectDir,
      adapter,
      modulePath: join(projectDir, "app/page.tsx"),
    });
    assertStringIncludes(prepared.source, "hello");
  });
  it("rejects an unproven translation parameter in a data worker", async () => {
    const projectDir = await makeTempDir();
    const adapter = createMockAdapter();
    adapter.fs.files.set(
      join(projectDir, "lib/texts.ts"),
      `export function text(texts: Record<string, string>, key: string) { return texts[key]; }`,
    );
    adapter.fs.files.set(
      join(projectDir, "app/page.tsx"),
      `import { text } from "@/lib/texts.ts"; export function getServerData() { return { props: { greeting: text({ greeting: "hello" }, "greeting") } }; }`,
    );
    await assertRejects(
      () =>
        prepareDataModule({ projectDir, adapter, modulePath: join(projectDir, "app/page.tsx") }),
      Error,
      "dynamic code generation",
    );
  });
});
