import "#veryfront/schemas/_test-setup.ts";
import "../../transforms/plugins/__tests__/code-parser-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "./module-limits.ts";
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

const encode = (text: string) => new TextEncoder().encode(text);

describe("browser modules", () => {
  afterAll(() => stopEsbuild());

  it("follows workers and ignores paths in text", async () => {
    assertEquals(
      await collectPaths({
        "pages/plain.tsx": `export default () => <a title="../lib/db">MARK</a>;`,
        "pages/worker.tsx":
          `export default () => new Worker(new URL("../lib/worker.ts", import.meta.url));`,
        "lib/db.ts": `export const db = 1;`,
        "lib/worker.ts": `self.onmessage = () => {};`,
      }),
      ["lib/worker.ts", "pages/plain.tsx", "pages/worker.tsx"],
    );
  });

  it("follows module addresses in script elements", async () => {
    const files = {
      "pages/index.tsx":
        `export default () => <script type="module" src="/_vf_modules/lib/start.js?v=1" />;`,
      "app/page.tsx":
        `export default () => <script type="module" src="/_vf_modules/lib/island.js" />;`,
      "lib/start.ts": `import "./dep";`,
      "lib/dep.ts": `export {};`,
      "lib/island.ts": `export {};`,
      "lib/other.ts": `export {};`,
    };
    const listed = ["lib/dep.ts", "lib/island.ts", "lib/start.ts", "pages/index.tsx"];
    assertEquals(await collectPaths(files, {}, true), listed);
    assertEquals(await collectPaths(files), ["app/page.tsx", ...listed]);
  });

  it("reads the layout of a page as the renderer does", async () => {
    for (
      const [layout, isListed] of [
        ["layout: Main", true],
        [`"layout": "Main" # Default`, true],
        ["layout: >-\n  Main", true],
        [`layout: "M\\x61in"`, true],
        ["layout: false", false],
        ["layout: [Main", false],
      ] as const
    ) {
      const paths = await collectPaths({
        "pages/index.md": `---\n${layout}\n---\n# Title`,
        "layouts/Main.tsx": `export default () => null;`,
      });
      assertEquals([layout, paths.includes("layouts/Main.tsx")], [layout, isListed]);
    }
  });

  it("tells a folder from a file with the same name", async () => {
    const files = { "ui/b.tsx": `export {};`, "ui/b/index.ts": `export {};` };
    for (const [name, file] of [["ui/b/", "ui/b/index.ts"], ["ui/b", "ui/b.tsx"]] as const) {
      assertEquals(
        await collectPaths({ ...files, "pages/index.tsx": `import "../${name}";` }),
        ["pages/index.tsx", file],
      );
    }
  });

  it("ignores addresses that name no file", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx":
          "export default ({ n }) => <><script src={`/_vf_modules/lib/${n}.js`} /><script src={'/_vf_modules/lib/' + n} /><script src={`/_vf_modules/lib/a${n}`} /></>;",
        "lib/index.ts": `export {};`,
        "lib/a.ts": `export {};`,
      }),
      ["pages/index.tsx"],
    );
  });

  describe("computed imports", () => {
    const project = {
      "pages/index.tsx": [
        `import { load } from "../lib/load";`,
        `export async function getServerData() { return { props: { path: await load() } }; }`,
        `export default ({ path }) => <i onClick={() => import(path)} />;`,
      ].join("\n"),
      "pages/api/items.ts": `import { db } from "../../lib/db"; export const GET = () => db;`,
      "tools/find.ts": `import { find } from "../lib/find"; export default find;`,
      "middleware.ts": `import { check } from "./lib/check"; export default check;`,
      "lib/load.ts": `import { db } from "./db"; export const load = () => db;`,
      "lib/db.ts": `import data from "./data.json"; export const db = data;`,
      "lib/data.json": `{}`,
      "lib/find.ts": `export const find = 1;`,
      "lib/check.ts": `export const check = 1;`,
      "lib/save.ts": `"use server"; import { key } from "./key"; export const save = () => key;`,
      "lib/key.ts": `export const key = 1;`,
      "lib/stats.ts": `export const stats = 1;`,
      "widgets/Chart.tsx": [
        `import { stats } from "../lib/stats"; import labels from "./labels.json"; import "../lib/db";`,
        `import { size } from "./size";`,
        `export async function getServerData() { return stats; }`,
        `export default () => labels.a + size;`,
      ].join("\n"),
      "widgets/size.ts": `export const size = 1;`,
      "widgets/labels.json": `{"a":1}`,
      "widgets/other.json": `{}`,
      "widgets/Chart.test.tsx": `export {};`,
      "widgets/notes.md": `# Notes`,
      "vite.config.ts": `export default {};`,
      ".hidden/a.ts": `export {};`,
    };
    const listed = [
      "pages/index.tsx",
      "widgets/Chart.tsx",
      "widgets/labels.json",
      "widgets/size.ts",
    ];

    it("lists the scripts that no server code imports", async () => {
      const modules = await collect(project);
      assertEquals([...modules.paths].sort(), listed);
      assertEquals([...modules.loose].sort(), listed.slice(1));
    });

    for (
      const [name, expression] of [
        ["a variable folder", "import(`../${path}/Chart.js`)"],
        ["a variable worker", "new Worker(new URL(path, import.meta.url))"],
      ] as const
    ) {
      it(`covers ${name}`, async () => {
        const page = project["pages/index.tsx"].replace("import(path)", expression);
        assertEquals(await collectPaths({ ...project, "pages/index.tsx": page }), listed);
      });
    }

    it("lists only named files when every import names a folder or another site", async () => {
      for (
        const expression of ["import(`../widgets/s${path}.js`)", "import(`https://a.b/${path}`)"]
      ) {
        const page = project["pages/index.tsx"].replace("import(path)", expression);
        const { paths, loose } = await collect({ ...project, "pages/index.tsx": page });
        assertEquals([loose.size, paths.has("widgets/Chart.tsx")], [0, false]);
      }
    });

    it("loads files from a folder that a constant names", async () => {
      const files = {
        "pages/index.tsx": [
          `export default ({ n }) => {`,
          `  const base = "../components/w/";`,
          `  return <i onClick={() => import(base + n + ".js")} />;`,
          `};`,
        ].join("\n"),
        "components/w/x.tsx": `export default () => null;`,
        "components/w/db.ts": `export const db = 1;`,
        "tools/find.ts": `import { db } from "../components/w/db"; export default db;`,
      };
      assertEquals(await collectPaths(files), ["components/w/x.tsx", "pages/index.tsx"]);
    });

    it("follows every import of a loose file", async () => {
      const paths = await collectPaths({
        ...project,
        "widgets/size.ts": `import Note from "./Note.mdx"; export const size = Note;`,
        "widgets/Note.mdx": `# Note`,
      });
      assertEquals(paths, [...listed, "widgets/Note.mdx"].sort());
    });

    it("lists no loose files when server code has a computed import", async () => {
      const tool = `export default (name) => import(name);`;
      assertEquals(await collectPaths({ ...project, "tools/find.ts": tool }), ["pages/index.tsx"]);
    });

    for (
      const [name, load, files] of [
        ["deno.json", `import v from "#s";`, {
          "deno.json": `{"imports":{"#s":"./lib/secret.ts"}}`,
        }],
        ["a scope", `import v from "s";`, {
          "deno.json": `{"imports":{},"scopes":{"./tools/":{"s":"./lib/secret.ts"}}}`,
        }],
        ["deno.jsonc", `import v from "s/secret.ts";`, {
          "deno.jsonc": `{\n// Names\n"imports":{"s/":"./lib/",},}`,
        }],
        ["tsconfig.json", `import v from "~lib/secret";`, {
          "tsconfig.json": `{"compilerOptions":{"paths":{"~lib/*":["lib/*"]}}}`,
        }],
        ["package.json", `import v from "#s";`, {
          "package.json": `{"imports":{"#s":{"default":"./lib/secret.ts"}}}`,
        }],
        ["an import map", `import v from "s";`, {
          "deno.json": `{"importMap":"./maps/a.json"}`,
          "maps/a.json": `{"imports":{"s":"../lib/secret.ts"}}`,
        }],
        ["an alias that also matches another file", `import v from "~/secret";`, {
          "tsconfig.json": `{"compilerOptions":{"baseUrl":"./lib","paths":{"~/*":["./*"]}}}`,
          "components/secret.tsx": `export default () => null;`,
        }],
        ["an alias to one file", `import v from "s";`, {
          "tsconfig.json": `{"compilerOptions":{"baseUrl":"./lib","paths":{"s":["secret.ts"]}}}`,
          "components/secret.tsx": `export default () => null;`,
        }],
        ["an overriding scope", `import v from "#s";`, {
          "deno.json":
            `{"imports":{"#s":"@/lib/find.ts"},"scopes":{"./tools/":{"#s":"./lib/secret.ts"}}}`,
        }],
        ["import equals", `import v = require("../lib/secret");`, {}],
        ["require", `const v = require("../lib/secret");`, {}],
        ["import.meta.resolve", `const v = import.meta.resolve("../lib/secret.ts");`, {}],
        ["a CommonJS module", `import v from "../lib/load.cjs";`, {
          "lib/load.cjs": `module.exports = require("./secret");`,
        }],
      ] as const
    ) {
      it(`leaves out files that server code imports through ${name}`, async () => {
        const paths = await collectPaths({
          ...project,
          ...files,
          "tools/find.ts": `${load} export default v;`,
          "lib/secret.ts": `export default 1;`,
        });
        assertEquals(paths.includes("lib/secret.ts"), false);
        // Conditional package imports are not followed, so nothing loose is listed.
        assertEquals(paths.includes("widgets/Chart.tsx"), name !== "package.json");
      });
    }

    for (
      const load of [
        `import v from "#unknown";`,
        `import v from "server/db";`,
        `import v from "@core/db";`,
        `import v from "mapped";`,
        `const here = import.meta.url; const v = new URL("../lib/secret.ts", here);`,
        "const v = `${import.meta.dirname}/../lib/secret.ts`;",
        `import v from "../lib/%73ecret.ts";`,
        `import v from "lib2/secret";`,
        "const v = (n) => import(`file://${Deno.cwd()}/lib/${n}.ts`);",
        `import { createRequire } from "node:module"; const v = createRequire(import.meta.url)("../lib/secret");`,
        `const v = (r) => new Worker(new URL(pick(r), import.meta.url));`,
        `import { lazy as v } from "../lib/lazy";`,
      ]
    ) {
      it(`lists no loose files when a tool has ${load}`, async () => {
        const modules = await collect({
          ...project,
          "pages/lazy.tsx":
            `import { lazy } from "../lib/lazy"; export default ({ p }) => <i onClick={() => lazy(p)} />;`,
          "lib/lazy.ts": `export const lazy = (path) => import(path);`,
          "lib2/other.ts": `export default 1;`,
          "src/server/db.ts": `export default 1;`,
          "tsconfig.json":
            `{"compilerOptions":{"paths":{"@core\\/*":[/* a */ "packages/core/*"]}}}`,
          "veryfront.config.ts": `export default { resolve: { importMap: mapFor("mapped") } };`,
          "lib/secret.ts": `export default 1;`,
          "tools/find.ts": `${load} export default v;`,
        });
        assertEquals([...modules.loose], []);
      });
    }

    it("leaves out files that the configured import map names", async () => {
      const paths = await collectPaths(
        {
          ...project,
          "tools/find.ts": `import v from "s"; export default v;`,
          "lib/secret.ts": "",
        },
        { resolve: { importMap: { imports: { s: "./lib/secret.ts" } } } } as VeryfrontConfig,
      );
      assertEquals(
        [paths.includes("lib/secret.ts"), paths.includes("widgets/Chart.tsx")],
        [false, true],
      );
    });

    it("trusts only declared packages when a config extends another", async () => {
      const files = {
        ...project,
        "tsconfig.json": `{"extends":"./config/base.json"}`,
        "package.json": `{"name":"myapp","dependencies":{"zod":"^4.0.0","db":"file:./lib"}}`,
      };
      for (const [name, isListed] of [["zod", true], ["other", false], ["db", false]] as const) {
        const { loose } = await collect({
          ...files,
          "tools/find.ts": `import v from "${name}"; export default v;`,
        });
        assertEquals([name, loose.size > 0], [name, isListed]);
      }
    });

    it("accepts packages in server code", async () => {
      const { loose } = await collect({
        ...project,
        "deno.json": `{"imports":{"#pg":"npm:pg@8"}}`,
        "tools/find.ts":
          `import { z } from "zod"; import { tool } from "veryfront/tool"; import fs from "node:fs"; import pg from "#pg"; import a from "@scope/a/b"; import h from "https://a.b/c.js"; export default [z, tool, fs, pg, a, h];`,
      });
      assertEquals(loose.has("widgets/Chart.tsx"), true);
    });

    it("keeps loose files while a server file does not compile", async () => {
      const broken = {
        ...project,
        "tools/find.ts": `export default (`,
        "lib/new.ts": `export const added = 1;`,
      };
      const input = {
        sources: {
          paths: new Set(Object.keys(broken)),
          read: (path: string) => Promise.resolve(broken[path as keyof typeof broken]),
        },
        rscEnabled: false,
      };
      assertEquals([...(await collectBrowserModules(input)).paths], ["pages/index.tsx"]);
      const previous = await collect(project);
      const modules = await collectBrowserModules({ ...input, previous });
      assertEquals([modules.complete, [...modules.paths].sort()], [true, listed]);

      broken["tools/find.ts"] = `import Chart from "../widgets/Chart"; export default (`;
      assertEquals(
        (await collectBrowserModules({ ...input, previous })).paths.has("widgets/Chart.tsx"),
        false,
      );
    });
  });

  it("keeps the list when one file does not compile", async () => {
    const { paths, complete } = await collect({
      "pages/index.tsx":
        `import A from "../ui/A"; import B from "../ui/B"; export default () => <A b={<B />} />;`,
      "ui/A.tsx": `export default () => <i>;`,
      "ui/B.tsx": `export default () => null;`,
    });
    assertEquals([complete, [...paths].sort()], [true, [
      "pages/index.tsx",
      "ui/A.tsx",
      "ui/B.tsx",
    ]]);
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

  it("reads no more of a file than the module server serves", async () => {
    const files: Record<string, Uint8Array> = {
      "pages/index.tsx": encode(
        `import "../lib/a"; import "../lib/large"; import "../lib/binary";`,
      ),
      "pages/lazy.tsx": encode(`export default ({ path }) => <i onClick={() => import(path)} />;`),
      "lib/a.ts": encode(`export {};`),
      "lib/large.ts": encode(`import "./b";`),
      "lib/binary.ts": new Uint8Array([0xff, 0xfe]),
      "lib/b.ts": encode(`export {};`),
      "widgets/unused.tsx": encode(`export default () => null;`),
    };
    const limits = new Set<number>();
    const adapter = {
      ...denoAdapter,
      fs: {
        readFile: () => Promise.reject(new Error("unbounded read")),
        readFileBytesWithinLimit: (path: string, limit: number) => {
          limits.add(limit);
          return path.endsWith("large.ts")
            ? Promise.reject(new RangeError("too large"))
            : Promise.resolve(files[path.replace("/project/", "")]!);
        },
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () => Promise.resolve(Object.keys(files).map((path) => ({ path }))),
        }),
      },
    } as unknown as typeof denoAdapter;
    const modules = await getBrowserModules({
      adapter,
      projectDir: "/project",
      projectId: "large",
    });
    assertEquals([...limits], [MAX_SERVABLE_MODULE_SOURCE_BYTES]);
    assertEquals(modules!.complete, true);
    assertEquals([...modules!.paths].sort(), [
      "lib/a.ts",
      "lib/binary.ts",
      "lib/large.ts",
      "pages/index.tsx",
      "pages/lazy.tsx",
    ]);
  });

  it("reads no file that the project listing already holds", async () => {
    const files = [
      { path: "pages/index.tsx", content: `import "../lib/a"; import "../lib/b";` },
      { path: "lib/a.ts", content: `export {};` },
      { path: "lib/b.ts" },
      { path: "lib/c.ts", content: "" },
    ];
    const reads: string[] = [];
    const adapter = {
      ...denoAdapter,
      fs: {
        readFileBytesWithinLimit: (path: string) => {
          reads.push(path);
          return Promise.resolve(encode(`import "./c";`));
        },
        getUnderlyingAdapter: () => ({ getAllSourceFiles: () => Promise.resolve(files) }),
      },
    } as unknown as typeof denoAdapter;
    const modules = await getBrowserModules({
      adapter,
      projectDir: "/project",
      projectId: "listed",
    });
    assertEquals([...modules!.paths].sort(), files.map(({ path }) => path).sort());
    assertEquals(reads, ["/project/lib/b.ts"]);
  });

  it("lists the files again when the request that started the list fails", async () => {
    let lists = 0;
    const adapter = {
      ...denoAdapter,
      fs: {
        readFileBytesWithinLimit: () => Promise.resolve(encode(`export default () => null;`)),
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
        readFileBytesWithinLimit: (path: string) =>
          Promise.resolve(encode(files[path.replace("/project/", "")]!)),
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
        readFileBytesWithinLimit: (path: string) =>
          Promise.resolve(encode(files[path.replace("/project/", "")]!)),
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
