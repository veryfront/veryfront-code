import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { computeHash } from "#veryfront/utils";
import {
  loadHandlerModule,
  prepareDataModule,
  prepareHandlerModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import { getConfig } from "#veryfront/config/loader.ts";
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

function expectedReactVersion(version: string): string {
  if (version === "latest") return "19.1.1";
  if (version === "^18.0.0") return "18.3.1";
  if (version.startsWith("^")) return REACT_DEFAULT_VERSION;
  return version;
}

describe("hosted React API imports", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (const mode of ["published", "preview", "worker"]) {
    for (const direct of [false, true]) {
      for (const version of ["19.1.1", "^19.0.0", "^18.0.0", "latest"]) {
        for (const renderer of [false, true]) {
          it(`links the project's React version for ${mode} API routes (direct=${direct}, ${version}, renderer=${renderer})`, async () => {
            const expectedVersion = expectedReactVersion(version);
            const projectDir = await makeTempDir();
            const adapter = createMockAdapter();
            adapter.fs.files.set(
              join(projectDir, "package.json"),
              JSON.stringify({ dependencies: { react: version } }),
            );
            adapter.fs.files.set(
              join(projectDir, "lib/view.tsx"),
              `export function view() { return <span>hello</span>; }`,
            );
            adapter.fs.files.set(
              join(projectDir, direct ? "app/api/tsx/route.tsx" : "app/api/tsx/route.ts"),
              direct
                ? `export function GET() { return new Response((<span>hello</span>).props.children); }`
                : `import { view } from "@/lib/view.tsx";
export function GET() { return new Response(view().props.children); }`,
            );
            if (renderer) {
              const routePath = join(
                projectDir,
                direct ? "app/api/tsx/route.tsx" : "app/api/tsx/route.ts",
              );
              adapter.fs.files.set(
                routePath,
                `import { marker } from "react-dom/server";
` +
                  adapter.fs.files.get(routePath)!.replace(
                    "new Response(",
                    "new Response(marker + ",
                  ),
              );
            }
            const requests: DependencyRequest[] = [];
            const values = new Map<string, string>();
            __setDependencyStoreForTests(
              new DependencyStore({
                exactVersionsOnly: version !== "^18.0.0" && version !== "latest",
                local: {
                  get: (key) => Promise.resolve(values.get(key) ?? null),
                  putIfAbsent(key, value) {
                    if (!values.has(key)) values.set(key, value);
                    return Promise.resolve(values.get(key)!);
                  },
                },
                source: {
                  builderVersion: "test.1",
                  resolveVersion: () => Promise.resolve(expectedVersion),
                  build(request) {
                    requests.push(request);
                    return Promise.resolve(
                      request.name === "react-dom" ? `export const marker = "hello";` : REACT,
                    );
                  },
                },
                maxEntryBytes: 10000,
                hash: computeHash,
              }),
            );
            try {
              const options = {
                config: await getConfig(projectDir, adapter),
                projectDir,
                adapter,
                modulePath: join(
                  projectDir,
                  direct ? "app/api/tsx/route.tsx" : "app/api/tsx/route.ts",
                ),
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
                  renderer ? "hellohello" : "hello",
                );
              }
              assertEquals(
                requests.filter(({ name, subpath }) =>
                  name === "react" && subpath === "/jsx-runtime"
                ).map((
                  { name, version, subpath },
                ) => ({ name, version, subpath })),
                [{
                  name: "react",
                  version: expectedVersion,
                  subpath: "/jsx-runtime",
                }],
              );
              if (renderer) {
                assertEquals(
                  requests.find(({ name }) => name === "react-dom")?.version,
                  expectedVersion,
                );
              }
            } finally {
              __setDependencyStoreForTests();
            }
          });
        }
      }
    }
  }
  for (
    const { worker, legacy } of [
      { worker: false, legacy: false },
      { worker: true, legacy: false },
      { worker: false, legacy: true },
      { worker: true, legacy: true },
    ]
  ) {
    it(`preserves installed React for direct JSX (worker=${worker}, legacy=${legacy})`, async () => {
      const projectDir = await Deno.realPath(await makeTempDir());
      const files = {
        "package.json": JSON.stringify({
          dependencies: { react: "19.1.1", "react-dom": "19.1.1" },
        }),
        "node_modules/react/package.json": JSON.stringify({
          name: "react",
          version: "19.1.1",
          type: "module",
          main: "./index",
          exports: legacy ? undefined : { ".": "./index.js", "./jsx-runtime": "./jsx-runtime.js" },
        }),
        "node_modules/react/jsx-runtime.js":
          `export function jsx(type, props) { return { type, props }; }`,
        "node_modules/react/index.js": `export const marker = "project-react";`,
        "node_modules/react-dom/package.json": JSON.stringify({
          name: "react-dom",
          version: "19.1.1",
          type: "module",
          exports: legacy ? undefined : { "./server": "./server.js" },
        }),
        "node_modules/react-dom/server.js": `export const renderer = "project-dom";`,
        "app/api/tsx/route.tsx": `import { marker } from "react";
import { renderer } from "react-dom/server";
export function GET() { return new Response(marker + renderer + (<span>installed</span>).props.children); }`,
      };
      for (const [file, contents] of Object.entries(files)) {
        await Deno.mkdir(join(projectDir, file, ".."), { recursive: true });
        await Deno.writeTextFile(join(projectDir, file), contents);
      }
      __setDependencyStoreForTests(
        new DependencyStore({
          local: {
            get: () => Promise.resolve(null),
            putIfAbsent: (_key, value) => Promise.resolve(value),
          },
          source: {
            builderVersion: "test.1",
            resolveVersion: () => {
              throw new Error("must use installed React");
            },
            build: () => {
              throw new Error("must use installed React");
            },
          },
          maxEntryBytes: 10000,
          hash: computeHash,
        }),
      );
      try {
        const options = {
          projectDir,
          adapter: denoAdapter,
          modulePath: join(projectDir, "app/api/tsx/route.tsx"),
        };
        if (worker) {
          const prepared = await prepareHandlerModule(options);
          assertStringIncludes(prepared.source, "project-react");
          assertStringIncludes(prepared.source, "project-dom");
          assertEquals(
            /from ["']react(?:\/jsx-runtime|-dom\/server)?["']/.test(prepared.source),
            false,
          );
        } else {
          const route = await loadHandlerModule({
            ...options,
            allowHostProjectCodeExecution: true,
          });
          const handler = route?.GET as AppRouteHandler;
          assertEquals(
            await (await handler(new Request("https://example.test/api/tsx"), {
              params: {},
              identity: null,
              env: {},
            })).text(),
            "project-reactproject-dominstalled",
          );
        }
      } finally {
        __setDependencyStoreForTests();
        await Deno.remove(projectDir, { recursive: true });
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
