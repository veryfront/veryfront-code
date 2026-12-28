import "#veryfront/schemas/_test-setup.ts";
import "../../transforms/plugins/__tests__/code-parser-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { type BrowserModules, collectBrowserModules } from "./browser-modules.ts";
import { getBrowserModules } from "./project-browser-modules.ts";

function collect(
  files: Record<string, string>,
  config: VeryfrontConfig = {} as VeryfrontConfig,
  rscEnabled = false,
): Promise<BrowserModules> {
  return collectBrowserModules({
    sources: {
      paths: new Set(Object.keys(files)),
      read: (path) =>
        files[path] === undefined
          ? Promise.reject(new Error("missing"))
          : Promise.resolve(files[path]),
    },
    config,
    rscEnabled,
  });
}

async function collectPaths(...args: Parameters<typeof collect>): Promise<string[]> {
  return [...(await collect(...args)).paths].sort();
}

describe("browser modules", () => {
  afterAll(() => stopEsbuild());

  it("follows computed imports of files that the same code names", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx": [
          `const tabs = { a: "../tabs/A.js", b: "@/tabs/B" };`,
          `export default ({ tab }) => <i onClick={() => import(tabs[tab])} />;`,
        ].join("\n"),
        "pages/plain.tsx": `export default () => <a title="../lib/db">MARK</a>;`,
        "pages/worker.tsx":
          `export default () => new Worker(new URL("../lib/worker.ts", import.meta.url));`,
        "tabs/A.tsx": `export default () => null;`,
        "tabs/B.tsx": `export default () => null;`,
        "tabs/C.tsx": `export default () => null;`,
        "lib/db.ts": `export const db = 1;`,
        "lib/worker.ts": `self.onmessage = () => {};`,
      }),
      [
        "lib/worker.ts",
        "pages/index.tsx",
        "pages/plain.tsx",
        "pages/worker.tsx",
        "tabs/A.tsx",
        "tabs/B.tsx",
      ],
    );
  });

  it("follows import aliases", async () => {
    assertEquals(
      await collectPaths({
        "deno.json": `{"imports":{"#ui/":"@/ui/"}}`,
        "pages/index.tsx":
          `import A from "#ui/A"; import b from "$b"; export default () => <A b={b} />;`,
        "ui/A.tsx": `export default () => null;`,
        "ui/B.ts": `export default 1;`,
        "ui/C.ts": `export default 1;`,
      }, { resolve: { importMap: { imports: { "$b": "@/ui/B.ts" } } } } as VeryfrontConfig),
      ["pages/index.tsx", "ui/A.tsx", "ui/B.ts"],
    );
  });

  it("follows computed imports from an aliased folder", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx":
          "export default ({ n }) => <i onClick={() => import(`#widgets/${n}.js`)} />;",
        "ui/widgets/A.tsx": `export default () => null;`,
        "ui/B.tsx": `export default () => null;`,
      }, {
        resolve: { importMap: { imports: { "#widgets/": "/_vf_modules/ui/widgets/" } } },
      } as VeryfrontConfig),
      ["pages/index.tsx", "ui/widgets/A.tsx"],
    );
  });

  it("includes layouts that pages name", async () => {
    const layout = `export default ({ children }) => children;`;
    assertEquals(
      await collectPaths({
        "pages/a.mdx": `---\nlayout: Docs\n---\n# A`,
        "pages/b.tsx": `export const layout = "Wide"; export default () => null;`,
        "pages/blog/layout.tsx": layout,
        "layouts/Docs.tsx": layout,
        "layouts/Other.tsx": layout,
        "components/WideLayout.tsx": layout,
      }),
      [
        "components/WideLayout.tsx",
        "layouts/Docs.tsx",
        "pages/a.mdx",
        "pages/b.tsx",
        "pages/blog/layout.tsx",
      ],
    );
  });

  it("ignores imports that a page with a data function only uses as types", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx": [
          `import { Row } from "../lib/db";`,
          `import { load } from "../lib/load";`,
          `export async function getServerData() { return { props: { rows: load() } }; }`,
          `export default function Page({ rows }: { rows: Row[] }) { return <i>{rows.length}</i>; }`,
        ].join("\n"),
        "lib/db.ts": `export interface Row { id: string }`,
        "lib/load.ts": `export const load = () => [];`,
      }),
      ["pages/index.tsx"],
    );
  });

  it("reports files that could not be read", async () => {
    const files = { "pages/index.tsx": `import "../lib/a"; export default () => null;` };
    const result = await collectBrowserModules({
      sources: {
        paths: new Set(["pages/index.tsx", "lib/a.ts"]),
        read: (path) =>
          path === "pages/index.tsx"
            ? Promise.resolve(files[path])
            : Promise.reject(new Error("unavailable")),
      },
      rscEnabled: false,
    });
    assertEquals(result.complete, false);
  });

  it("returns no list when the project files can't be listed", async () => {
    const adapter = {
      ...denoAdapter,
      fs: { getUnderlyingAdapter: () => ({ getAllSourceFiles: () => Promise.resolve([]) }) },
    } as unknown as typeof denoAdapter;
    assertEquals(
      await getBrowserModules({ adapter, projectDir: "/project", projectId: "unlisted" }),
      null,
    );
  });

  it("lists the files again when the request that started the list fails", async () => {
    let lists = 0;
    const adapter = {
      ...denoAdapter,
      fs: {
        readFile: () => Promise.resolve(`export default () => null;`),
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () =>
            lists++ === 0
              ? Promise.reject(new Error("cancelled"))
              : Promise.resolve([{ path: "pages/index.tsx" }]),
        }),
      },
    } as unknown as typeof denoAdapter;
    const scope = { adapter, projectDir: "/project", projectId: "cancelled" };
    const [first, second] = await Promise.all([getBrowserModules(scope), getBrowserModules(scope)]);
    assertEquals([first, [...second!.paths]], [null, ["pages/index.tsx"]]);
  });

  it("follows an edit in a preview", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `export default () => null;`,
      "lib/a.ts": `export const a = 1;`,
    };
    let version = 1;
    let lists = 0;
    const adapter = {
      ...denoAdapter,
      fs: {
        getSourceSnapshotVersion: () => version,
        readFile: (path: string) => Promise.resolve(files[path.replace("/project/", "")]),
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () => {
            lists++;
            return Promise.resolve(Object.keys(files).map((path) => ({ path })));
          },
        }),
      },
    } as unknown as typeof denoAdapter;
    const scope = { adapter, projectDir: "/project", projectId: "edited" };
    const has = async () => (await getBrowserModules(scope, "lib/a.ts"))!.paths.has("lib/a.ts");

    assertEquals([await has(), await has(), lists], [false, false, 1]);
    files["pages/index.tsx"] = `import { a } from "../lib/a"; export default () => a;`;
    version++;
    assertEquals([await has(), lists], [true, 2]);
  });

  it("follows an edit on a file system that does not report edits", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import { a } from "../lib/a"; export default () => a;`,
      "lib/a.ts": `export const a = 1;`,
    };
    const adapter = {
      ...denoAdapter,
      fs: {
        readFile: (path: string) => Promise.resolve(files[path.replace("/project/", "")]),
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () => Promise.resolve(Object.keys(files).map((path) => ({ path }))),
        }),
      },
    } as unknown as typeof denoAdapter;
    const scope = { adapter, projectDir: "/project", projectId: "unversioned" };
    const has = async () => (await getBrowserModules(scope, "lib/a.ts"))!.paths.has("lib/a.ts");
    using time = new FakeTime();

    assertEquals(await has(), true);
    files["pages/index.tsx"] = `export default () => null;`;
    time.now += 31_000;
    assertEquals(await has(), false);
  });
});
