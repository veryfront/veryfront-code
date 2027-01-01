import "#veryfront/schemas/_test-setup.ts";
import "../../transforms/plugins/__tests__/code-parser-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import type { Bundler } from "#veryfront/extensions/bundler/bundler.ts";
import { register, resolve } from "#veryfront/extensions/contracts.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "./module-limits.ts";
import { FakeTime } from "#std/testing/time";
import {
  type BrowserModuleInput,
  type BrowserModules,
  collectBrowserModules,
} from "./browser-modules.ts";
import { getBrowserModules } from "./project-browser-modules.ts";

function collect(
  files: Record<string, string>,
  config: VeryfrontConfig = {} as VeryfrontConfig,
  rscEnabled = false,
  looseFilesFor?: BrowserModuleInput["looseFilesFor"],
  withPageFiles = true,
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
    looseFilesFor,
    withPageFiles,
  });
}

/** Whether a preview or a standalone server adds loose files. */
async function hasLooseFiles(
  files: Record<string, string>,
  looseFilesFor: BrowserModuleInput["looseFilesFor"],
): Promise<boolean> {
  const project = { ...files, "loose/file.ts": `export {};` };
  const { loose } = await collect(project, {}, false, looseFilesFor);
  return loose.has("loose/file.ts");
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

  it("follows module addresses that code completes", async () => {
    const files = Object.fromEntries(
      [
        "widgets/Chart.ts",
        "widgets/Map.ts",
        "widgets/data.json",
        "widgets/Tabs/index.ts",
        "widgets/server/db.ts",
        "widgets/server/Admin.ts",
        "widgets/Map.test.ts",
        "widgets/app.config.ts",
        "widgets/.secret.ts",
        "lib/db.ts",
      ].map((path) => [path, path.endsWith(".json") ? "{}" : "export {};"]),
    );
    const scripts = ["widgets/Chart.ts", "widgets/Map.ts", "widgets/Tabs/index.ts"];
    const all = [...scripts, "widgets/data.json"];
    const server = ["widgets/server/Admin.ts", "widgets/server/db.ts"];
    for (
      const [element, listed, isOpen] of [
        ['<script src={"/_vf_modules/widgets/" + name + ".js"} />', scripts, false],
        ['<script src={"/_vf_modules/widgets/" + name + ".js?v=" + name} />', scripts, false],
        ['<script src={"/_vf_modules/widgets/" + get(name)[0] + ".js"} />', scripts, false],
        ["<script src={`/_vf_modules/widgets/${name}.js`} />", scripts, false],
        ["<script src={`/_vf_modules/widgets/${{ a: name }.a}.js`} />", scripts, false],
        ["<script src={`/_vf_modules/widgets/${name}.json`} />", ["widgets/data.json"], false],
        ['<script src={"/_vf_modules/widgets/" + name} />', all, false],
        ['<script src={"/_vf_modules/widgets/Ch" + name} />', ["widgets/Chart.ts"], false],
        ["<script src={`/_vf_modules/widgets/M${name}p.js`} />", ["widgets/Map.ts"], false],
        ["<script src={`/_vf_modules/widgets/server/${name}.js`} />", server, false],
        [
          '<script src={"/_vf_modules/widgets/" + name + "/" + name + ".js"} />',
          ["widgets/Tabs/index.ts", ...server],
          false,
        ],
        ['<script src={"/_vf_modules/" + name + ".js"} />', [], true],
        ['<script src={"/_vf_modules//" + name + ".js"} />', [], true],
        ['<script src={"/_vf_modules/./" + name + ".js"} />', [], true],
        ["<script src={`/_vf_modules/${name}/db.js`} />", [], true],
        ['<script src={["/_vf_modules/widgets/", name].join("")} />', [], true],
        ['<script src={"/_vf_modules/widgets/Map.js" + name} />', ["widgets/Map.ts"], false],
        ["<script src={`/_vf_modules/widgets/Map.js${name}`} />", ["widgets/Map.ts"], false],
        ['<script>{`import("@/widgets/${name}.js")`}</script>', scripts, false],
        [`<script>{'import("@/widgets/" + location.hash)'}</script>`, all, false],
        ['<script>{`import("@/${name}.js")`}</script>', [], true],
        ['<script>{`import("@/widgets/Map.js?v=${name}")`}</script>', ["widgets/Map.ts"], false],
      ] as const
    ) {
      const page = `export default ({ name, get }) => <main>${element}</main>;`;
      const project = { ...files, "pages/index.tsx": page };
      assertEquals(
        [element, await collectPaths(project)],
        [element, ["pages/index.tsx", ...listed].sort()],
      );
      assertEquals(
        [
          element,
          await hasLooseFiles(project, "imports"),
          await hasLooseFiles(project, "addresses"),
        ],
        [element, false, isOpen],
      );
    }
  });

  it("follows relative imports from the address that the browser asks for", async () => {
    const files = {
      "pages/index.tsx": `import { b } from "../components/Button"; export default () => b;`,
      "Button.ts": `import { dep } from "./dep"; export const b = dep;`,
      "dep.ts": `export const dep = 1;`,
      "components/dep.ts": `import { a } from "./a"; export const dep = a;`,
      "components/a.ts": `export const a = 1;`,
      "a.ts": `export const a = 1;`,
    };
    assertEquals(await collectPaths(files), [
      "Button.ts",
      "components/a.ts",
      "components/dep.ts",
      "dep.ts",
      "pages/index.tsx",
    ]);
  });

  it("never lists a file with a server directive", async () => {
    const files = {
      "pages/index.tsx":
        `import "../lib/act"; import "../lib/b"; import "../components/act"; export default () => null;`,
      "lib/act.ts": `"use server"; export async function act() {}`,
      "act.ts": `"use server"; export async function act() {}`,
      "lib/b.ts": `import "./c";`,
      "lib/c.ts": `import "./act"; import "../components/act";`,
    };
    assertEquals(await collectPaths(files), ["lib/b.ts", "lib/c.ts", "pages/index.tsx"]);
  });

  it("reads the code that completes a module address", async () => {
    const files = {
      "widgets/Tabs/main.ts": `export {};`,
      "widgets/Tabs/other.ts": `export {};`,
      "widgets/Tabs/deep/main.ts": `export {};`,
      "lib/db.ts": `export {};`,
    };
    const unread = `/["']/.test(name) + "${"x".repeat(1_000)}"`;
    for (
      const [value, isRead] of [
        ["name", true],
        ["names[0].id", true],
        ["name?.id", true],
        ["names[0].trim()", true],
        ["String(name).toLowerCase()", true],
        ["get(get(get(name)))", true],
        ['get("a+b", { c: [name] })', true],
        ['"TABS".toLowerCase()', true],
        ["(name ? `a` : 'b')", true],
        ["`${name}`", true],
        ["`T${name}`", true],
        ["`T${name}`.trim()", false],
        ['name.replace(/\\[/g, "")', false],
        ['name.replace(/}/g, "")', false],
        ["`${name.split('/')[0]}`", true],
        ["`${name ? 'x/y' : ''}Tabs`", true],
        ["`${index / 2}`", true],
        ["`${(index + 1) / 2}`", true],
        ["`${name /* ' */}`", true],
        ["`${name.replace(/}/g, '')}`", false],
        ["`${name.replace(/`/g, '')}`", false],
        [unread, false],
      ] as const
    ) {
      const { paths } = await collect({
        ...files,
        "pages/index.tsx": `export default ({ name, names, get }) =>
          <script src={"/_vf_modules/widgets/" + ${value} + "/main.js"} />;`,
      });
      const listed = isRead
        ? ["widgets/Tabs/main.ts"]
        : Object.keys(files).filter((path) => path.startsWith("widgets/"));
      assertEquals([value, [...paths].sort()], [value, ["pages/index.tsx", ...listed].sort()]);
    }
  });

  it("reads slashes in the template of a module address", async () => {
    const files = {
      "widgets/a.view.ts": `export {};`,
      "widgets/other.ts": `export {};`,
      "widgets/deep/b.view.ts": `export {};`,
    };
    for (
      const [value, isRead] of [
        ['name.split("/")[0]', true],
        ['name ? "x/y" : ""', true],
        ["name ? `a/${name}` : name", true],
        ["index / 2", true],
        ["(index + 1) / 2 + list[0] / 2", true],
        ['name.replace(/x/g, "")', true],
        ['name.replace(/x{2}y{1,}z{1,3}/g, "")', true],
        [String.raw`name.replace(/[^\p{L}\p{N}]+/gu, "-")`, true],
        ['name.replace(/[{}]/g, "")', true],
        [String.raw`name.replace(/\{x}/g, "")`, false],
        [String.raw`name.replace(/[/\\]\}/g, "")`, true],
        ['name.replace(/}/g, "")', false],
        ["name.replace(/['/]/g, '')", false],
        ["name /* ' */", true],
      ] as const
    ) {
      const listed = isRead ? ["widgets/a.view.ts"] : Object.keys(files).sort();
      const page = `export default ({ name, index, list }) =>
        <script src={\`/_vf_modules/widgets/\${${value}}.view.js\`} />;`;
      assertEquals(
        [value, await collectPaths({ ...files, "pages/index.tsx": page })],
        [value, ["pages/index.tsx", ...listed].sort()],
      );
    }
  });

  it("reads module addresses that are joined from fixed parts", async () => {
    const files = {
      "widgets/Tabs/main.ts": `export {};`,
      "widgets/Map.ts": `export {};`,
      "widgets/Chart/index.ts": `export {};`,
    };
    const script = (text: string) => `<script>{${JSON.stringify(text)}}</script>`;
    for (
      const [element, listed] of [
        [script('import("/_vf_modules/widgets/" + "Tabs" + "/main.js")'), "widgets/Tabs/main.ts"],
        [script('import("/_vf_modules/widgets/M" + "ap.js?v=" + v)'), "widgets/Map.ts"],
        [script('import("/_vf_modules/widgets/Map" + ".js?v=" + v)'), "widgets/Map.ts"],
        [script('import("@/widgets/" + "Map.js")'), "widgets/Map.ts"],
        [script('import("/_vf_modules/widgets/" + `${n}/main.js`)'), "widgets/Tabs/main.ts"],
        ['<script src={"/_vf_modules/widgets/Map." + ext} />', "widgets/Map.ts"],
        ['<script src={"/_vf_modules/widgets/Chart." + ext} />', "widgets/Chart/index.ts"],
        [
          `<p>{'<script src="/_vf_modules/widgets/' + n + '/main.js"></script>'}</p>`,
          "widgets/Tabs/main.ts",
        ],
      ] as const
    ) {
      const page = `export default ({ n, ext }) => <main>${element}</main>;`;
      assertEquals(
        [element, await collectPaths({ ...files, "pages/index.tsx": page })],
        [element, ["pages/index.tsx", listed]],
      );
    }
  });

  it("looks up addresses that name no file only a few times", async () => {
    class CountedPaths extends Set<string> {
      lookups = 0;
      override has(path: string): boolean {
        this.lookups++;
        return super.has(path);
      }
    }
    for (const folder of ["", "../"]) {
      const text = Array.from({ length: 1_000 }, (_, index) =>
        `/_vf_modules/a${index}/${folder}lib/chart${index}.js `).join("") +
        "/_vf_modules/lib/chart.js /_vf_modules/widgets/map.js";
      const page = `export default () => <p>{${JSON.stringify(text)}}</p>;`;
      const paths = new CountedPaths(["lib/chart.ts", "widgets/map.tsx.src", "pages/index.tsx"]);
      const modules = await collectBrowserModules({
        sources: {
          paths,
          read: (path) =>
            Promise.resolve(path === "pages/index.tsx" ? page : "export {};"),
        },
        config: {} as VeryfrontConfig,
        rscEnabled: false,
      });
      assertEquals(
        [...modules.paths].sort(),
        ["lib/chart.ts", "pages/index.tsx", "widgets/map.tsx.src"],
      );
      assert(paths.lookups < 10_000, `${paths.lookups} lookups`);
    }
  });

  it("limits the work for many spellings of a computed import", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 1_000; index++) files[`data/f${index}.ts`] = "export {};";
    const imports = Array.from(
      { length: 40_000 },
      (_, index) => `import("../data/x${index}/../" + n)`,
    );
    files["pages/index.tsx"] = `export default (n) => [${imports.join()}];`;
    const start = performance.now();
    assertEquals((await collectPaths(files)).length, 1_001);
    const seconds = (performance.now() - start) / 1000;
    assertEquals(seconds < 5 ? "fast" : seconds, "fast");
  });

  it("limits the work for many completed addresses", async () => {
    const files: Record<string, string> = { "lib/db.ts": `export {};` };
    for (let index = 0; index < 3_000; index++) files[`data/f${index}.ts`] = "export {};";
    const collectPatterns = (count: number, end = "") => {
      const patterns = Array.from(
        { length: count },
        (_, index) => `"/_vf_modules/data/"+x+"${end}${index}.js"`,
      );
      return collect({ ...files, "pages/index.tsx": `export default (x) => [${patterns}];` });
    };

    const few = await collectPatterns(2);
    assertEquals([few.paths.has("data/f10.ts"), few.paths.has("data/f12.ts")], [true, false]);

    // No file has such a name, but for so many addresses the whole folder counts.
    const some = await collectPatterns(200, "x");
    assertEquals(some.paths.has("data/f12.ts"), false);
    const many = await collectPatterns(4_000, "x");
    assertEquals([many.paths.has("data/f12.ts"), many.paths.has("lib/db.ts")], [true, false]);
    assertEquals(many.complete, true);
  });

  it("finds client components behind server files of every extension", async () => {
    for (const ext of ["ts", "mts", "cts", "js", "mjs", "cjs"]) {
      assertEquals(
        await collectPaths(
          {
            "app/page.tsx": `import { Shell } from "../server/shell.${ext}"; export default Shell;`,
            [`server/shell.${ext}`]:
              `import Counter from "../components/Counter.tsx"; export const Shell = () => Counter;`,
            "components/Counter.tsx": `"use client"; export default () => null;`,
          },
          {},
          true,
        ),
        ["components/Counter.tsx"],
        ext,
      );
    }
  });

  it("lists App Router files outside private folders", async () => {
    const files = {
      "app/page.tsx": `import { part } from "./_parts/part"; export default () => part;`,
      "app/(shop)/@cart/page.tsx": `export default () => null;`,
      "app/_parts/part.ts": `export const part = 1;`,
      "app/_parts/page.tsx": `export default () => null;`,
      "app/blog/_parts/deep/layout.tsx": `export default () => null;`,
    };
    assertEquals(await collectPaths(files), [
      "app/(shop)/@cart/page.tsx",
      "app/_parts/part.ts",
      "app/page.tsx",
    ]);
  });

  it("follows every file that a server import can load", async () => {
    const client = `"use client"; export default () => null;`;
    const files = {
      "app/page.tsx": `import Helper from "../server/helper"; export default Helper;`,
      "server/helper.mdx": `import A from "../ui/A"\n\n<A />`,
      "server/helper.tsx": `import B from "../ui/B"; export default B;`,
      "ui/A.tsx": client,
      "ui/B.tsx": client,
    };
    assertEquals(await collectPaths(files, {}, true), ["ui/A.tsx", "ui/B.tsx"]);
    assertEquals(await collectPaths(files, {}, false), [
      "app/page.tsx",
      "server/helper.tsx",
      "ui/B.tsx",
    ]);
  });

  it("follows script texts in imported JSON files", async () => {
    const importJson = `import scripts from "../data/scripts.json" with { type: "json" };`;
    const page = `${importJson} export const generateMetadata = () => ({ scripts });
      export default () => null;`;
    const shown = `${importJson} export default () => <pre>{JSON.stringify(scripts)}</pre>;`;
    const text = (name: string) => `import "@/lib/${name}.js";`;
    for (
      const [json, listed] of [
        [[{ type: "module", content: text("a") }], ["a"]],
        [{ scripts: [{ content: `import("@/lib/a.js")` }, { content: text("b") }] }, ["a", "b"]],
        [{ metadata: { scripts: { content: text("b") } } }, ["b"]],
        [{ html: `<script type="module">${text("a")}</script>` }, ["a"]],
        // Code that is only shown.
        [{ title: "Imports", content: text("a") }, []],
        [["<script>", text("a"), "</script>", text("b")], []],
        [{ scripts: { build: text("a") } }, []],
      ] as const
    ) {
      const paths = await collectPaths(
        {
          "app/page.tsx": listed.length > 0 ? page : shown,
          "data/scripts.json": JSON.stringify(json),
          "lib/a.ts": `export {};`,
          "lib/b.ts": `export {};`,
        },
        {},
        true,
      );
      assertEquals(paths, listed.map((name) => `lib/${name}.ts`), JSON.stringify(json));
    }
  });

  it("follows only the addresses in code that data functions share", async () => {
    for (
      const [shared, data] of [
        [
          `const { a = 1 } = globalThis.settings;
            export async function getServerData() {
              return { props: { a, b: "/_vf_modules/lib/data.js" } };
            }`,
          ["lib/data.ts"],
        ],
        [`export const { getServerData } = globalThis.settings;`, []],
      ] as const
    ) {
      const files = {
        "components/Box.tsx": `"use client"; import { label } from "../lib/label"; ${shared}
          export default () => <p>{label}<script type="module" src="/_vf_modules/lib/start.js" />
            <script type="module">{'import "@/lib/more.js";'}</script></p>;`,
        "lib/data.ts": `export {};`,
        "lib/label.ts": `export const label = "";`,
        "lib/more.ts": `export {};`,
        "lib/start.ts": `export {};`,
      };
      const page = `import Box from "../components/Box"; export default () => <Box />;`;
      assertEquals(
        await collectPaths({ ...files, "app/page.tsx": page }, {}, true),
        ["components/Box.tsx", ...data, "lib/more.ts", "lib/start.ts"],
      );
    }
  });

  it("follows module addresses that data functions name", async () => {
    const loader = (value: string) =>
      `import { read } from "../lib/read";
       export async function getServerData() { return { props: await read(${value}) }; }
       export default ({ src }) => <script type="module" src={src} />;`;
    const files = {
      "lib/read.ts": `export {};`,
      "lib/start.ts": `import "./dep";`,
      "lib/dep.ts": `export {};`,
      "lib/other.ts": `export {};`,
      "widgets/a.ts": `export {};`,
      "widgets/tabs/main.ts": `export {};`,
      "agents/helper.ts": `export {};`,
      ".private/a.ts": `export {};`,
      ".env": "KEY=value",
      ".env.ts": `export {};`,
      "pages/api/a.ts": `export default () => null;`,
    };
    for (
      const [value, listed] of [
        [`"/_vf_modules/lib/start.js"`, ["lib/dep.ts", "lib/start.ts"]],
        ["`/_vf_modules/widgets/${name}.js`", ["widgets/a.ts"]],
        [
          `"/_vf_modules/widgets/" + ["tabs/main", "../lib/other"][name] + ".js"`,
          ["widgets/a.ts"],
        ],
        [`"lib/other.js"`, []],
        [`"/_vf_modules/agents/helper.js"`, []],
        [`"/_vf_modules/.private/a.js"`, []],
        [`"/_vf_modules/" + [".private/a.js", ".env", ".env.ts"][index]`, []],
        [`"/_vf_modules/pages/api/a.js"`, []],
        [`"/_vf_modules/" + name + "lib/other.js"`, []],
        [`"/_vf_modules/" + (await Deno.readTextFile("lib/other.ts"))`, []],
      ] as const
    ) {
      const project = { ...files, "pages/index.tsx": loader(value) };
      assertEquals(await collectPaths(project), [...listed, "pages/index.tsx"].sort(), value);
      assertEquals(await hasLooseFiles(project, "addresses"), false, value);
    }
  });

  it("completes addresses with the paths that browser code names", async () => {
    const page = (code: string) => `${code} export default ({ name }) => <p>{load(name)}</p>;`;
    const files = {
      "widgets/chart.ts": `import "../lib/dep";`,
      "widgets/tabs/main.ts": `export {};`,
      "widgets/unused.ts": `export {};`,
      "lib/dep.ts": `export {};`,
      "lib/data.ts": `export const path = "widgets/unused.js";`,
      "agents/helper.ts": `export {};`,
    };
    const chart = ["lib/dep.ts", "widgets/chart.ts"];
    for (
      const [code, listed] of [
        [
          `const paths = { a: "widgets/chart.js" };
          const load = (name) => fetch("/_vf_modules/" + paths[name]);`,
          chart,
        ],
        [
          `const paths = { a: "widgets/chart", b: "agents/helper" };
          const load = (name) => fetch(\`/_vf_modules/\${paths[name]}.js\`);`,
          chart,
        ],
        [
          `const root = "/_vf_modules"; const paths = { a: "/widgets/chart.js" };
          const load = (name) => fetch(root + paths[name]);`,
          chart,
        ],
        [
          `const paths = { a: "../widgets/chart" }; const load = (name) => import(paths[name]);`,
          chart,
        ],
        // Without an address to complete, such a path is only text.
        [`const load = (name) => "widgets/chart.js";`, []],
        [
          `import { path } from "../lib/data"; const load = (name) => fetch("/_vf_modules/" + name);
           export async function getServerData() { return { props: { path } }; }`,
          [],
        ],
      ] as const
    ) {
      const paths = await collectPaths({ ...files, "pages/index.tsx": page(code) });
      assertEquals(paths, [...listed, "pages/index.tsx"].sort(), code);
    }
    assertEquals(
      await collectPaths({
        ...files,
        "pages/index.tsx": page(
          `const names = ["tabs/main"];
           const load = (index) => fetch("/_vf_modules/widgets/" + names[index] + ".js");`,
        ),
      }),
      [
        "lib/dep.ts",
        "pages/index.tsx",
        "widgets/chart.ts",
        "widgets/tabs/main.ts",
        "widgets/unused.ts",
      ],
    );
  });

  it("completes addresses only with the paths that code adds to them", async () => {
    const files = {
      "lib/users.ts": `export const users = [];`,
      "widgets/a/chart.public.ts": `export {};`,
      "widgets/b/keys.ts": `export {};`,
      "widgets/tabs/main.ts": `export {};`,
      "widgets/tabs/nested/more/a.ts": `export {};`,
    };
    const main = ["widgets/tabs/main.ts"];
    for (
      const [code, listed] of [
        [
          `const names = ["tabs/main"];
          const load = (index) => fetch("/_vf_modules/widgets/" + names[index] + ".js");`,
          main,
        ],
        [
          `const first = "tabs/main"; const names = { first };
          const load = (index) => fetch("/_vf_modules/widgets/" + names[index] + ".js");`,
          main,
        ],
        [
          `const names = ["/tabs/main"];
          const load = (index) => fetch("/_vf_modules/widgets" + names[index] + ".js");`,
          main,
        ],
        [
          `const names = ["tabs/"];
          const load = (index) => fetch("/_vf_modules/widgets/" + names[index] + "main.js");`,
          main,
        ],
        [
          `const names = ["widgets/tabs"];
          const load = (index) => fetch("/_vf_modules/" + names[index] + "/nested/more/a.js");`,
          [
            "widgets/tabs/nested/more/a.ts",
          ],
        ],
        [
          `const names = new Map([["a", "tabs/main"]]);
          const load = (name) => fetch("/_vf_modules/widgets/" + names.get(name) + ".js");`,
          main,
        ],
        [
          `const text = globalThis.read("lib/users.js");
          const load = () => fetch("/_vf_modules/" + text);`,
          [],
        ],
        [
          `const load = () => ["tabs/main"].map((name) =>
             <script type="module" src={"/_vf_modules/widgets/" + name + ".js"} />);`,
          main,
        ],
        [
          `const Widget = ({ name }) => <script src={\`/_vf_modules/widgets/\${name}.js\`} />;
          const load = () => <Widget name="tabs/main" />;`,
          main,
        ],
        [
          `const names = ["tabs/main.ts", "b/index"];
          const load = (index) => fetch("/_vf_modules/widgets/" + names[index]);`,
          main,
        ],
        [
          `export const getServerData = () => ({ props: { path: "tabs/main" } });
          const load = () => null; export const Tab = ({ path }) =>
            <script type="module" src={"/_vf_modules/widgets/" + path + ".js"} />;
          export const text = <Tab path="tabs/main" />;`,
          main,
        ],
        // Paths that code writes for something else.
        [
          `const names = []; const links = ["/users", "lib/users.js", "widgets/tabs/main.js"];
          const load = (index) => links.concat(fetch("/_vf_modules/" + names[index]));`,
          [],
        ],
        [
          `const load = (item) => fetch("/_vf_modules/" + item.path); const path = "lib/users.js";
          export const other = path;`,
          [],
        ],
        [
          `const names = ["users"];
          const load = (index) => fetch("/_vf_modules/" + names[index] + ".js");`,
          [],
        ],
        [`const names = ["/users"]; const load = (index) => import(names[index]);`, []],
        [
          `const names = [\`say "b/keys"\`];
          const load = (index) => fetch("/_vf_modules/widgets/" + names[index] + ".js");`,
          [],
        ],
        [
          `const names = ["b/keys.js"]; const load = (a, b) =>
             fetch(\`/_vf_modules/widgets/\${names[a]}/\${b}.public.js\`);`,
          ["widgets/a/chart.public.ts"],
        ],
      ] as const
    ) {
      const page =
        `${code} export default ({ name }) => <a href="/users">lib/users.ts{load(name)}</a>;`;
      assertEquals(
        await collectPaths({ ...files, "pages/index.tsx": page }),
        ["pages/index.tsx", ...listed],
        code,
      );
    }
  });

  it("completes many addresses with many paths", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 15 }, (_, index) => [`widgets/w${index}/tabs/main.ts`, `export {};`]),
    );
    const paths = Array.from({ length: 60 }, (_, index) => `"tabs/other${index}"`);
    const page = `const paths = [${paths.join()}, "tabs/main"]; export default ({ index }) => [${
      Object.keys(files).map((file) =>
        `fetch("/_vf_modules/${file.replace("tabs/main.ts", "")}" + paths[index] + ".js")`
      ).join()
    }];`;
    assertEquals(
      await collectPaths({ ...files, "pages/index.tsx": page }),
      ["pages/index.tsx", ...Object.keys(files)].sort(),
    );
  });

  it("reads files with many quotes quickly", async () => {
    const quotes = `\\"`.repeat(40_000);
    const page = `export default () => { for (; next();) /${quotes}/.test("a"); return null; };`;
    const start = performance.now();
    assertEquals(await collectPaths({ "pages/index.tsx": page }), ["pages/index.tsx"]);
    assert(performance.now() - start < 2_000);
  });

  it("completes imports with and without project aliases", async () => {
    assertEquals(
      await collectPaths({
        "deno.json": JSON.stringify({ imports: { "@/widgets/main": "/_vf_modules/lib/main.js" } }),
        "pages/index.tsx": `const paths = ["@/widgets/main"];
          export default ({ index }) => <p onClick={() => import(paths[index])} />;`,
        "lib/main.ts": `export {};`,
        "widgets/main.ts": `export {};`,
      }),
      ["lib/main.ts", "pages/index.tsx", "widgets/main.ts"],
    );
  });

  it("completes imports whose alias names no folder", async () => {
    for (const alias of ["@/features/chart", "#features/chart"]) {
      assertEquals(
        await collectPaths({
          "deno.json": JSON.stringify({ imports: { [alias]: "/_vf_modules/lib/entry.js" } }),
          "pages/index.tsx": `const paths = ["${alias}"];
            export default ({ index }) => <p onClick={() => import(paths[index])} />;`,
          "lib/entry.ts": `export {};`,
        }),
        ["lib/entry.ts", "pages/index.tsx"],
        alias,
      );
    }
  });

  it("keeps the paths of server code to its own addresses", async () => {
    const files = {
      "app/page.tsx": `import Client from "../components/Client"; import { db } from "../lib/db";
        const { log } = require("../lib/log");
        const paths = { a: "widgets/chart.js" }; const other = "lib/other.js";
        export default ({ name }) => <Client path={db(log)}>
          <script type="module" src={"/_vf_modules/" + paths[name]} />
          <script type="module" src="/_vf_modules/widgets/tabs.js" />
        </Client>;`,
      "app/about/page.tsx": `import { db } from "../../lib/db"; const path = "lib/text.js";
        export default () => <p>{db(path)}</p>;`,
      "components/Client.tsx": `"use client"; const load = (path) => import(path);
        export default ({ path }) => <p onClick={() => load(path)} />;`,
      "lib/db.ts": `export const db = (value) => value; export const path = "../lib/secret";`,
      "lib/log.ts": `export {};`,
      "lib/secret.ts": `export {};`,
      "lib/text.ts": `export {};`,
      "widgets/chart.ts": `export {};`,
      "widgets/tabs.ts": `export {};`,
    };
    assertEquals(
      await collectPaths(files, {}, true),
      ["components/Client.tsx", "widgets/tabs.ts"],
    );
  });

  it("keeps the folder and the name of each mapped row together", async () => {
    const files = { "a/x.ts": "", "a/y.ts": "", "b/x.ts": "", "b/y.ts": "" };
    const listed = ["a/x.ts", "b/y.ts", "pages/index.tsx"];
    for (
      const list of [
        `rows`,
        `rows.map((row) => ({ ...row, open: true }))`,
        `rows.map(({ dir, name }) => ({ dir, name })).filter(Boolean).map((row) => ({ ...row }))`,
        `[...rows.map((row) => ({ ...row })), ...rows.map((row) => ({ dir: "c", name: row.name }))]`,
      ]
    ) {
      const page = `const rows = [{ dir: "a", name: "x" }, { dir: "b", name: "y" }];
        const list = ${list};
        export default () => <p>{list.map((row) =>
          <script type="module" src={"/_vf_modules/" + row.dir + "/" + row.name + ".js"} />)}</p>;`;
      assertEquals(await collectPaths({ ...files, "pages/index.tsx": page }), listed, list);
    }
  });

  it("reads a state that is updated from its last value", async () => {
    const files = { "a/x.ts": "", "a/y.ts": "", "b/x.ts": "", "b/y.ts": "" };
    const toggle = `list.map((row) => row.name === name ? { ...row, open: !row.open } : row)`;
    for (
      const [hook, update] of [
        [`useState(rows)`, `(list) => ${toggle}`],
        [`useState(rows)`, toggle],
        [`useState(rows)`, `(list) => list.filter((row) => row.name !== name)`],
        [`useReducer((list, name) => ${toggle}, rows)`, `name`],
        [
          `useReducer((list, action) => {
            switch (action.type) {
              case "toggle": { const { name } = action; return ${toggle}; }
              default: throw new Error(action.type);
            }
          }, rows)`,
          `{ type: "toggle", name }`,
        ],
        [
          `useState(rows)`,
          `(list) => { if (!name) throw new Error("name"); return ${toggle}; }`,
        ],
        [`useState(rows)`, `(list) => { if (name) return ${toggle}; throw new Error("name"); }`],
      ] as const
    ) {
      const page = `import { useReducer, useState } from "react";
        const rows = [{ dir: "a", name: "x" }, { dir: "b", name: "y" }];
        export default ({ name }) => {
          const [list, setList] = ${hook};
          return <p onClick={() => setList(${update})}>{list.map((row) =>
            <script type="module" src={"/_vf_modules/" + row.dir + "/" + row.name + ".js"} />)}</p>;
        };`;
      const paths = await collectPaths({ ...files, "pages/index.tsx": page });
      assertEquals(paths, ["a/x.ts", "b/y.ts", "pages/index.tsx"], hook + update);
    }
  });

  it("completes addresses only for calls in browser code", async () => {
    const helpers = [
      `const url = (name) => "/_vf_modules/" + name;`,
      `const url = (name, own) => own ? "/_vf_modules/" + name : "/files/" + name;`,
    ];
    const call = `url("lib/other.js")`;
    const own = `url("widgets/chart.js", true)`;
    const files = { "lib/other.ts": `export {};`, "widgets/chart.ts": `export {};` };
    for (const helper of helpers) {
      const page = (code: string, text = "") =>
        collectPaths({
          ...files,
          "pages/index.tsx": `${helper} ${code}
            export default ({ src }) => <a href={${text || "src"}}><script src={${own}} /></a>;`,
        });
      assertEquals(
        await page("", call),
        ["lib/other.ts", "pages/index.tsx", "widgets/chart.ts"],
        helper,
      );
      for (const name of ["getServerData", "getStaticData", "getStaticPaths"]) {
        for (
          const code of [
            `export async function ${name}() { return { props: { src: ${call} } }; }`,
            `export const ${name} = async () => { await fetch(${call}); return { props: {} }; };`,
            `const load = () => fetch(${call});
             export async function ${name}() { await load(); return { props: {} }; }`,
            `let path = "lib/none.js"; async function load() { path = "lib/other.js"; url(path); }
             export { load as ${name} };`,
            `export const ${name} = async () => { await fetch(${call}); return { props: {} }; };
             ${name}.revalidate = 60;`,
            `export let ${name}; ${name} = async () => { await fetch(${call}); return {}; };`,
            `const api = {}; api.load = () => fetch(${call});
             export const ${name} = async () => { await api.load(); return { props: {} }; };`,
          ]
        ) assertEquals(await page(code), ["pages/index.tsx", "widgets/chart.ts"], code);
      }

      const server = {
        ...files,
        "shared/url.ts": `export ${helper}`,
        "components/Client.tsx": `"use client"; ${helper}
          import { save } from "../app/actions";
          export default () => <p onClick={save}><script src={${own}} /></p>;`,
        "app/page.tsx": `import Client from "../components/Client"; ${helper}
          async function send() { "use server"; await fetch(${call}); }
          export default async () => { await fetch(${call});
            return <form action={send}><a href={${call}}><Client /></a></form>; };`,
        "app/actions.ts": `"use server"; ${helper}
          export async function save() { await fetch(${call}); }`,
        "app/api/items/route.ts": `import { url } from "../../../shared/url";
          export const GET = () => fetch(${call});`,
        "pages/api/items.ts": `${helper} export default () => fetch(${call});`,
      };
      assertEquals(
        await collectPaths(server, {}, true),
        ["components/Client.tsx", "widgets/chart.ts"],
        helper,
      );
    }
  });

  it("completes no address with what a data function returns", async () => {
    for (
      const [src, expected] of [
        [`"/_vf_modules/" + file + ".js"`, []],
        ["`/_vf_modules/lib/${file}.js`", ["lib/a.ts", "lib/b.ts"]],
      ] as const
    ) {
      const page = `export async function getServerData() { return { props: { file: "lib/a" } }; }
        export default ({ file }) => <script type="module" src={${src}} />;`;
      const files = { "pages/index.tsx": page, "lib/a.ts": "export {};", "lib/b.ts": "export {};" };
      assertEquals(await collectPaths(files), [...expected, "pages/index.tsx"], page);
    }
  });

  it("reads only addresses that server code writes out", async () => {
    // Each way loads a file of one folder. `id` and `dir` tell the ways of a page apart.
    const helper = (id: string) =>
      `const url${id} = (dir, name) => \`/_vf_modules/\${dir}/\${name}.js\`;`;
    const at = (dir: string) => `\`/_vf_modules/\${${dir}}/\${key}.js\``;
    const atName = (id: string) => at("DIR" + id);
    const written: ((dir: string, id: string) => [code: string, address: string])[] = [
      (dir) => ["", `"/_vf_modules/${dir}/a.js"`],
      (dir) => ["", `\`/_vf_modules/${dir}/\${key}.js\``],
      (dir) => ["", `"/_vf_modules/${dir}/" + key + ".js"`],
      (dir, id) => [`const BASE${id} = "/_vf_modules/${dir}/";`, `BASE${id} + key + ".js"`],
      (dir, id) => [`const DIR${id} = "${dir}";`, `\`/_vf_modules/\${DIR${id}}/\${key}.js\``],
      (dir) => ["", `(() => { const dir = "${dir}"; return ${at("dir")}; })()`],
    ];
    const computed: typeof written = [
      // The name stands for another value where the address is.
      (dir, id) => [
        `const DIR${id} = "${dir}"; globalThis.use(DIR${id});`,
        `((DIR${id}) => ${atName(id)})(globalThis.dir)`,
      ],
      (dir, id) => [
        `const DIR${id} = "${dir}"; globalThis.use(DIR${id});`,
        `(({ DIR${id} }) => ${atName(id)})(globalThis.dirs)`,
      ],
      (dir, id) => [
        `const DIR${id} = "${dir}"; globalThis.use(DIR${id});`,
        `(() => { const DIR${id} = globalThis.dir; return ${atName(id)}; })()`,
      ],
      (dir) => [
        "",
        `(() => { const dir = "${dir}"; return ((dir) => ${at("dir")})(globalThis.dir) + dir; })()`,
      ],
      (dir) => [
        "",
        `(() => { const dir = "${dir}"; { const dir = globalThis.dir; return ${at("dir")}; } })()`,
      ],
      (dir) => ["", `(() => { const { dir } = { dir: "${dir}" }; return ${at("dir")}; })()`],
      (dir) => ["", `((dir = "${dir}") => ${at("dir")})()`],
      (dir) => ["", `(() => { const dir = globalThis.dir ?? "${dir}"; return ${at("dir")}; })()`],
      (dir) => [
        "",
        `(() => { const dir = globalThis.id ? "${dir}" : "none"; return ${at("dir")}; })()`,
      ],
      (dir, id) => [helper(id), `url${id}("${dir}", key)`],
      (dir, id) => [helper(id), `url${id}("${dir}", "a")`],
      (dir, id) => [`${helper(id)} const DIR${id} = "${dir}";`, `url${id}(DIR${id}, key)`],
      (dir, id) => [
        `const url${id} = (o) => { const { dir, name } = o; return \`/_vf_modules/\${dir}/\${name}.js\`; };`,
        `url${id}({ dir: "${dir}", name: key })`,
      ],
      (dir, id) => [
        `const url${id} = (o) => { const dir = o.dir; return "/_vf_modules/" + dir + "/" + o.name + ".js"; };`,
        `url${id}({ dir: "${dir}", name: key })`,
      ],
      (dir, id) => [
        `const pick${id} = (k) => { switch (k) { case "a": return "${dir}"; default: throw new Error(k); } };`,
        `\`/_vf_modules/\${pick${id}(key)}/\${key}.js\``,
      ],
      (dir, id) => [
        `const pick${id} = () => { if (globalThis.id) return "${dir}"; throw new Error(); };
          const DIR${id} = pick${id}();`,
        `"/_vf_modules/" + DIR${id} + "/" + key + ".js"`,
      ],
      (dir, id) => [`const pick${id} = () => "${dir}";`, `"/_vf_modules/" + pick${id}() + "/a.js"`],
      (
        dir,
        id,
      ) => [`const DIRS${id} = { a: "${dir}" };`, `\`/_vf_modules/\${DIRS${id}.a}/\${key}.js\``],
      (
        dir,
        id,
      ) => [`const files${id} = { a: "${dir}/a.js" };`, `"/_vf_modules/" + files${id}[key]`],
      (dir, id) => [
        `const rows${id} = [{ dir: "${dir}", name: "a" }];`,
        `rows${id}.map((row) => \`/_vf_modules/\${row.dir}/\${row.name}.js\`)[0]`,
      ],
      (dir, id) => [
        `const api${id} = { url: (dir, name) => "/_vf_modules/" + dir + "/" + name + ".js" };`,
        `api${id}.url("${dir}", key)`,
      ],
      (dir, id) => [
        `let DIR${id} = "none"; const set${id} = () => { DIR${id} = "${dir}"; return ""; };`,
        `set${id}() + \`/_vf_modules/\${DIR${id}}/\${key}.js\``,
      ],
    ];
    const own = `const own = (dir, name) => \`/_vf_modules/\${dir}/\${name}.js\`;`;
    const Own = `() => <script type="module" src={own("own", "a")} />`;
    const load = (addresses: string) =>
      `const key = globalThis.key; for (const src of [${addresses}]) await fetch(src);`;
    type Files = (code: string, addresses: string) => Record<string, string>;
    const places: Files[] = [
      ...["getServerData", "getStaticData", "getStaticPaths", "generateMetadata"].map(
        (name): Files => (code, all) => ({
          "pages/index.tsx": `${own} ${code} export async function ${name}() { ${load(all)}
          own("shared", globalThis.id); return { props: {} }; } export default ${Own};`,
        }),
      ),
      (code, all) => ({
        "pages/index.tsx": `${own} ${code} const Own = ${Own};
          export default () => { async function save() { "use server"; ${load(all)} }
            return <form action={save}><Own /></form>; };`,
      }),
      (code, all) => ({
        "app/page.tsx": `${code} export default async () => { ${load(all)} return null; };`,
      }),
      (code, all) => ({
        "app/page.tsx": `export default () => null;`,
        "app/layout.tsx": `${code} export default async ({ children }) => { ${load(all)}
          return <html><body>{children}</body></html>; };`,
      }),
      (code, all) => ({
        "app/page.tsx": `${code} export async function generateMetadata() { ${load(all)}
          return { title: "a" }; } export default () => null;`,
      }),
      (code, all) => ({
        "app/page.tsx": `${code} const Box = ({ key: name, list }) => list.map((src) =>
            <script type="module" key={name} src={src} />);
          export default () => { const key = globalThis.key; return <Box list={[${all}]} />; };`,
      }),
      (code, all) => ({
        "app/page.tsx": `${code} export default () => { async function save() {
          "use server"; ${load(all)} } return <form action={save} />; };`,
      }),
    ];
    let seed = 7;
    const next = (count: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % count;
    };
    const check = async (place: number, ways: (typeof written)[number][]) => {
      const parts = ways.map((way, index) => way(`dir${index}`, `${index}`));
      const page = places[place]!(
        parts.map(([code]) => code).join("\n"),
        parts.map(([, address]) => address).join(", "),
      );
      const isApp = "app/page.tsx" in page;
      const files: Record<string, string> = { ...page, "own/a.ts": "", "shared/a.ts": "" };
      ways.forEach((_, index) => files[`dir${index}/a.ts`] = "");
      const expected = ways.flatMap((way, index) =>
        written.includes(way) ? [`dir${index}/a.ts`] : []
      );
      if (!isApp) expected.push("own/a.ts");
      const paths = await collectPaths(files, {}, isApp);
      assertEquals(paths.filter((path) => !(path in page)), expected, JSON.stringify(page));
    };
    for (let place = 0; place < places.length; place++) {
      for (const way of [...written, ...computed]) await check(place, [way]);
      for (let count = 0; count < 10; count++) {
        const ways = [...written, ...computed];
        await check(place, Array.from({ length: 4 }, () => ways[next(ways.length)]!));
      }
    }
  });

  it("follows code that sets up a page with a data function", async () => {
    const url = "const url = (name) => `/_vf_modules/${name}.js`;";
    for (
      const code of [
        `const worker = new Worker(url("lib/a")); worker.onmessage = () => {};`,
        `const page = globalThis; page.load = () => { import(url("lib/a")); };`,
        `let chart; if (typeof document !== "undefined") {
          chart = globalThis.start(url("lib/a")); chart.onload = () => {}; }`,
      ]
    ) {
      const page = `${url} ${code}
        export async function getServerData() { return { props: {} }; }
        export default () => null;`;
      const files = { "pages/index.tsx": page, "lib/a.ts": "export {};", "lib/b.ts": "export {};" };
      assertEquals(await collectPaths(files), ["lib/a.ts", "pages/index.tsx"], page);
    }
  });

  describe("a folder in a constant", () => {
    const folder = ["widgets/a.ts", "widgets/b.ts"];
    const files = {
      "lib/other.ts": `export {};`,
      "server/db.ts": `export {};`,
      "widgets/a.ts": `export {};`,
      "widgets/b.ts": `export {};`,
      "widgets/deep/c.ts": `export {};`,
    };
    const collectWidgets = async (page: string) => {
      const paths = await collectPaths({ ...files, "pages/index.tsx": page });
      return paths.filter((path) => path.startsWith("widgets/"));
    };

    it("counts like the same text in the address", async () => {
      const BASE = `const BASE = "/_vf_modules/widgets";`;
      const collectAll = async (code: string, src: string) => {
        const script = (value: string) => `<script type="module" src={${value}} />`;
        // With an import in the file, the compiler leaves the constants as they are.
        const start = `import { useId } from "react"; export const id = useId;
        const name = globalThis.name, names = ["a"]; ${code}`;
        const component = `${start} export default () => ${script(src)};`;
        const local = `export default ({ name }) => { ${code} const names = ["a"];
        return ${script(src)}; };`;
        const data = `${start} export async function getServerData() {
          return { props: { src: ${src} } }; }
        export default ({ src }) => ${script("src")};`;
        const found: string[][] = [];
        for (
          const [page, source] of [
            ["pages/index.tsx", component],
            ["pages/index.tsx", data],
            ["pages/index.tsx", local],
            ["app/page.tsx", component],
          ] as const
        ) {
          const paths = await collectPaths(
            { ...files, [page]: source },
            {},
            page.startsWith("app"),
          );
          found.push(paths.filter((path) => path !== page));
        }
        return found;
      };
      for (
        const [code, src, inline, expected] of [
          [BASE, "`${BASE}/${name}.js`", "`/_vf_modules/widgets/${name}.js`", folder],
          [BASE, `BASE + "/" + name + ".js"`, `"/_vf_modules/widgets/" + name + ".js"`, folder],
          [BASE, "`${BASE}/${name}.js?v=1`", "`/_vf_modules/widgets/${name}.js?v=1`", folder],
          [BASE, "`${BASE}/a${name}.js`", "`/_vf_modules/widgets/a${name}.js`", ["widgets/a.ts"]],
          [BASE, "`${BASE}/a.js`", `"/_vf_modules/widgets/a.js"`, ["widgets/a.ts"]],
          [BASE, "`${BASE}${name}.js`", "`/_vf_modules/widgets${name}.js`", []],
          [
            BASE,
            "names.map((id) => `${BASE}/${id}.js`)[0]",
            "names.map((id) => `/_vf_modules/widgets/${id}.js`)[0]",
            folder,
          ],
          [
            `const FOLDER = "widgets";`,
            "`/_vf_modules/${FOLDER}/${name}.js`",
            "`/_vf_modules/widgets/${name}.js`",
            folder,
          ],
          [
            `const FOLDER = "widgets", END = ".js";`,
            `"/_vf_modules/" + FOLDER + "/" + name + END`,
            `"/_vf_modules/widgets/" + name + ".js"`,
            folder,
          ],
          [
            `const ROOT = "/_vf_modules";`,
            "`${ROOT}/widgets/${name}.js`",
            "`/_vf_modules/widgets/${name}.js`",
            folder,
          ],
          [
            `const ROOT = "/_vf_modules", FOLDER = "widgets";`,
            "`${ROOT}/${FOLDER}/${name}.js`",
            "`/_vf_modules/widgets/${name}.js`",
            folder,
          ],
          [
            `const ROOT = "/_vf_modules"; const FOLDER = "widgets";`,
            `ROOT + "/" + FOLDER + "/" + name + ".js"`,
            `"/_vf_modules/widgets/" + name + ".js"`,
            folder,
          ],
          [
            BASE.replace("widgets", "widgets/"),
            `BASE + name + ".js"`,
            `"/_vf_modules/widgets/" + name + ".js"`,
            folder,
          ],
        ] as const
      ) {
        const found = await collectAll(code, src);
        assertEquals(found, await collectAll("", inline), code + src);
        assertEquals(
          found,
          [expected, expected, expected, expected].map((paths) => [...paths]),
          src,
        );
      }
      for (
        const [code, src] of [
          [`const ROOT = "/_vf_modules";`, "`${ROOT}/${name}.js`"],
          [`const ROOT = "/_vf_modules/";`, `ROOT + name + ".js"`],
          [`let FOLDER = "widgets"; FOLDER = name;`, "`/_vf_modules/${FOLDER}/${name}.js`"],
          [`let BASE = "/_vf_modules/widgets"; BASE = name;`, `BASE + "/" + name`],
          [`const BASE = "/_vf_modules/" + ["widgets", "lib"][name];`, `BASE + "/" + name`],
          [`const BASE = "/_vf_modules/" + ["widgets"][name];`, `BASE + "/" + name`],
        ] as const
      ) assertEquals(await collectAll(code, src), [[], [], [], []], code);
    });

    it("reads a constant folder next to other values", async () => {
      // Other values next to the folder do not matter, also when they depend on a call.
      for (
        const [code, dir] of [
          [`const C = { dir: "widgets", format: (n) => n.toFixed(2) };`, "C.dir"],
          [`const C = { dir: "widgets", onOpen(event) { event.stop(); } };`, "C.dir"],
          [`const C = { dir: "widgets", View: (props) => <b>{props.id}</b> };`, "C.dir"],
          [`const C = { dir: "widgets", columns: [{ render: (value) => value }] };`, "C.dir"],
          [`const C = Object.freeze({ dir: "widgets", format: (n) => n + 1 });`, "C.dir"],
          [`const { dir } = { dir: "widgets", format: (n) => n + 1 };`, "dir"],
          [`const dir = ["widgets", (n) => n + 1][0];`, "dir"],
        ] as const
      ) {
        const page = `import { useId } from "react"; export const id = useId; ${code}
        export default ({ name }) => <script src={\`/_vf_modules/\${${dir}}/\${name}.js\`} />;`;
        const paths = await collectPaths({ ...files, "pages/index.tsx": page });
        assertEquals(paths, ["pages/index.tsx", ...folder], page);
      }
    });

    it("reads each address of a text on its own", async () => {
      // A whole address in the same text says nothing about the folder of another one.
      for (
        const [text, expected] of [
          [
            'import "/_vf_modules/lib/a.js"; load = (n) => import("/_vf_modules/${dir}/" + n + ".js");',
            [],
          ],
          [
            'import "/_vf_modules/${dir}/a.js"; load = (n) => import("/_vf_modules/${dir}/" + n + ".js");',
            ["widgets/a.ts"],
          ],
          ['import "/_vf_modules/${dir}/a.js"; import "/_vf_modules/${dir}/b.js";', folder],
        ] as const
      ) {
        const page = `import { useId } from "react"; export const id = useId;
        const Boot = ({ dir }) => <script type="module" dangerouslySetInnerHTML={{ __html: \`${text}\` }} />;
        export default () => <Boot dir="widgets" />;`;
        assertEquals(await collectWidgets(page), [...expected], page);
      }
    });

    it("keeps the folder and the file name of different rows apart", async () => {
      // A name of one row does not belong to the folder of another row.
      for (const missing of ["null", "query", `""`, `"x y"`]) {
        const page = `import { useId } from "react"; export const id = useId;
        const Load = ({ dir, file }) => <script src={\`/_vf_modules/\${dir}/\${file}.js\`} />;
        export default ({ query }) => [{ d: "widgets", f: ${missing} }, { d: "other", f: "a" }]
          .map((row) => <Load dir={row.d} file={row.f || query} />);`;
        for (const source of [page, page.replace("row.f || query", "row.f")]) {
          assertEquals(await collectWidgets(source), [], source);
        }
      }
      for (
        const [rows, expected] of [
          [`[{ d: "widgets", f: query }, { d: query, f: "a" }]`, []],
          [`[{ d: "widgets", f: null }, { d: query, f: "a" }]`, []],
          [`[{ d: "widgets", f: query }, { f: "a" }]`, []],
          [`[{ d: "widgets", f: "a" }, { d: query, f: query }]`, ["widgets/a.ts"]],
          [`[{ d: "widgets", f: "a" }, { d: "", f: "" }]`, ["widgets/a.ts"]],
        ] as const
      ) {
        const page = `import { useId } from "react"; export const id = useId;
        const Load = ({ dir, file }) => <script src={\`/_vf_modules/\${dir}/\${file}.js\`} />;
        export default ({ query }) => ${rows}.map((row) => <Load dir={row.d} file={row.f} />);`;
        assertEquals(await collectWidgets(page), [...expected], page);
      }
    });

    it("does not read a variable that a loop sets as a constant", async () => {
      // A variable that a loop sets is no constant, also when the loop unpacks its items.
      for (
        const left of [
          "dir",
          "[dir]",
          "{ dir }",
          "{ key: dir }",
          "[{ dir = 1 }]",
          "[...dir]",
          "[box.dir]",
        ]
      ) {
        const name = left.includes("box") ? "box.dir" : "dir";
        const page = `import { useId } from "react"; export const id = useId;
        let dir = "widgets"; const box = { dir: "widgets" };
        export const load = (items) => { for (${left} of items); };
        export default ({ name }) => <script src={\`/_vf_modules/\${${name}}/\${name}.js\`} />;`;
        assertEquals(await collectWidgets(page), [], page);
      }
    });

    it("reads states whatever the setter is called", async () => {
      // The name of a setter can also be the name of a property.
      for (const setter of ["f", "d", "setValue"]) {
        for (const start of ["", `{ d: "", f: "" }`]) {
          const page = `import { useState } from "react";
          const Load = ({ d, f }) => <script src={\`/_vf_modules/\${d}/\${f}.js\`} />;
          export default () => { const [value, ${setter}] = useState(${start});
            return <main onClick={() => ${setter}({ d: "widgets", f: "a" })}>
              <Load d={value?.d} f={value?.f} /></main>; };`;
          assertEquals(await collectWidgets(page), ["widgets/a.ts"], page);
        }
      }
    });

    it("does not read a folder that a function only returns as a constant", async () => {
      // A folder that a function only returns is passed to it, and no constant.
      for (
        const [code, dir] of [
          [`const pick = (dir) => dir; const DIR = pick("widgets");`, "DIR"],
          ['const pick = (dir) => `${dir}`; const DIR = pick("widgets");', "DIR"],
          [`const pick = (dir) => ({ dir }); const C = pick("widgets");`, "C.dir"],
          [`const pick = (dir = "widgets") => dir; const DIR = pick();`, "DIR"],
          [`const pick = (key) => ({ a: "widgets" })[key]; const DIR = pick("a");`, "DIR"],
        ] as const
      ) {
        for (const [file, expected] of [["${name}", []], ["a", ["widgets/a.ts"]]] as const) {
          const page = `import { useId } from "react"; export const id = useId; ${code}
          export default ({ name }) => <script src={\`/_vf_modules/\${${dir}}/${file}.js\`} />;`;
          const paths = await collectPaths({ ...files, "pages/index.tsx": page });
          assertEquals(paths, ["pages/index.tsx", ...expected], page);
        }
      }
    });

    it("counts in the value of a hook", async () => {
      for (const hook of ["state = useMemo(() => (VALUE), [name])", "[state] = useState(VALUE)"]) {
        for (const [folderName, expected] of [[`"widgets"`, folder], ["props.dir", []]] as const) {
          const page = `import { useMemo, useState } from "react";
          const Box = (props) => { const { name } = props;
            const ${hook.replace("VALUE", `{ dir: ${folderName}, id: name }`)};
            return <script src={\`/_vf_modules/\${state.dir}/\${name}.js\`} />; };
          export default ({ name }) => <Box dir="widgets" name={name} />;`;
          const paths = await collectPaths({ ...files, "pages/index.tsx": page });
          assertEquals(paths, ["pages/index.tsx", ...expected], page);
        }
      }
    });
  });

  it("reads a passed folder like one in the address for a fixed name", async () => {
    const files = {
      ".private/key.ts": `export {};`,
      "lib/a.ts": `export {};`,
      "lib/only.ts": `export {};`,
      "server/db.ts": `export {};`,
      "widgets/a.ts": `export {};`,
      "widgets/b.ts": `export {};`,
    };
    const url = "const url = (dir, name) => `/_vf_modules/${dir}/${name}.js`;";
    const join =
      `function url({ dir, name }) { return "/_vf_modules/" + dir + "/" + name + ".js"; }`;
    const box =
      "const Box = (props) => <script src={`/_vf_modules/${props.dir}/${props.name}.js`} />;";
    const method = "const api = { url: (dir, name) => `/_vf_modules/${dir}/${name}.js` };";
    const base =
      `const url = (dir, name) => { const base = "/_vf_modules/" + dir; return base + "/" + name + ".js"; };`;
    const lib = ["lib/a.ts"];
    const widgets = ["widgets/a.ts"];
    const none: string[] = [];
    const collect = async (code: string, page = "pages/index.tsx", name = `"a"`) => {
      const source = `import { useId } from "react"; export const id = useId;
        const name = ${name}, other = globalThis.other; ${code}`;
      const paths = await collectPaths({ ...files, [page]: source }, {}, page.startsWith("app"));
      return paths.filter((path) => path !== page);
    };
    const script = (value: string) => `<script type="module" src={${value}} />`;
    const unpacked = `const Box = (props) => { const { dir, name } = props;
      return name ? ${script("`/_vf_modules/${dir}/${name}.js`")} : dir; };`;
    const trimmed = `const Box = ({ dir, name }) =>
      name ? ${script("`/_vf_modules/${dir}/${name.trim()}.js`")} : dir;`;
    const inline = (dir: string) => script("`/_vf_modules/" + dir + "/a.js`");
    const scripts = (...values: string[]) => `<>${values.map(script).join("")}</>`;
    const inlineA = script(`"/_vf_modules/lib/a.js"`);
    for (
      const [code, used, written, expected] of [
        [url, script(`url("widgets", name)`), inline("widgets"), widgets],
        [url, script(`url("widgets", "a")`), script(`"/_vf_modules/widgets/a.js"`), [
          "widgets/a.ts",
        ]],
        [`const DIR = "widgets"; ${url}`, script(`url(DIR, name)`), inline("widgets"), widgets],
        [join, script(`url({ dir: "widgets", name })`), inline("widgets"), widgets],
        [box, `<Box dir="widgets" name={name} />`, inline("widgets"), widgets],
        [method, script(`api.url("widgets", name)`), inline("widgets"), widgets],
        // The compiler can give the object the name of a property.
        ...["a", "b", "c", "d", "e", "n", "o", "r", "s", "t"].map((key) =>
          [
            `const api = { url: ({ ${key}: dir, id }) => \`/_vf_modules/\${dir}/\${id}.js\` };`,
            script(`api.url({ ${key}: "widgets", id: name })`),
            inline("widgets"),
            widgets,
          ] as const
        ),
        [`${method} api.url = other;`, script(`api.url("widgets", name)`), "null", none],
        [`${method} Object.assign(api, other);`, script(`api.url("widgets", name)`), "null", none],
        [`${method} patch(api, "url");`, script(`api.url("widgets", name)`), "null", none],
        [unpacked, `<Box dir="widgets" name={name} />`, inline("widgets"), widgets],
        // A name that is left out loads nothing.
        ...[box, trimmed].flatMap((component) =>
          ["", "name={null}", "name={false}", `name=""`].map((props) =>
            [
              component,
              `<><Box dir="lib" ${props} /><Box dir="widgets" name={name} /></>`,
              inline("widgets"),
              widgets,
            ] as const
          )
        ),
        [base, script(`url("widgets", name)`), inline("widgets"), widgets],
        [
          `${url} const Box = ({ dir, name }) => ${script("url(dir, name)")};`,
          `<><Box dir="widgets" name={name} /><Box dir="lib" name="a" /></>`,
          `<>${inline("widgets")}${inlineA}</>`,
          ["lib/a.ts", ...widgets],
        ],
        [url, script(`url(".private", name)`), inline(".private"), none],
        [url, script(`url(other, name)`), inline("${other}"), none],
        [
          `const url = (name) => { let base = "/_vf_modules/" + "lib"; base += other;
            return base + "/" + name + ".js"; };`,
          script(`url(name)`),
          inline("lib"),
          lib,
        ],
        [url, script(`url(other, "server/db")`), "null", none],
        [url, script(`url(other ? "lib" : other, name)`), inline("lib"), lib],
        [
          url,
          scripts(`url("widgets", name)`, `url("lib", "a")`),
          `<>${inline("widgets")}${inlineA}</>`,
          ["lib/a.ts", ...widgets],
        ],
        [
          url,
          scripts(`url("widgets", name)`, `url("lib", name)`),
          `<>${inline("widgets")}${inline("lib")}</>`,
          [...lib, ...widgets],
        ],
        [
          `${url} export async function getServerData({ query }) {
            return { props: { size: url("server", query.id).length } }; }`,
          script(`url("widgets", name)`),
          inline("widgets"),
          widgets,
        ],
      ] as const
    ) {
      const page = (body: string) => `${code} export default () => ${body};`;
      assertEquals(await collect(page(used)), [...expected], code + used);
      assertEquals(await collect(page(written)), [...expected], written);
      // Without a fixed name, only the calls that write one add a file.
      const fixed = expected.filter((path) => {
        const dir = path.split("/")[0];
        return used.includes(`"${dir}", "a"`) || used.includes(`dir="${dir}" name="a"`);
      });
      const unknown = await collect(page(used), "pages/index.tsx", "globalThis.name");
      assertEquals(unknown, fixed, code + used);
    }
    // Browsers never run these calls.
    const load =
      "const load = (o) => { const { dir, name } = o; return `/_vf_modules/${dir}/${name}.js`; };";
    for (
      const server of [
        `${url} export default () => <p>{url("widgets", name).length}</p>;`,
        `${unpacked} export default () => <Box dir="widgets" name={name} />;`,
        `${load} export default () => <p>{load({ dir: "widgets", name }).length}</p>;`,
      ]
    ) assertEquals(await collect(server, "app/page.tsx"), [], server);
    const pick = `const pick = (key) => {
      if (key === "a") return "widgets"; throw new Error(key); };`;
    const read = "const dir = pick(PART); await fetch(`/_vf_modules/${dir}/${PART}.js`);";
    assertEquals(
      await collect(
        `${pick} export default async function Page({ searchParams }) {
          ${read.replaceAll("PART", "searchParams.id")} return null; }`,
        "app/page.tsx",
      ),
      [],
    );
    assertEquals(
      await collect(`${pick} export async function getServerData({ query }) {
        ${read.replaceAll("PART", "query.id")} return { props: {} }; }
        export default () => null;`),
      [],
    );
    const data = `${load} export const getServerData = ({ query }) =>
      ({ props: { size: load({ dir: "widgets", name: query.id }).length } });
      export default ({ size }) => <p>{size}</p>;`;
    assertEquals(await collect(data), []);
  });

  it("reads a passed folder only for a name that the file shows", async () => {
    const files = { "lib/a.ts": "", "lib/b.ts": "", "lib/other.ts": "" };
    const none: string[] = [];
    const script = "<script src={`/_vf_modules/${dir}/${file}.js`} />";
    const box = (props: string, code = "") =>
      `const Box = ({ dir, ${props} }) => { ${code} return file ? ${script} : null; };`;
    const url = (name: string) =>
      `const url = (dir, ${name}) => \`/_vf_modules/\${dir}/\${name}.js\`;`;
    const method = "const api = { url: (dir, name) => `/_vf_modules/${dir}/${name}.js` };";
    for (
      const [code, used, expected] of [
        ...[`""`, "null", "undefined", "false", "NONE"].map((value) =>
          [`const NONE = "";` + box("file = " + value), `<Box dir="lib" />`, []] as const
        ),
        [box("name", `const file = name || "";`), `<Box dir="lib" />`, []],
        [box("name", `const file = (name ?? "").trim();`), `<Box dir="lib" />`, []],
        [box("name", "const [file] = useState(name);"), `<Box dir="lib" />`, []],
        [box("name", "const file = useMemo(() => name, [name]);"), `<Box dir="lib" />`, []],
        ...["const [file] = useState(slug(name));", "const text = slug(name), file = slug(text);"]
          .flatMap((code) => {
            const page = box("name", code) + ` const slug = globalThis.slug;`;
            return [
              [page, `<Box dir="lib" />`, []],
              [page, `<Box dir="lib" name={other} />`, none],
            ] as const;
          }),
        [box(`file = ""`), `<Box dir="lib" file={undefined} />`, []],
        [box(`file = "a"`), `<Box dir="lib" />`, ["lib/a.ts"]],
        [box("file"), `<Box dir="lib" file={other && "a"} />`, ["lib/a.ts"]],
        [box("file"), `<Box dir="lib" file={other ? "a" : "b"} />`, ["lib/a.ts", "lib/b.ts"]],
        [box(`file = ""`), `<Box dir="lib" file={other} />`, none],
        [box("name", `const file = name || "";`), `<Box dir="lib" name={other} />`, none],
        [url("name = globalThis.name"), `{url("lib", undefined)}`, none],
        ...[
          "slug(file)",
          "slug(slug(file).trim())",
          `file.split(".")[0]`,
          `[file, "min"].join(".")`,
          "names[file]",
          `file.endsWith(".js") ? file.slice(0, -3) : file`,
          `file.replace(" ", "-")`,
        ].flatMap((name) => {
          const component = box("file").replace("${file}", "${" + name + "}");
          const code = `import { slug } from "../ui/slug"; const names = globalThis.names;
            ${component}`;
          return [
            [code, `<Box dir="lib" />`, []],
            [code, `<Box dir="lib" file={other} />`, none],
          ] as const;
        }),
        [box("name, title", "const file = name || title;"), `<Box dir="lib" name={other} />`, none],
        [
          box("name").replace("${file}", "${slug(name, sign)}").replace("name }", "name, sign }")
            .replace("file ?", "name ?") + ` const slug = globalThis.slug;`,
          `<Box dir="lib" name={other} />`,
          none,
        ],
        [
          `let link = (dir, name) => \`/_vf_modules/\${dir}/\${name}.js\`; link = other;`,
          `{link("lib", other)}`,
          [],
        ],
        [
          `${url("name")} const Input = () => { const ref = useRef(null);
            return <input ref={ref} onBlur={() => import(url("lib", ref.current.value))} />; };`,
          "<Input />",
          none,
        ],
        [
          `${url("name")} const Input = () => { const [text, setText] = useState("");
            return <input onChange={(event) => setText(event.target.value)}
              onBlur={() => import(url("lib", text))} />; };`,
          "<Input />",
          none,
        ],
        [method, `{api.url("lib", other)}`, none],
        [method, `{api.url("lib", other || "a")}`, ["lib/a.ts"]],
        // The folder is not a constant, also when there is only one call.
        ...[
          "const { dir } = props;",
          "const dir = props.dir;",
          "const [dir] = useState(props.dir);",
          "const dir = useMemo(() => props.dir, []);",
          "const dir = [props.dir].join();",
          "const { dir } = { ...props };",
          "let dir; dir = props.dir;",
        ].map((code) =>
          [
            `const Box = (props) => { ${code} return ${script.replace("file", "other")}; };`,
            `<Box dir="lib" />`,
            none,
          ] as const
        ),
        // A call that passes only the folder, before the code adds a name.
        ...["dir", `"/_vf_modules/" + dir + "/"`, "`/_vf_modules/${dir}`"].flatMap((value) =>
          [
            `base("lib") + other`,
            `base("lib") + "/" + other`,
            `base("lib").concat("/", other)`,
            `[base("lib"), other].join("/")`,
          ].map((address) =>
            [
              `const base = (dir) => ${value};`,
              `<b onClick={() => import(${address})} />`,
              none,
            ] as const
          )
        ),
        [`${method} ({ url: api.url } = other);`, `{api.url("lib", other)}`, []],
        [`${method} [api.url] = other;`, `{api.url("lib", other)}`, []],
        [
          method.replace("{ url", "{ set(value) { this.url = value; }, url"),
          `{api.url("lib", other)}`,
          [],
        ],
      ] as const
    ) {
      const page = `import { useMemo, useRef, useState } from "react";
        const other = globalThis.other; ${code} export default () => <p>${used}</p>;`;
      const paths = await collectPaths({ ...files, "pages/index.tsx": page });
      assertEquals(paths.filter((path) => path !== "pages/index.tsx"), [...expected], code + used);
    }
  });

  it("reads from passed folders only files that the code names", async () => {
    // Each part passes its folder in another way. `NAME` is what the call passes as the name.
    const parts: ((dir: string, id: number) => [code: string, body: string, view: string])[] = [
      (
        dir,
        id,
      ) => [`const url${id} = (dir, name) => ADDRESS;`, "", `src={url${id}("${dir}", NAME)}`],
      (dir, id) => [
        `const url${id} = ({ dir, name }) => ADDRESS;`,
        "",
        `src={url${id}({ dir: "${dir}", name: NAME })}`,
      ],
      (dir, id) => [
        `const url${id} = (props) => { const { dir, name } = props; return ADDRESS; };`,
        "",
        `src={url${id}({ dir: "${dir}", name: NAME })}`,
      ],
      (dir, id) => [
        `const url${id} = (dir) => (name) => ADDRESS;`,
        "",
        `src={url${id}("${dir}")(NAME)}`,
      ],
      (dir, id) => [
        `const base${id} = (dir) => "/_vf_modules/" + dir + "/";`,
        "",
        `src={base${id}("${dir}") + (NAME) + ".js"}`,
      ],
      (dir, id) => [
        `const url${id} = (dir, name) => ADDRESS;`,
        `const get${id} = (name) => url${id}("${dir}", name);
          const src${id} = useMemo(() => get${id}(NAME), [get${id}]);`,
        `src={src${id}}`,
      ],
      (dir, id) => [
        `const url${id} = (dir, name) => ADDRESS;`,
        `const [src${id}, set${id}] = useState("");
          useEffect(() => { set${id}(url${id}("${dir}", NAME)); }, []);`,
        `src={src${id}}`,
      ],
    ];
    const names = [
      `"a"`,
      `(dark ? "a" : "b")`,
      `(dark && "b")`,
      "id",
      `(id || "a")`,
      "slug(id)",
      `slug("a")`,
      `id.trim()`,
      `(id + "-x")`,
      "undefined",
      `["a", id].join("")`,
    ];
    const addresses = [
      "`/_vf_modules/${dir}/${name}.js`",
      `"/_vf_modules/" + dir + "/" + name + ".js"`,
      "`/_vf_modules/${dir}/${name.trim()}.js?v=1`",
    ];
    let seed = 11;
    const next = <T>(list: readonly T[]) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return list[seed % list.length]!;
    };
    const opened = new Set<string>();
    for (let count = 0; count < 200; count++) {
      const files: Record<string, string> = {};
      const written = new Set<string>();
      const chosen = [0, 1, 2].map((id) => {
        const name = next(names);
        for (const file of ["a", "b", "c"]) {
          files[`dir${id}/${file}.ts`] = "";
          if (name.includes(`"${file}"`)) written.add(`dir${id}/${file}.ts`);
        }
        const address = next(addresses);
        return next(parts)(`dir${id}`, id).map((code) =>
          code.replaceAll("NAME", () => name).replaceAll("ADDRESS", () => address)
        );
      });
      const page = `import { useEffect, useMemo, useState } from "react";
        import { slug } from "../ui/slug"; const id = globalThis.id;
        ${chosen.map(([code]) => code).join("\n")}
        export default ({ dark }) => { ${chosen.map(([, body]) => body).join("\n")}
          return <p>${
        chosen.map(([, , view]) => `<script type="module" ${view} />`).join("")
      }</p>; };`;
      const paths = await collectPaths({ ...files, "pages/index.tsx": page });
      const found = paths.filter((path) => path in files);
      assertEquals(found.filter((path) => !written.has(path)), [], page);
      found.forEach((path) => opened.add(path));
    }
    // Written names do open their files.
    assertEquals(opened.size, 6);
  });

  it("keeps a passed name with the folder of the same call", async () => {
    const page = `const url = (dir, name) => \`/_vf_modules/\${dir}/\${name}.js\`;
      const Box = ({ dir, name }) => <p>{dir}{name && <script src={url(dir, name)} />}</p>;
      export default () => <><Box dir="lib" /><Box dir="ui" name="a" /></>;`;
    const files = { "lib/a.ts": "", "lib/b.ts": "", "ui/a.ts": "", "pages/index.tsx": page };
    assertEquals(await collectPaths(files), ["pages/index.tsx", "ui/a.ts"]);
    // The same through a function in the component, without a check.
    const local = page.replace(
      "<p>{dir}{name && <script src={url(dir, name)} />}</p>;",
      "{ const load = (file) => url(dir, file); return <script src={load(name)} />; };",
    );
    assertEquals(await collectPaths({ ...files, "pages/index.tsx": local }), [
      "pages/index.tsx",
      "ui/a.ts",
    ]);
  });

  it("reads both names of a choice when a call leaves out the flag", async () => {
    const files = { "lib/a.ts": "", "lib/b.ts": "", "lib/c.ts": "", "ui/a.ts": "" };
    const toggle = "<button onClick={() => setOpen(!open)} />";
    for (
      const [props, code, name, more] of [
        ["dark", "", `dark ? "b" : "a"`, ""],
        ["dark = false", "", `dark ? "b" : "a"`, ""],
        ["size", "", `size === "big" ? "b" : "a"`, ""],
        ["dark", `const name = useMemo(() => dark ? "b" : "a", [dark]);`, "name", ""],
        ["dark", "", "nameOf(dark)", ""],
        ["label", "const [open, setOpen] = useState(false);", `open ? "b" : "a"`, toggle],
      ] as const
    ) {
      const page = `import { useMemo, useState } from "react";
        const nameOf = (dark) => { if (dark) return "b"; return "a"; };
        const Box = ({ dir, ${props} }) => { ${code} return <p>${more}
          <script src={\`/_vf_modules/\${dir}/\${${name}}.js\`} /></p>; };
        export default () => <><Box dir="lib" /><Box dir="ui" /></>;`;
      const paths = await collectPaths({ ...files, "pages/index.tsx": page });
      assertEquals(paths, ["lib/a.ts", "lib/b.ts", "pages/index.tsx", "ui/a.ts"], page);
    }
  });

  it("reads each name that a call chooses", async () => {
    const files = Object.fromEntries(
      ["lib", "ui"].flatMap((dir) => ["a", "b", "c"].map((name) => [`${dir}/${name}.ts`, ""])),
    );
    const box = "const Box = ({ dir, file }) => file ? " +
      "<script src={`/_vf_modules/${dir}/${file}.js`} /> : null;";
    const tabs = (used: string) =>
      `const Tabs = () => { const [tab, setTab] = useState("a");
      return <p onClick={() => setTab("b")}>${used}</p>; };`;
    for (
      const [code, used, names] of [
        [box, `<Box dir="lib" file={other ? "a" : "b"} />`, "ab"],
        [box, `<Box dir="lib" file={other && "a"} />`, "a"],
        [box, `<Box dir="lib" file={other ? "a" : null} />`, "a"],
        [`${box} ${tabs('<Box dir="lib" file={tab} />')}`, "<Tabs />", "ab"],
        [`${box} const NAMES = { x: "a", y: "b" };`, `<Box dir="lib" file={NAMES[other]} />`, "ab"],
        [
          `const NAMES = { x: "a", y: "b", z: "c" }; const Box = ({ dir, id }) =>
            <script src={\`/_vf_modules/\${dir}/\${NAMES[id]}.js\`} />;`,
          `<Box dir="lib" id="y" />`,
          "b",
        ],
        [box.replace("${file}", "${file.toLowerCase()}"), `<Box dir="lib" file="A" />`, "a"],
        [box, `<Box dir={other ? "lib" : "ui"} file={other ? "a" : "b"} />`, ""],
      ] as const
    ) {
      for (
        const [second, more] of [["", []], [`<Box dir="ui" file="c" id="z" />`, [
          "ui/c.ts",
        ]]] as const
      ) {
        const page = `import { useState } from "react"; const other = globalThis.other;
          ${code} export default () => <p>${used}${second}</p>;`;
        const paths = await collectPaths({ ...files, "pages/index.tsx": page });
        assertEquals(
          paths.filter((path) => path !== "pages/index.tsx"),
          [...[...names].map((name) => `lib/${name}.ts`), ...more],
          code + used + second,
        );
      }
    }
  });

  it("reads some folders only where an address names them", async () => {
    const url = "const url = (dir, name) => `/_vf_modules/${dir}/${name}.js`;";
    const load = (address: string) => `await fetch(${address});`;
    const pages: Record<string, (code: string, address: string) => string> = {
      "pages/index.tsx": (code, address) =>
        `${code} export default () => <button onClick={async () => { ${load(address)} }} />;`,
      "app/page.tsx": (code, address) =>
        `${code} export default async () => { ${load(address)} return null; };`,
    };
    for (const [page, write] of Object.entries(pages)) {
      for (const folder of ["server", "src/server", "middleware", "_private", "widgets"]) {
        const collect = async (code: string, address: string) => {
          const paths = await collectPaths(
            {
              [`${folder}/a.ts`]: "",
              [page]: `import { useId } from "react"; export const id = useId;
                const key = globalThis.key; ${write(code, address)}`,
            },
            {},
            page.startsWith("app"),
          );
          return paths.includes(`${folder}/a.ts`);
        };
        const isOpen = folder === "widgets";
        const dir = `const DIR = "${folder}"; globalThis.use(DIR);`;
        assertEquals(await collect("", `\`/_vf_modules/${folder}/\${key}.js\``), true, folder);
        assertEquals(await collect(dir, "`/_vf_modules/${DIR}/${key}.js`"), isOpen, folder);
        const isPassed = isOpen && page.startsWith("pages");
        assertEquals(await collect(url, `url("${folder}", key)`), false, folder);
        assertEquals(await collect(url, `url("${folder}", "a")`), isPassed, folder);
      }
    }
  });

  it("follows script texts that a page imports", async () => {
    const element = (name: string) =>
      `export default () => <script type="module">{${name}}</script>;`;
    const metadata = `export const metadata = { scripts: SCRIPTS };
      export default () => null;`;
    const text = `import "@/lib/start.js";`;
    const list = `[{ type: "module", content: '${text}' }]`;
    for (
      const [page, files, isListed] of [
        [`import { text } from "../lib/text"; ${element("text")}`, {
          "lib/text.ts": `export const text = '${text}';`,
        }, true],
        [`import { text } from "../lib"; const shown = text; ${element("shown")}`, {
          "lib/index.ts": `export { text } from "./text";`,
          "lib/text.ts":
            `import { a } from "./a"; export const text = "<script>" + a + "</script>";`,
          "lib/a.ts": `export const a = '${text}';`,
        }, true],
        [`import { text } from "../lib/text"; ${element("text")}`, {
          "lib/text.ts": `import { base } from "./a"; export const text = base;`,
          "lib/a.ts": `export const base = '${text}';`,
        }, true],
        [`import { text } from "@/lib/text"; ${element("text")}`, {
          "deno.json": JSON.stringify({ imports: { "@/lib/text": "/_vf_modules/lib/alias.js" } }),
          "lib/alias.ts": `export const text = "";`,
          "lib/text.ts": `export const text = '${text}';`,
        }, true],
        [`import scripts from "../lib/text"; ${metadata.replace("SCRIPTS", "scripts")}`, {
          "lib/text.ts": `export default ${list};`,
        }, true],
        [`import scripts from "../lib/text.json"; ${metadata.replace("SCRIPTS", "scripts")}`, {
          "lib/text.json": JSON.stringify([{ content: `import('@/lib/start.js')` }]),
        }, true],
        [
          `import { text } from "../lib/text";
            export const getServerData = () => ({ props: { start: text } });
            export default ({ start }) => <script type="module">{start}</script>;`,
          { "lib/text.ts": `export const text = '${text}';` },
          false,
        ],
        [
          `import { text } from "../lib/text";
            export const getServerData = () => ({ props: { id: "a", shown: text } });
            export default ({ id, shown }) => <p title={shown}><script>{id}</script></p>;`,
          { "lib/text.ts": `export const text = '${text}';` },
          false,
        ],
        [`import { id } from "../lib/text"; ${element("id")}`, {
          "lib/text.ts": `import { help } from "./a"; export const id = "a";
            export const shown = '${text}' + help;`,
          "lib/a.ts": `export const help = '${text}';`,
        }, false],
        [
          `import { config } from "../lib/text"; ${
            element("`window.config = ${globalThis.id}`")
          } export const shown = config;`,
          {
            "lib/text.ts": `export const config = '${text}';`,
          },
          false,
        ],
        [`import scripts from "../lib/text.json"; ${metadata.replace("SCRIPTS", "scripts")}`, {
          "lib/text.json": JSON.stringify([{ content: "", help: text }]),
        }, false],
        [`import { text } from "../lib/text"; export default () => <pre>{text}</pre>;`, {
          "lib/text.ts": `export const text = '${text}';`,
        }, false],
        [
          `import { text } from "../lib/text"; import { name } from "../lib/a"; ${
            element("name")
          } export const shown = text;`,
          {
            "lib/text.ts": `export const text = '${text}';`,
            "lib/a.ts": `export const name = "";`,
          },
          false,
        ],
      ] as const
    ) {
      const paths = await collectPaths({
        ...files,
        "pages/index.tsx": page,
        "lib/start.ts": `export {};`,
      });
      assertEquals(paths.includes("lib/start.ts"), isListed, page);
    }
  });

  it("follows import paths that start with an alias", async () => {
    assertEquals(
      await collectPaths({
        "deno.json": JSON.stringify({ imports: { "#widgets/": "/_vf_modules/widgets/" } }),
        "pages/index.tsx": `const NAMES = ["#widgets/tabs/main", "widgets/other", "#x/other"];
          export default () => <p onClick={() => NAMES.map((name) => import(name))} />;`,
        "widgets/tabs/main.ts": `export {};`,
        "widgets/other.ts": `export {};`,
      }),
      ["pages/index.tsx", "widgets/tabs/main.ts"],
    );
  });

  it("follows script texts through several constants", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx": `const start = globalThis.x ? 'import "@/lib/a.js";' : "";
          export const first = start; export const second = first;
          export const shown = 'import "@/lib/b.js";';
          export default () => <script type="module">{second}</script>;`,
        "lib/a.ts": `export {};`,
        "lib/b.ts": `export {};`,
      }),
      ["lib/a.ts", "pages/index.tsx"],
    );
  });

  it("ends for script texts that import each other", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx": `import { x } from "../lib/a";
          export default () => <script type="module">{x}</script>;`,
        "lib/a.ts": `import { y } from "./b"; export const x = y.k;`,
        "lib/b.ts": `import { x } from "./a"; export const y = x.k;`,
      }),
      ["lib/a.ts", "lib/b.ts", "pages/index.tsx"],
    );
  });

  it("lists the other files when the browser cannot load a page", async () => {
    const loader = `export async function getServerData() { return { props: { a } }; }
      export default () => null;`;
    for (
      const [name, code] of Object.entries({
        "default value": `const { a = 1 } = globalThis.settings; ${loader}`,
        "computed key": `const { ["b"]: a } = globalThis.settings; ${loader}`,
        "array": `const [a = 1] = globalThis.settings; ${loader}`,
        "long chain": `const a = x${".y()".repeat(20_000)}; ${loader}`,
        "deep nesting": `export const a = ${"[".repeat(3_000)}${"]".repeat(3_000)}; ${loader}`,
      })
    ) {
      for (const rsc of [false, true]) {
        const { paths, complete } = await collect(
          {
            [rsc ? "app/page.tsx" : "pages/index.tsx"]: code,
            "pages/other.tsx": `import "../lib/a"; export default () => null;`,
            "lib/a.ts": `export {};`,
          },
          {},
          rsc,
        );
        assertEquals([paths.has("lib/a.ts"), complete], [true, true], `${name}, ${rsc}`);
      }
    }
  });

  it("finds server helpers by the name that code imports", async () => {
    for (const ext of ["mts", "cts", "cjs"]) {
      for (
        const [specifier, helper] of [
          ["../server/shell", `server/shell.${ext}`],
          ["../server/shell.js", `server/shell.${ext}`],
          ["../server", `server/index.${ext}`],
          ["../server/", `server/index.${ext}`],
        ] as const
      ) {
        const code = ext === "cjs"
          ? `exports.Shell = require("../ui/Counter").Counter;`
          : `import { Counter } from "../ui/Counter"; export const Shell = Counter;`;
        assertEquals(
          await collectPaths(
            {
              "app/page.tsx":
                `import { Shell } from "${specifier}"; export default () => <Shell />;`,
              [helper]: code,
              "ui/Counter.tsx": `"use client"; export const Counter = () => null;`,
            },
            {},
            true,
          ),
          ["ui/Counter.tsx"],
          `${specifier} -> ${helper}`,
        );
      }
    }
  });

  it("follows module addresses in imported JSON files", async () => {
    const files = {
      "data/scripts.json":
        `[{"type":"module","src":"/_vf_modules/lib/start.js?v=1"},"\\/_vf_modules\\/lib\\/more.js"]`,
      "data/unused.json": `["/_vf_modules/lib/unused.js"]`,
      "lib/start.ts": `import "./dep";`,
      "lib/dep.ts": `export {};`,
      "lib/more.ts": `export {};`,
      "lib/unused.ts": `export {};`,
    };
    const page = `import scripts from "../data/scripts.json" with { type: "json" };
      export const generateMetadata = () => ({ scripts }); export default () => null;`;
    const listed = ["lib/dep.ts", "lib/more.ts", "lib/start.ts"];
    assertEquals(await collectPaths({ ...files, "app/page.tsx": page }, {}, true), listed);
    assertEquals(
      await collectPaths({ ...files, "pages/index.tsx": page }),
      ["data/scripts.json", ...listed, "pages/index.tsx"],
    );
  });

  it("follows CommonJS imports in server code only", async () => {
    const files = {
      "server/helper.js": `const { Chart } = require("../ui/Chart"); module.exports = { Chart };`,
      "ui/Chart.tsx": `"use client"; export const Chart = () => null;`,
    };
    const page = `import { Chart } from "../server/helper"; export default () => <Chart />;`;
    assertEquals(await collectPaths({ ...files, "app/page.tsx": page }, {}, true), [
      "ui/Chart.tsx",
    ]);
    assertEquals(
      await collectPaths({
        ...files,
        "pages/index.tsx": `export default () => <pre>{'require("../ui/Chart")'}</pre>;`,
      }),
      ["pages/index.tsx"],
    );
  });

  it("follows inline scripts in page metadata", async () => {
    const script = `{ type: "module", content: 'const a = [1]; import "@/lib/start.js";' }`;
    const text = `'import "@/lib/start.js"'`;
    for (
      const [code, listed] of [
        [`export default () => ({ html: "", frontmatter: { scripts: [${script}] } });`, true],
        [`export const metadata = { "scripts": [{ src: "/a.js" }, ${script}] };`, true],
        [`const scripts = [${script}]; export const metadata = { scripts };`, true],
        [`export const metadata = { scripts: x ? [${script}] : [] };`, true],
        [`const scripts = []; scripts.push(${script}); export const metadata = { scripts };`, true],
        ...[
          `content: x ? ${text} : ""`,
          `content: ["const a = 1", ${text}].join(";")`,
          "content: String.raw`import '@/lib/start.js'`",
          `content: x + ${text}`,
          `content: wrap(${text})`,
        ].map((content) =>
          [`export const metadata = { scripts: [{ type: "module", ${content} }] };`, true] as const
        ),
        [`const s = {}; s.content = ${text}; export const metadata = { scripts: [s] };`, true],
        [`const start = ${text}; export const metadata = { scripts: [{ content: start }] };`, true],
        [`const el = document.createElement("script"); el.textContent = ${text};`, true],
        [`export const example = ${script};`, false],
        [
          `const sample = ${text}; export const metadata = { scripts: [{ content: "" }], sample };`,
          false,
        ],
        [`export const scripts = [{ content: "sample" }]; export const sample = ${text};`, false],
        [`export const scripts = ["import '@/lib/start.js'"];`, false],
      ] as const
    ) {
      const paths = await collectPaths({ "pages/index.ts": code, "lib/start.ts": `export {};` });
      assertEquals([code, paths.includes("lib/start.ts")], [code, listed]);
    }
  });

  it("follows addresses that start with a stored value", async () => {
    const files = {
      "lib/a.ts": `export {};`,
      "lib/b.ts": `export {};`,
      "lib/deep/c.ts": `export {};`,
      "data/d.ts": `export {};`,
      "pages/api/load.ts": `export {};`,
    };
    const lib = ["lib/a.ts", "lib/b.ts"];
    const root = `const root = "/_vf_modules"; `;
    const base = `const base = "/_vf_modules/"; `;
    for (
      const [code, listed, isOpen] of [
        [`${root}export default ({ a }) => a(root) + root + "/lib/a.js";`, ["lib/a.ts"], true],
        [root + "export default ({ a }) => a(root) + `${root}/lib/a.js?v=1`;", ["lib/a.ts"], true],
        [
          `${root}export default ({ a }) => a(root) + root + "/lib/" + a + ".js";`,
          lib.slice(0, 2),
          true,
        ],
        [`${base}export default ({ a }) => a(base) + base + "lib/a.js";`, ["lib/a.ts"], true],
        [`const lib = "/_vf_modules/lib/"; export default ({ a }) => a(lib) + lib + a;`, lib, true],
        [`${root}export default ({ a }) => a(root) + root + "/" + a;`, [], true],
        [`${root}export default ({ a }) => a(root) + root + "/pages/api/load.js";`, [], true],
        ["export default ({ path }) => `/_vf_modules${path}`;", [], true],
        [`export default () => "Files under /_vf_modules are modules";`, [], false],
      ] as const
    ) {
      const project = { ...files, "pages/index.ts": code };
      const paths = (await collectPaths(project)).filter((path) => path !== "pages/index.ts");
      const isOpenFound = await hasLooseFiles(project, "addresses");
      assertEquals([code, paths, isOpenFound], [code, [...listed], isOpen]);
    }
  });

  it("follows paths in import.meta.resolve", async () => {
    const files = {
      "lib/worker.ts": `import "./h";`,
      "lib/h.ts": `export {};`,
      "lib/db.ts": `export {};`,
      "workers/a.ts": `export {};`,
    };
    const worker = ["lib/h.ts", "lib/worker.ts"];
    for (
      const [call, listed, isOpen] of [
        [`import.meta.resolve("@/lib/worker.js")`, worker, false],
        [`import.meta.resolve("../lib/worker.js")`, worker, false],
        [`import.meta.resolve?.("@/lib/worker.js", x)`, worker, false],
        ["import.meta.resolve(`@/lib/worker.js`)", worker, false],
        [`import.meta.resolve("@/workers/" + x)`, ["workers/a.ts"], false],
        ["import.meta.resolve(`@/workers/${x}.js`)", ["workers/a.ts"], false],
        [`import.meta.resolve(x)`, [], true],
        [`import.meta.resolve("react")`, [], false],
        [`import.meta.resolve("https://example.com/lib/worker.js")`, [], false],
        [`import.meta.resolve("https://example.com/lib/" + x)`, [], false],
        [`import("https://example.com/lib/" + x)`, [], false],
        [`import.meta.env`, [], false],
      ] as const
    ) {
      const page = `export default (x) => ${call};`;
      const project = { ...files, "pages/index.tsx": page };
      assertEquals(
        [call, await collectPaths(project), await hasLooseFiles(project, "imports")],
        [call, [...listed, "pages/index.tsx"].sort(), isOpen],
      );
    }
  });

  it("finds the scripts that Markdown files add to the head", async () => {
    const files = {
      "lib/a.ts": `import "./b";`,
      "lib/b.ts": `export {};`,
      "lib/c.ts": `export {};`,
      "lib/db.ts": `export {};`,
    };
    const scripts = [
      `scripts:`,
      `  - src: /_vf_modules/lib/a.js`,
      `    type: module`,
      `  - content: import "@/lib/c.js";`,
      `    type: module`,
    ];
    const about = `about: /_vf_modules/lib/db.js`;
    const nested = [`metadata:`, ...scripts.map((line) => `  ${line}`)];
    for (const path of ["pages/index.md", "pages/index.mdx", "pages/layout.mdx", "app/page.md"]) {
      for (const lines of [scripts, nested]) {
        const source = [`---`, about, ...lines, `---`, `# Title`].join("\n");
        for (const rscEnabled of [true, false]) {
          const listed = await collectPaths({ ...files, [path]: source }, {}, rscEnabled);
          assertEquals([path, listed.filter((file) => file.startsWith("lib/"))], [
            path,
            ["lib/a.ts", "lib/b.ts", "lib/c.ts"],
          ]);
        }
      }
    }
  });

  it("follows `@/` imports to their own path as well as to an alias", async () => {
    const config = {
      resolve: {
        importMap: { imports: { "@/lib/a": "/_vf_modules/lib/b.js" } },
      },
    } as VeryfrontConfig;
    const files = {
      "pages/index.tsx": `import "@/lib/a"; export default (x) => import(\`@/widgets/\${x}.js\`);`,
      "lib/a.ts": `export {};`,
      "lib/b.ts": `export {};`,
      "lib/c.ts": `export {};`,
      "widgets/w.ts": `export {};`,
    };
    assertEquals(await collectPaths(files, config), [
      "lib/a.ts",
      "lib/b.ts",
      "pages/index.tsx",
      "widgets/w.ts",
    ]);
  });

  it("finds the files of App Router pages with other names", async () => {
    const page = (name: string) =>
      `import C from "@/components/${name}"; import { n } from "@/lib/server"; export default () => [C, n];`;
    const component = `"use client"; import { h } from "../lib/h"; export default () => h;`;
    const files: Record<string, string> = {
      "app/index.tsx": page("Home"),
      "app/about.tsx": page("About"),
      "app/docs/index.jsx": page("Docs"),
      "app/team.js": page("Team"),
      "app/(shop)/sale.tsx": page("Unused"),
      "app/_parts/part.tsx": page("Unused"),
      "app/about.test.tsx": page("Unused"),
      "app/feed/route.ts": page("Unused"),
      "app/helper.ts": `export const secret = 1;`,
      "lib/server.ts": `export const n = 1;`,
      "lib/h.ts": `export const h = 1;`,
    };
    const names = ["About", "Docs", "Home", "Team"];
    for (const name of [...names, "Unused"]) files[`components/${name}.tsx`] = component;
    const components = names.map((name) => `components/${name}.tsx`);

    for (const rscEnabled of [true, false]) {
      assertEquals(await collectPaths(files, {}, rscEnabled), [...components, "lib/h.ts"]);
    }
  });

  it("tells pages of both routers and other files in the app directory apart", async () => {
    const code = `import { h } from "@/lib/h"; export default () => h;`;
    const files = {
      "app/page.tsx": `import "@/lib/page"; export default () => null;`,
      "app/open.tsx": `"use client"; ${code}`,
      "app/named.client.tsx": code,
      "app/mail/Welcome.tsx": `import "@/lib/server"; export default () => null;`,
      "lib/h.ts": `export const h = 1;`,
      "lib/page.ts": `export {};`,
      "lib/server.ts": `export {};`,
    };
    const client = ["app/named.client.tsx", "app/open.tsx"];
    assertEquals(await collectPaths(files, {}, true), [...client, "lib/h.ts"]);
    assertEquals(await collectPaths(files, {}, false), [
      ...client,
      "app/page.tsx",
      "lib/h.ts",
      "lib/page.ts",
    ]);

    const directories = { app: "src", pages: "src/pages" };
    for (const rscEnabled of [true, false]) {
      assertEquals(
        await collectPaths(
          { "src/pages/about.tsx": code, "src/about.tsx": code, "lib/h.ts": files["lib/h.ts"] },
          { directories },
          rscEnabled,
        ),
        rscEnabled ? [] : ["lib/h.ts", "src/pages/about.tsx"],
      );
    }
    const page = {
      "src/app/about.tsx": code,
      "src/app/helper.ts": `import "@/lib/server"; export default 1;`,
      "lib/h.ts": files["lib/h.ts"],
      "lib/server.ts": files["lib/server.ts"],
    };
    for (const directories of [{ app: "src", pages: "src" }, { app: "src/app", pages: "src" }]) {
      for (const router of ["pages", "app", undefined] as const) {
        const list = (rscEnabled: boolean) =>
          collectPaths(page, { directories, router }, rscEnabled);
        assertEquals(await list(true), []);
        assertEquals(
          await list(false),
          router === "pages" ? ["lib/h.ts", "src/app/about.tsx"] : [],
        );
      }
    }
  });

  it("leaves out files that import server-only", async () => {
    const files = {
      "pages/index.tsx": `import { a } from "../lib/a"; import { b } from "../lib/b";
        export default () => <script src="/_vf_modules/lib/c.js">{a}{b}</script>;`,
      "lib/a.ts": `import "server-only"; import { d } from "./d"; export const a = d;`,
      "lib/b.ts": `export const b = "server-only";`,
      "lib/c.ts": `import "npm:server-only@0.0.1"; export {};`,
      "lib/d.ts": `export const d = 1;`,
    };
    assertEquals(await collectPaths(files), ["lib/b.ts", "pages/index.tsx"]);
  });

  it("completes no address with a folder that a call changes", async () => {
    const collect = async (change: string) => {
      const page = `const name = globalThis.name, other = globalThis.other;
        const P = { dir: "lib" }; const L = ["lib"]; ${change}
        export default () => <><script src={"/_vf_modules/" + P.dir + "/" + name + ".js"} />
          <script src={"/_vf_modules/" + L[0] + "/" + name + ".js"} /></>;`;
      const files = { "pages/index.tsx": page, "lib/a.ts": `export {};` };
      return (await collectPaths(files)).includes("lib/a.ts");
    };
    const list = `L.push(other);`;
    for (
      const change of [
        `Object.defineProperty(P, "dir", { value: other });`,
        `Object.defineProperties(P, { dir: { value: other } });`,
        `Object.setPrototypeOf(P, other);`,
        `Reflect.set(P, "dir", other);`,
        `Reflect.defineProperty(P, "dir", { value: other });`,
        `P.__defineGetter__("dir", () => other);`,
        `const patch = Object.assign; patch(P, { dir: other });`,
        `const { assign: patch } = Object; patch(P, { dir: other });`,
        `Object.assign.call(null, P, { dir: other });`,
        `Object.assign.apply(null, [P, { dir: other }]);`,
      ]
    ) assertEquals(await collect(list + change), false, change);
    const object = `P.dir = other;`;
    for (
      const change of [
        `Array.prototype.unshift.call(L, other);`,
        `Array.prototype.unshift.apply(L, [other]);`,
        `L[other](other);`,
      ]
    ) assertEquals(await collect(object + change), false, change);
    for (const change of ["", object, list, `other.call(P, L); new Map().set("dir", P);`]) {
      assertEquals(await collect(change), true, change);
    }
  });

  it("lists no server files for module addresses that code completes", async () => {
    const files = [
      "agents/a.ts",
      "tools/a.ts",
      "tasks/a.ts",
      "workflows/a.ts",
      "pages/api/a.ts",
      "app/api/a.ts",
      "app/feed/route.ts",
      "middleware.ts",
      ".hidden/a.ts",
      "lib/.a.ts",
    ];
    const elements = files.map((path) => {
      const [, folder, name] = /^(.*\/)?([^/]+)\.ts$/.exec(path)!;
      return `<script src={"/_vf_modules/${folder ?? ""}${name![0]}" + name + ".js"} />`;
    });
    assertEquals(
      await collectPaths({
        ...Object.fromEntries(files.map((path) => [path, "export {};"])),
        "pages/index.tsx": `export default ({ name }) => <main>${elements.join("")}</main>;`,
      }),
      ["pages/index.tsx"],
    );
  });

  it("resolves script elements with the import map of the page", async () => {
    // It holds `@/`, but no aliases or scopes of the project.
    const map = "/_vf_modules/widgets/Map.js";
    const importMap = {
      imports: { widget: map, "ui/": "/_vf_modules/widgets/", "@/": "/_vf_modules/other/" },
      scopes: { "/": { scoped: map }, "/_vf_modules/pages/": { scoped: map } },
    };
    const config = { resolve: { importMap } } as VeryfrontConfig;
    const script = (text: string) =>
      `export default () => <script type="module">{${JSON.stringify(text)}}</script>;`;
    for (
      const [page, listed] of [
        [`import "widget"; export default () => null;`, ["widgets/Map.ts"]],
        [`import "scoped"; export default () => null;`, []],
        [script(`import "@/widgets/Map.js"`), ["widgets/Map.ts"]],
        [script(`import "widget"`), []],
        [script(`import "scoped"`), []],
        [script(`import("ui/" + name)`), []],
      ] as const
    ) {
      const files = { "widgets/Map.ts": `export {};`, "pages/index.tsx": page };
      const expected = ["pages/index.tsx", ...listed].sort();
      assertEquals([page, await collectPaths(files, config)], [page, expected]);
      const denoConfig = { "deno.json": JSON.stringify(importMap) };
      assertEquals([page, await collectPaths({ ...files, ...denoConfig })], [page, expected]);
    }
  });

  it("follows imports in the text of script elements", async () => {
    const files = {
      "lib/start.ts": `export {};`,
      "lib/db.ts": `export const db = 1;`,
    };
    const script = `import("@/lib/start.js?v=1")`;
    for (
      const page of [
        `export default () => '<script type="module">${script}</script>';`,
        `export default () => "<script type='module'>import \\"@/lib/start.js\\"</script>";`,
        `export default () => <script type="module">{'${script}'}</script>;`,
        `export default () => '<script type="module">import /* start */ "@/lib/start.js"</script>';`,
        `export default () => '<script>import /* a */ ( /* b * c */ "@/lib/start.js")</script>';`,
        `export default () => \`<script type="module">import // start\n"@/lib/start.js"</script>\`;`,
      ]
    ) {
      const source =
        `import { db } from "@/lib/db"; export const getServerData = () => ({ props: { db } }); ${page}`;
      assertEquals(
        await collectPaths({ ...files, "pages/index.tsx": source }),
        ["lib/start.ts", "pages/index.tsx"],
      );
    }
  });

  it("reads imports only from code and script elements", async () => {
    const url =
      `import a from "https://esm.sh/@formkit/auto-animate@0.8.2/es2022/auto-animate.mjs?bundle&target=es2022";`;
    const files = { "lib/db.ts": `export const db = 1;`, "widgets/Chart.tsx": `export {};` };
    const script = `<script src="/theme.js" />`;
    for (
      const shell of [
        `${url} import { db } from "@/lib/db"; export const Shell = () => <p>{db}{a}${script}</p>;`,
        `const u = "https://a.b/${
          "c".repeat(80)
        }"; export const Shell = async () => <p>{(await import("@/lib/db")).db}{u}${script}</p>;`,
      ]
    ) {
      const paths = await collectPaths(
        {
          ...files,
          "app/page.tsx": `import { Shell } from "../server/Shell"; export default Shell;`,
          "server/Shell.tsx": shell,
        },
        {},
        true,
      );
      assertEquals(paths, []);
    }
    for (
      const text of [
        `<pre>{'import { db } from "@/lib/db";'}</pre>`,
        `<pre>import &#123; db &#125; from "@/lib/db";</pre>`,
        `<pre>{'new Worker(new URL(path, import.meta.url))'}</pre>`,
        `<pre>{'new Worker(new URL("../lib/db.ts", import.meta.url))'}</pre>`,
      ]
    ) {
      const page = `export default () => <main>${text}${script}</main>;`;
      const { paths } = await collect(
        { ...files, "pages/index.tsx": page },
        {},
        false,
        "addresses",
      );
      assertEquals([text, ...paths], [text, "pages/index.tsx"]);
    }
    const page =
      `${url} export default ({ p }) => <i onClick={() => import(\`../widgets/\${p}.js\`)}>{a}</i>;`;
    assertEquals(
      await collectPaths({ ...files, "pages/index.tsx": page }),
      ["pages/index.tsx", "widgets/Chart.tsx"],
    );
  });

  it("reads large pages quickly", async () => {
    const size = 400_000;
    const script = `<script src="/theme.js" />`;
    for (
      const text of [
        `"script",{`,
        `<script `,
        `from ${" ".repeat(size)}`,
        `import( ${" ".repeat(size)}`,
        `<script></script> from "@/lib/a" `,
        `/_vf_modules/`,
        `/_vf_modules/a/`,
        `/_vf_modules/a.js `,
        `/_vf_modules/a/" + b + "`,
        "/_vf_modules/a/${b}${c}",
        `new URL(`,
        `from /*`,
        `from /**/`,
        `//from\n`,
      ]
    ) {
      const content = JSON.stringify(text.repeat(Math.ceil(size / text.length)));
      const start = performance.now();
      const paths = await collectPaths({
        "pages/index.tsx": `export default () => <main title={${content}}>${script}</main>;`,
      });
      assertEquals(paths, ["pages/index.tsx"]);
      const seconds = (performance.now() - start) / 1000;
      assertEquals([text.trim(), seconds < 5 ? "fast" : seconds], [text.trim(), "fast"]);
    }
  });

  it("reads scripts with many open quotes quickly", async () => {
    for (const quote of [`\\"`, `\\'`, `"\\'`]) {
      const text = quote.repeat(200_000);
      const start = performance.now();
      const paths = await collectPaths({
        "pages/index.ts":
          `export const metadata = { scripts: [{ content: String.raw\`${text}\` }] };`,
      });
      assertEquals(paths, ["pages/index.ts"]);
      const seconds = (performance.now() - start) / 1000;
      assertEquals([quote, seconds < 5 ? "fast" : seconds], [quote, "fast"]);
    }
  });

  it("reads long and repeated import paths quickly", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import "@/${"a/".repeat(200_000)}b"; export default () => null;`,
      "pages/list.tsx": "export const load = (p) => [" +
        "import(`../data/${p}`),".repeat(10_000) + "]; export default () => null;",
    };
    const data = Array.from({ length: 2_000 }, (_, index) => `data/${index}.ts`);
    for (const path of data) files[path] = "export default 1;";
    const start = performance.now();
    const paths = await collectPaths(files, {
      resolve: { importMap: { imports: { "@/": "./" } } },
    });
    const seconds = (performance.now() - start) / 1000;
    assertEquals(paths, [...data, "pages/index.tsx", "pages/list.tsx"].sort());
    assertEquals(seconds < 5 ? "fast" : seconds, "fast");
  });

  it("reads exported layouts with the page format's fence rules", async () => {
    for (const root of ["pages/index", "app/page"]) {
      for (const [extension, listed] of [["md", true], ["mdx", false]] as const) {
        const path = `${root}.${extension}`;
        const paths = await collectPaths({
          [path]: '<pre>\n```\n</pre>\n\nexport const layout = "Docs";\n',
          "layouts/Docs.tsx": 'import "../lib/layout-client.ts"; export default () => null;',
          "lib/layout-client.ts": "export {};",
        });
        assertEquals([path, paths.includes("layouts/Docs.tsx")], [path, listed]);
        assertEquals([path, paths.includes("lib/layout-client.ts")], [path, listed]);
      }
    }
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
    for (
      const [name, file] of [
        ["ui/b", "ui/b.tsx"],
        ["ui/b/", "ui/b/index.ts"],
        ["ui/b//", "ui/b/index.ts"],
        ["ui/b/.", "ui/b/index.ts"],
      ] as const
    ) {
      assertEquals(
        await collectPaths({ ...files, "pages/index.tsx": `import "../${name}";` }),
        ["pages/index.tsx", file],
      );
    }
  });

  it("finds the file that the module server sends for an address", async () => {
    const empty = "export {};";
    const { findFile } = await collect({
      "lib/value.ts": empty,
      "lib/value.js": empty,
      "lib/only.js": empty,
      "pages/index.tsx": "export default () => null;",
    });
    for (
      const [address, file] of [
        ["lib/value.js", "lib/value.ts"],
        ["lib/value.js.js", "lib/value.js"],
        ["lib/value.ts", "lib/value.ts"],
        ["lib/value", "lib/value.ts"],
        ["lib/only.js", "lib/only.js"],
        ["lib/missing.js", undefined],
      ]
    ) assertEquals(findFile(`/_vf_modules/${address}`), file, address);
  });

  it("collects the same files without what lists of single pages need", async () => {
    const files = {
      "pages/index.tsx": `import { load } from "../lib/load.ts";
        export default () => <script type="module" src="/_vf_modules/lib/named.js" onLoad={load} />;`,
      "lib/load.ts": `export const load = (name) => import("../views/" + name);`,
      "lib/named.ts": `export {};`,
      "lib/other.ts": `export {};`,
      "views/first.tsx": `export default () => null;`,
    };
    const full = await collect(files);
    const plain = await collect(files, undefined, false, undefined, false);
    assertEquals(plain.paths, full.paths);
    assertEquals([plain.loose, plain.complete], [full.loose, full.complete]);
    assertEquals([plain.links.server.size, plain.links.browser.size], [0, 0]);
    assertEquals([full.addressed.size > 0, plain.addressed.size], [true, 0]);
    const open = { ...files, "lib/load.ts": `export const load = (name) => import(name);` };
    assertEquals((await collect(open)).addressed.size > 1, true);
    assertEquals((await collect(open, undefined, false, undefined, false)).addressed.size, 0);
    const onServer = {
      "app/page.tsx":
        `export default async ({ k }) => [(await import("../views/" + k)).default, await import(k)];`,
      "views/first.tsx": `export default () => null;`,
    };
    for (const withPageFiles of [true, false]) {
      const { links } = await collect(onServer, undefined, true, undefined, withPageFiles);
      assertEquals([links.server.size > 0, links.open.size], [
        withPageFiles,
        withPageFiles ? 1 : 0,
      ]);
    }
    assertEquals(plain.findFile("/_vf_modules/lib/named.js"), undefined);
  });

  it("links server code to what its computed imports can load", async () => {
    const island = `"use client"; export default () => null;`;
    const page = (name: string) =>
      `export default async function Page({ kind }) { return (await import(${name})).default; }`;
    const { links, addressed } = await collect(
      {
        "app/fixed/page.tsx": page('"../../views/" + kind + ".tsx"'),
        "app/same/page.tsx": page('"../../views/" + kind + ".tsx"'),
        "app/any/page.tsx": page("kind"),
        "views/first.tsx": `import "../ui/Island.tsx"; export default () => null;`,
        "views/second.tsx": `export default () => null;`,
        "ui/Island.tsx": island,
      },
      {} as VeryfrontConfig,
      true,
    );
    const views = ["views/first.tsx", "views/second.tsx"];
    for (const page of ["app/fixed/page.tsx", "app/same/page.tsx"]) {
      assertEquals(links.server.get(page)?.flatMap((link) => links.server.get(link)), views);
    }
    assertEquals(links.server.get("views/first.tsx"), ["ui/Island.tsx"]);
    assertEquals([...links.open], ["app/any/page.tsx"]);
    assertEquals([...addressed], []);
  });

  it("lists what computed imports in browser code can name by its address", async () => {
    const files = {
      "pages/index.tsx":
        `const pick = (name) => import("../views/" + name + ".tsx"); export default () => pick("a");`,
      "pages/other.tsx": `import "../ui/Card.tsx"; export default () => null;`,
      "views/first.tsx": `import "../ui/Inner.tsx"; export default () => null;`,
      "ui/Inner.tsx": `export default () => null;`,
      "ui/Card.tsx": `export default () => null;`,
    };
    assertEquals([...(await collect(files)).addressed], ["views/first.tsx"]);
    const open = { ...files, "ui/Card.tsx": `export const open = (name) => import(name);` };
    const { addressed, paths } = await collect(open);
    assertEquals(addressed, new Set(paths));
  });

  it("tells whether a computed import can name other files", async () => {
    for (
      const [expression, expected] of [
        ["import(path)", true],
        ["import(`../${path}/Chart.js`)", true],
        ["import(`../widgets/${path}.js`)", false],
        ['import("../wid" + "gets/" + path)', false],
        ["import(`../${path}.js`)", true],
        ['console.log("a", import.meta.url)', false],
        ["console.log(import.meta.url)", false],
        ["new Worker(new URL(path, import.meta.url))", true],
        ['import("../widgets/Chart")', false],
        ["import(`https://a.b/${path}`)", false],
        ["import(`some-package/${path}`)", false],
      ] as const
    ) {
      const project = {
        "pages/index.tsx": `export default ({ path }) => <i onClick={() => ${expression}} />;`,
        "widgets/Chart.tsx": `export default () => null;`,
      };
      for (const looseFilesFor of ["imports", "addresses", undefined] as const) {
        assertEquals(
          [expression, looseFilesFor, await hasLooseFiles(project, looseFilesFor)],
          [expression, looseFilesFor, expected && looseFilesFor !== undefined],
        );
      }
    }
  });

  it("ignores computed imports in code that only the server runs", async () => {
    const project = {
      "pages/index.tsx":
        `export const getServerData = ({ path }) => import(path); export default () => null;`,
      "pages/api/load.ts": `export const GET = ({ path }) => import(path);`,
      "tools/find.ts": `export default (path) => import(path);`,
    };
    assertEquals(await hasLooseFiles(project, "addresses"), false);
  });

  describe("loose files", () => {
    const collectForPreview = (files: Record<string, string>, config?: VeryfrontConfig) =>
      collect(files, config, false, "imports");
    const listForPreview = async (...args: Parameters<typeof collectForPreview>) =>
      [...(await collectForPreview(...args)).paths].sort();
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
        `import { stats } from "../lib/stats"; import labels from "./labels.json";`,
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
      const modules = await collectForPreview(project);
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
        assertEquals(await listForPreview({ ...project, "pages/index.tsx": page }), listed);
      });
    }

    it("lists only named files when every import names a folder or another site", async () => {
      for (
        const expression of ["import(`../widgets/s${path}.js`)", "import(`https://a.b/${path}`)"]
      ) {
        const page = project["pages/index.tsx"].replace("import(path)", expression);
        const { paths, loose } = await collectForPreview({ ...project, "pages/index.tsx": page });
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
      assertEquals(await listForPreview(files), ["components/w/x.tsx", "pages/index.tsx"]);
    });

    it("lists no loose files that only a server can run", async () => {
      const paths = await listForPreview({
        ...project,
        "scripts/seed.ts":
          `import fs from "node:fs"; import { rows } from "../lib/rows"; fs(rows);`,
        "lib/rows.ts": `export const rows = [];`,
        "lib/marked.ts": `import "server-only"; export const value = 1;`,
        "server/a.ts": `import "../lib/used"; export {};`,
        "lib/used.ts": `export {};`,
        "widgets/icon.tsx": `export default () => null;`,
        "app/icon.tsx": `import "../lib/draw"; export default () => null;`,
        "lib/draw.ts": `export {};`,
      });
      assertEquals(paths, [...listed, "widgets/icon.tsx"].sort());
    });

    it("finds names of a fixed folder in the other folders that a lookup searches", async () => {
      const files = {
        "pages/index.tsx":
          "export default ({ n }) => <i onClick={() => import(`../widgets/${n}.js`)} />;",
        "widgets/A.ts": `export {};`,
        "components/widgets/B.ts": `import "../../ui/dep";`,
        "components/widgets/db.ts": `export {};`,
        "ui/dep.ts": `export {};`,
        "ui/other.ts": `export {};`,
        "tools/find.ts": `import "../components/widgets/db"; export default 1;`,
      };
      assertEquals(await collectPaths(files), ["pages/index.tsx", "widgets/A.ts"]);
      assertEquals(
        await listForPreview(files),
        ["components/widgets/B.ts", "pages/index.tsx", "ui/dep.ts", "widgets/A.ts"],
      );
      // Each loose file can name more of them, and the address decides what its imports name.
      const more = {
        ...files,
        "components/widgets/B.ts":
          'import "../shared"; export default (n) => import(`/_vf_modules/extras/${n}.js`);',
        "shared.ts": `export {};`,
        "components/shared.ts": `export {};`,
        "components/extras/C.ts": `export {};`,
      };
      const found = await listForPreview(more);
      for (const path of ["shared.ts", "components/extras/C.ts"]) {
        assertEquals([path, found.includes(path)], [path, true]);
      }
      assertEquals(found.includes("components/widgets/db.ts"), false);
      const atRoot = {
        "pages/index.tsx":
          "export default ({ n }) => <i onClick={() => import(`../components/${n}.js`)} />;",
        "Button.ts": `export {};`,
        "rows.json": `{}`,
        "lib/components/rows.json": `{}`,
        "db.ts": `export {};`,
        "ui/other.ts": `export {};`,
        "tools/find.ts": `import "../db"; export default 1;`,
      };
      assertEquals(await listForPreview(atRoot), ["Button.ts", "pages/index.tsx"]);
      const opened = { ...files, "pages/any.tsx": `export default ({ p }) => import(p);` };
      assertEquals((await listForPreview(opened)).includes("components/widgets/B.ts"), true);
    });

    it("leaves out what a computed import shared with server code can load", async () => {
      const loader = { "lib/lazy.ts": `export const lazy = (path) => import(path);` };
      const element = "<i onClick={() => lazy(path)} />";
      const imported = `import { lazy } from "../lib/lazy";`;
      const load = `export const getServerData = () => lazy("./key.ts");`;
      for (
        const [files, rscEnabled, isListed] of [
          [
            { "pages/a.tsx": `${imported} ${load} export default ({ path }) => ${element};` },
            false,
            false,
          ],
          [
            {
              "pages/a.tsx":
                `const lazy = (path) => import(path); ${load} export default ({ path }) => ${element};`,
            },
            false,
            false,
          ],
          [
            {
              "pages/a.tsx":
                `${imported} import { a } from "../lib/a"; export const getServerData = () => a(); export default ({ path }) => ${element};`,
              "lib/a.ts": `export const a = () => 1;`,
            },
            false,
            true,
          ],
          [
            {
              "pages/a.tsx": `export default ({ path }) => <i onClick={() => import(path)} />;`,
              "pages/api/a.ts":
                `import { lazy } from "../../ui/lazy"; export default () => lazy("./key.ts");`,
              "ui/lazy.ts": `"use client"; export const lazy = (path) => import(path);`,
            },
            false,
            false,
          ],
          [
            {
              "app/page.tsx":
                `${imported} import B from "../ui/B"; lazy("./key.ts"); export default () => <B />;`,
              "ui/B.tsx": `"use client"; ${imported} export default ({ path }) => ${element};`,
            },
            true,
            false,
          ],
          [
            {
              "app/page.tsx": `import B from "../ui/B"; export default () => <B />;`,
              "ui/B.tsx": `"use client"; ${imported} export default ({ path }) => ${element};`,
            },
            true,
            true,
          ],
        ] as const
      ) {
        const project = { ...loader, ...files, "loose/file.ts": `export {};` };
        const { loose } = await collect(project, {}, rscEnabled, "imports");
        assertEquals([files, loose.has("loose/file.ts")], [files, isListed]);
      }
    });

    it("leaves out what unused server files import", async () => {
      const paths = await listForPreview({
        ...project,
        "lib/admin.ts": `import "server-only"; import { a } from "./a"; export default a;`,
        "lib/act.ts":
          `import { b } from "./b"; export const act = () => { "use server"; return b; };`,
        "lib/old.ts":
          `import { c } from "./c"; export const act = () => { "use strict"; "use server"; return c; };`,
        "lib/a.ts": `export const a = 1;`,
        "lib/b.ts": `export const b = 1;`,
        "lib/c.ts": `export const c = 1;`,
      });
      assertEquals(paths, listed);
    });

    it("leaves out loose files when aliases have too many matches", async () => {
      const code = Array.from({ length: 200 }, (_, index) => `import "p${index}";`).join("\n");
      for (const [count, isListed] of [[10, true], [900, false]] as const) {
        const aliases = Array(count).fill(`"p*":"npm:p*"`).join(",");
        const paths = await listForPreview({
          ...project,
          "deno.json": `{"imports":{${aliases}}}`,
          "pages/api/a.ts": code,
        });
        assertEquals([count, paths.includes("widgets/size.ts")], [count, isListed]);
      }
    });

    it("lists loose files next to server code that is easy to read", async () => {
      const aliases = `{"compilerOptions":{"paths":{"@/*":["./*"]}}}`;
      const harmless: Record<string, string>[] = [
        { "tools/find.ts": `import path from "path"; export default path;` },
        { "tools/find.ts": `import c from "crypto"; export default c;`, "lib/crypto.ts": `` },
        {
          "scripts/gen.ts":
            `import { dirname } from "node:path"; export default (n) => import(dirname(import.meta.url) + n);`,
        },
        { "tools/find.ts": `export default new URL("./rows.csv", import.meta.url);` },
        { "tools/find.ts": `export default "Tools require (a) approval, see createRequire";` },
        { "widgets/size.ts": `// import fs from "node:fs";\nexport const size = 1;` },
        { "tools/find.ts": `export default (db, name) => new db.Worker({ name });` },
        {
          "app/ui/Chart.test.tsx":
            `import Chart from "../../widgets/Chart"; Deno.test("getServerData", () => { Chart(1); });`,
        },
        {
          "widgets/Chart.test.tsx":
            `import Chart from "./Chart"; import { size } from "./size"; Deno.test("getServerData", () => { Chart(size); });`,
        },
        {
          "pages/work.tsx":
            `const files = ["../widgets/size.ts"]; export default () => <i onClick={() => new Worker("/w.js")}>{files}</i>;`,
        },
        {
          "tools/find.ts":
            `import { Worker } from "node:worker_threads"; const add = (a, b) => a + b; export default (n) => new Worker("./lib/w.ts", { workerData: add(n, 1) });`,
        },
        {
          "tools/find.ts":
            `import { Worker, isMainThread } from "node:worker_threads"; export default (v) => v instanceof Worker || isMainThread;`,
        },
        { "tools/find.ts": `const db = { fork: (n) => n }; export default (n) => db.fork(n);` },
        {
          "tools/find.ts": `import cluster from "node:cluster"; export default cluster.isPrimary;`,
        },
        { "tools/find.ts": `export default Bun.version;` },
        {
          "tools/find.ts":
            `import cluster from "node:cluster"; export default () => cluster.setupPrimary({ silent: true });`,
        },
        {
          "tools/find.ts":
            `import { execa } from "execa"; export default () => execa("node", ["--version"]);`,
        },
        {
          "tools/find.ts":
            `import Piscina from "piscina"; export default () => new Piscina({ filename: "./lib/w.ts" });`,
        },
        {
          "tools/find.ts":
            `import cluster from "node:cluster"; export default () => cluster.fork();`,
        },
        {
          "tools/find.ts":
            `import cluster from "node:cluster"; export default () => { cluster.setupPrimary({ exec: "./lib/w.ts" }); cluster.fork(); };`,
        },
        {
          "tools/find.ts":
            `import { spawn } from "node:child_process"; export default () => spawn("ls");`,
        },
        { "tools/find.ts": `import { execa } from "execa"; export default () => execa("ls");` },
        {
          "tools/find.ts":
            `import { execa } from "execa"; export default () => execa("ls", { cwd: "x" });`,
        },
        { "tools/find.ts": `const name = String("execa"); export default name;` },
      ];
      for (const files of harmless) {
        const paths = await listForPreview({ ...project, "tsconfig.json": aliases, ...files });
        assertEquals([files, paths.includes("widgets/Chart.tsx")], [files, true]);
        assertEquals([files, paths.includes("widgets/size.ts")], [files, true]);
      }
    });

    it("leaves out what App Router pages in any folder import", async () => {
      const load = `import { key } from "@/lib/key2";`;
      const page = `${load} export default () => <p>{key.length}</p>;`;
      const data = `${load} export const getServerData = () => key; export default () => <p />;`;
      for (
        const [path, source] of [
          ["app/test/about.tsx", data],
          ["app/test/about.tsx", page],
          ["app/test/index.tsx", page],
          ["app/x/site.config.tsx", data],
          ["app/x/a.spec.tsx", data],
          ["app/x/a.spec.tsx", page],
          ["app/tests/text.mdx", `${load}\n\n# Text {key.length}`],
        ] as const
      ) {
        for (const rscEnabled of [true, false]) {
          const files: Record<string, string> = {
            ...project,
            "lib/key2.ts": `export const key = "1";`,
            [path]: source,
          };
          const { loose } = await collectBrowserModules({
            sources: {
              paths: new Set(Object.keys(files)),
              read: (name) => Promise.resolve(files[name]!),
            },
            rscEnabled,
            looseFilesFor: "imports",
          });
          assertEquals([path, loose.has("lib/key2.ts")], [path, false]);
          assertEquals([path, loose.has("widgets/Chart.tsx")], [path, true]);
        }
      }
    });

    it("leaves out what the project configuration imports", async () => {
      const paths = await listForPreview({
        ...project,
        "veryfront.config.ts": `import { key } from "./lib/key2"; export default { key };`,
        "lib/key2.ts": `export const key = 1;`,
      });
      assertEquals(paths, listed);
    });

    it("lists loose files when a tool only logs its address", async () => {
      const tool =
        `console.log("a", import.meta.url); console.log(import.meta.url); export default 1;`;
      const paths = await listForPreview({ ...project, "tools/find.ts": tool });
      assertEquals(paths.includes("widgets/Chart.tsx"), true);
    });

    it("opens loose files for an address without a folder on standalone servers", async () => {
      const element = '<script type="module" src={`/_vf_modules/${dir}/${name}.js`} />';
      for (const folder of ["pages", "app"]) {
        const files = {
          "components/Widget.tsx": `export default ({ dir, name }) => ${element};`,
          [folder === "app" ? "app/page.tsx" : "pages/index.tsx"]:
            `import Widget from "../components/Widget"; export default ({ id }) => <Widget dir="lib/widgets" name={id} />;`,
        };
        assertEquals([
          await hasLooseFiles(files, undefined),
          await hasLooseFiles(files, "imports"),
          await hasLooseFiles(files, "addresses"),
        ], [false, false, true]);
      }
    });

    it("follows every import of a loose file", async () => {
      const paths = await listForPreview({
        ...project,
        "widgets/size.ts": `import Note from "./Note.mdx"; export const size = Note;`,
        "widgets/Note.mdx": `# Note`,
      });
      assertEquals(paths, [...listed, "widgets/Note.mdx"].sort());
    });

    it("lists no loose files when server code has a computed import", async () => {
      const tool = `export default (name) => import(name);`;
      assertEquals(await listForPreview({ ...project, "tools/find.ts": tool }), [
        "pages/index.tsx",
      ]);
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
        ["a name that ends in a slash", `import v from "../lib/secret/";`, {
          "lib/secret/index.ts": `export default 2;`,
        }],
        ["a name that ends in a dot", `import v from "@/lib/secret/.";`, {
          "lib/secret/index.ts": `export default 2;`,
        }],
        ["an alias and a slash", `import v from "~/secret/";`, {
          "tsconfig.json": `{"compilerOptions":{"baseUrl":"./lib","paths":{"~/*":["./*"]}}}`,
          "components/secret/index.tsx": `export default () => null;`,
        }],
        ["import equals", `import v = require("../lib/secret");`, {}],
        ["require", `const v = require("../lib/secret");`, {}],
        ["import.meta.resolve", `const v = import.meta.resolve("../lib/secret.ts");`, {}],
        [
          "its own address",
          `const here = import.meta.url; const v = new URL("../lib/secret.ts", here);`,
          {},
        ],
        ["its own folder", "const v = `${import.meta.dirname}/../lib/secret.ts`;", {}],
        [
          "a worker thread",
          `import { Worker } from "node:worker_threads"; const v = new Worker("./lib/secret.ts");`,
          {},
        ],
        [
          "a worker of a renamed module",
          `import * as wt from "node:worker_threads"; const v = new wt.Worker("./lib/secret.ts");`,
          {},
        ],
        [
          "a worker of a default import",
          `import wt from "node:worker_threads"; const v = new wt["Worker"]("./lib/secret.ts");`,
          {},
        ],
        [
          "a worker of the global object",
          `const v = new globalThis.Worker("./lib/secret.ts", { type: "module" });`,
          {},
        ],
        [
          "a worker of a dynamic import",
          `const { Worker } = await import("node:worker_threads"); const v = new Worker("./lib/secret.ts");`,
          {},
        ],
        [
          "the data of a worker",
          `import { Worker } from "node:worker_threads"; const v = new Worker("./w.js", { workerData: "../lib/secret.ts" });`,
          {},
        ],
        [
          "the code of a worker",
          'import { Worker } from "node:worker_threads"; const v = new Worker(`import("./lib/secret.ts")`, { eval: true });',
          {},
        ],
        [
          "the address of a worker",
          `const v = new Worker(new URL("./lib/secret.ts", "file://" + process.cwd() + "/"));`,
          {},
        ],
        ["a renamed worker", `const W = Worker; const v = new W("./lib/secret.ts");`, {}],
        [
          "a child process",
          `import { fork } from "node:child_process"; const v = () => fork("./lib/secret.ts");`,
          {},
        ],
        [
          "cluster configuration",
          `import cluster from "node:cluster"; const v = () => cluster.setupPrimary({ exec: "lib/secret.ts" });`,
          {},
        ],
        ["a Bun process", `const v = () => Bun.spawn(["bun", "lib/secret.ts"]);`, {}],
        [
          "a literal selection",
          `import cp from "node:child_process"; const { ["fork"]: run } = cp; const v = () => run("./lib/secret.ts");`,
          {},
        ],
        [
          "an executable runner",
          `import { execa } from "execa"; const v = () => execa("./lib/secret.ts");`,
          {},
        ],
        [
          "an executable process",
          `import { spawn } from "node:child_process"; const v = () => spawn("./lib/secret.ts", []);`,
          {},
        ],
        [
          "an executable file",
          `import { execFileSync } from "node:child_process"; const v = () => execFileSync("./lib/secret.ts");`,
          {},
        ],
        [
          "a bracket runner",
          `import cp from "node:child_process"; const v = () => cp["fork"]("./lib/secret.ts");`,
          {},
        ],

        [
          "a named pool",
          `import { Piscina } from "piscina"; const v = () => new Piscina({ filename: "lib/secret.ts" });`,
          {},
        ],
        [
          "a synchronous runner",
          `import { execaSync } from "execa"; const v = () => execaSync("node", ["lib/secret.ts"]);`,
          {},
        ],
        [
          "a selected runner",
          `const fork = require("node:child_process").fork; const v = () => fork("lib/secret.ts");`,
          {},
        ],
        [
          "a destructured runner",
          `import cp from "node:child_process"; const { fork } = cp; const v = () => fork("lib/secret.ts");`,
          {},
        ],

        [
          "an external runner",
          `import { execa } from "execa"; const v = () => execa("node", ["lib/secret.ts"]);`,
          {},
        ],
        [
          "a thread pool",
          `import Piscina from "piscina"; const v = () => new Piscina({ filename: "lib/secret.ts" });`,
          {},
        ],
        [
          "a Deno command",
          `const v = () => new Deno.Command("deno", { args: ["run", "lib/secret.ts"] });`,
          {},
        ],
        ["a CommonJS module", `import v from "../lib/load.cjs";`, {
          "lib/load.cjs": `module.exports = require("./secret");`,
        }],
      ] as const
    ) {
      it(`leaves out files that server code imports through ${name}`, async () => {
        const paths = await listForPreview({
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
        `import { fork } from "node:child_process"; const v = (n) => fork(n);`,
        `import { fork as run } from "node:child_process"; const v = (n) => run("lib/" + n + ".ts");`,
        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ exec: n });`,
        `const v = (n) => Bun.spawn(["bun", n]);`,
        `import { execa } from "execa"; const v = (n) => execa("node", [n]);`,
        `import Piscina from "piscina"; const v = (n) => new Piscina({ filename: n });`,
        `import { Piscina } from "piscina"; const v = (n) => new Piscina({ filename: n });`,
        `const { Piscina } = require("piscina"); const v = (n) => new Piscina({ filename: n });`,
        `const fork = require("node:child_process").fork; const v = (n) => fork(n);`,
        `import cp from "node:child_process"; const { fork } = cp; const v = (n) => fork(n);`,
        `const { spawn } = Bun; const v = (n) => spawn(["bun", n]);`,
        `import { spawn } from "bun"; const v = (n) => spawn(["bun", n]);`,
        `import { spawn } from "node:child_process"; const v = (n) => spawn(n, []);`,
        `import { execFile } from "node:child_process"; const v = (n) => execFile(n);`,
        `import { execaSync } from "execa"; const v = (n) => execaSync(n, []);`,
        `import cp from "node:child_process"; const v = (n) => cp[n]("lib/a.ts");`,
        `import cp from "node:child_process"; const v = (n) => cp.spawn.bind(cp)("node", [n]);`,
        `import { execa } from "execa"; const v = (n) => execa.call(null, "node", [n]);`,
        `import execa from "execa"; const run = execa.bind(null); const v = (n) => run("node", [n]);`,

        `import { execaSync } from "execa"; const v = (n) => execaSync("node", [n]);`,
        `import { spawn } from "node:child_process"; const v = (n) => spawn("git", ["commit", "-m", n]);`,

        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ ...n });`,
        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ [n]: "lib/a.ts" });`,
        `const v = (n) => Bun.spawn({ cmd: ["bun", n] });`,
        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ exec: "lib/a.ts", ...n });`,
        `import Piscina from "piscina"; const v = (n) => new Piscina({ filename: "lib/a.ts", ...n });`,
        `const v = (n) => Bun.spawn({ cmd: ["bun", "lib/a.ts"], ...n });`,
        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ exec: "lib/a.ts", exec: n });`,
        `const { fork: run } = await import("node:child_process"); const v = (n) => run(n);`,
        `const { fork } = require("node:child_process"); const v = (n) => fork(n);`,
        `import { execa } from "npm:execa@9"; const v = (n) => execa("node", [n]);`,
        `import { default as Pool } from "npm:piscina@5"; const v = (n) => new Pool({ filename: n });`,
        `import { fork } from "node:child_process"; const run = fork; const v = (n) => run(n);`,
        `import cluster from "node:cluster"; const run = cluster.setupPrimary; const v = (n) => run({ exec: n });`,
        `const run = Bun.spawn; const v = (n) => run(["bun", n]);`,
        `import cp from "node:child_process"; const { [key]: run } = cp; const v = (n) => run(n);`,
        `import cp from "node:child_process"; const { ...rest } = cp; const v = (n) => rest.fork(n);`,
        `import cp from "node:child_process"; const { fork: run = fallback } = cp; const v = (n) => run(n);`,

        `import cluster from "node:cluster"; const v = (n) => cluster.setupPrimary({ get exec() { return n; } });`,
        `import { createRequire as make } from "node:module"; const req = make("file:///project/main.js"); const v = (n) => req(n);`,
        `const v = (n) => require("node:child_process").fork(n);`,
        `const v = async (n) => new (await import("piscina")).default({ filename: n });`,
        `import v from "#unknown";`,
        `import v from "server/db";`,
        `import v from "@core/db";`,
        `import v from "mapped";`,
        `import v from "../lib/%73ecret.ts";`,
        `import v from "lib2/secret";`,
        "const v = (n) => import(`file://${Deno.cwd()}/lib/${n}.ts`);",
        `import { createRequire } from "node:module"; const v = createRequire(import.meta.url)("../lib/secret");`,
        `const v = (r) => new Worker(new URL(pick(r), import.meta.url));`,
        `import { lazy as v } from "../lib/lazy";`,
        "const v = (n) => import(`@core/${n}.ts`);",
        `import v from "@acme/db";`,
        `const v = module.require("../lib/secret");`,
        `const v = require?.("../lib/secret");`,
        `const v = { load: require };`,
        `import module from "node:module"; const v = module.createRequire(import.meta.url)("../lib/secret");`,
        `import * as mod from "node:module"; const v = mod["createRequire"](import.meta.url)("../lib/secret");`,
        `import mod from "node:module"; const { createRequire: make } = mod; const v = make(import.meta.url)("../lib/secret");`,
        `const v = process.getBuiltinModule("node:module").createRequire(import.meta.url)("../lib/secret");`,
        `import wt from "node:worker_threads"; const v = (name) => new wt.Worker(name);`,
        `import { Worker } from "node:worker_threads"; const W = Worker; const v = (name) => new W(name);`,
        `import wt from "node:worker_threads"; const { Worker: W } = wt; const v = (name) => new W(name);`,
        `import { Worker } from "node:worker_threads"; const v = class extends Worker {};`,
        `import { Worker } from "node:worker_threads"; const v = { Worker };`,
        `const { Worker } = await import("node:worker_threads"); const v = (name) => new Worker(name);`,
        `const { Worker } = await import("node:worker_threads"); const W = Worker; const v = (name) => new W(name);`,
        `const v = (name) => new Worker(name);`,
      ]
    ) {
      it(`lists no loose files when a tool has ${load}`, async () => {
        const modules = await collectForPreview({
          ...project,
          "pages/lazy.tsx":
            `import { lazy } from "../lib/lazy"; export default ({ p }) => <i onClick={() => lazy(p)} />;`,
          "lib/lazy.ts": `export const lazy = (path) => import(path);`,
          "lib2/other.ts": `export default 1;`,
          "src/server/db.ts": `export default 1;`,
          "package.json": `{"dependencies":{"@acme/db":"^1.0.0"},"workspaces":["packages/*"]}`,
          "packages/db/package.json": `{"name":"@acme/db"}`,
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
      const paths = await listForPreview(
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
        const { loose } = await collectForPreview({
          ...files,
          "tools/find.ts": `import v from "${name}"; export default v;`,
        });
        assertEquals([name, loose.size > 0], [name, isListed]);
      }
    });

    it("accepts packages in server code", async () => {
      const { loose } = await collectForPreview({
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
        looseFilesFor: "imports" as const,
      };
      assertEquals([...(await collectBrowserModules(input)).paths], ["pages/index.tsx"]);
      const previous = await collectForPreview(project);
      const modules = await collectBrowserModules({ ...input, previous });
      assertEquals([modules.complete, [...modules.paths].sort()], [true, listed]);

      for (const load of [`import("../wid" + n); (`, "require(name); ("]) {
        broken["tools/find.ts"] = load;
        const { paths } = await collectBrowserModules({ ...input, previous });
        assertEquals([load, ...paths], [load, "pages/index.tsx"]);
      }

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
    time.tick(31_000);
    assertEquals(await has(), false);
  });

  it("reads a file again when its check did not finish", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import "../lib/large"; export default () => null;`,
      "pages/other.tsx": `import "../lib/b"; export default () => null;`,
      "lib/large.ts": `import "./a"; export const large = "SLOW";`,
      "lib/a.ts": `export {};`,
      "lib/b.ts": `export {};`,
    };
    const adapter = {
      ...denoAdapter,
      fs: {
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () =>
            Promise.resolve(Object.entries(files).map(([path, content]) => ({ path, content }))),
        }),
      },
    } as unknown as typeof denoAdapter;
    const bundler = resolve<Bundler>("Bundler");
    let checks = 0;
    let isSlow = true;
    register<Bundler>("Bundler", {
      bundle: (options) => bundler.bundle(options),
      transform: (options) => {
        if (!options.code.includes("SLOW")) return bundler.transform(options);
        checks++;
        if (!isSlow) return bundler.transform(options);
        const error = new Error("The file takes too long to compile.");
        error.name = "SourceCheckError";
        return Promise.reject(new Error("Build failed", { cause: error }));
      },
    });
    using time = new FakeTime();
    const list = async (releaseId: string, wanted?: string) => {
      const scope = { adapter, projectDir: "/project", projectId: "unchecked", releaseId };
      const { paths, complete, provisional } = (await getBrowserModules(scope, wanted))!;
      return [paths.has("lib/a.ts"), paths.has("lib/b.ts"), complete, provisional];
    };
    try {
      assertEquals(await list("one", "lib/a.ts"), [false, true, true, true]);
      time.tick(30_000);
      assertEquals(await list("one", "lib/a.ts"), [false, true, true, true]);
      assertEquals(await list("two", "lib/a.ts"), [false, true, true, true]);
      assertEquals(checks, 1);

      isSlow = false;
      time.tick(30_001);
      assertEquals(await list("one", "lib/a.ts"), [true, true, true, false]);
      assertEquals(checks, 2);
    } finally {
      register("Bundler", bundler);
    }
  });

  it("notes files that are named with `@/`, and lists nothing for it", async () => {
    const names = {
      "lib/literal.ts": `export const a = "/_vf_modules/@/lib/a.js";`,
      "lib/pattern.ts": "export const a = (n) => `/_vf_modules/@/lib/${n}.js`;",
      "pages/script.tsx":
        `export default () => <script type="module" src="/_vf_modules/@/lib/a.js" />;`,
      "pages/data.tsx":
        "export const getServerData = ({ params }) => ({ props: { src: `/_vf_modules/@/lib/${params.n}.js` } }); export default () => null;",
      "lib/joined.ts": `const paths = { a: "../lib/a.js" };
        export const load = (name) => fetch("/_vf_modules/@/ui/" + paths[name]);`,
      "pages/note.mdx": `---\nscripts:\n  - src: /_vf_modules/@/lib/a.js\n---\n`,
    };
    for (const [path, source] of Object.entries(names)) {
      const files: Record<string, string> = {
        "pages/index.tsx":
          `import "../lib/other.ts"; import "../${path}"; export default () => null;`,
        "lib/other.ts": `export {};`,
        "lib/a.ts": `export {};`,
        [path]: source,
      };
      const { addressed, paths, findFile } = await collect(files);
      assertEquals([addressed.has("lib/a.ts"), paths.has("lib/a.ts")], [true, false], path);
      assertEquals(findFile("/_vf_modules/@/lib/a.js"), "lib/a.ts");
      const plain = await collect(files, undefined, false, undefined, false);
      assertEquals([plain.addressed.size, plain.paths], [0, paths], path);
    }
  });

  it("notes the files that the module server finds for other spellings", async () => {
    const script = (src: string) => `export default () => <script type="module" src=${src} />;`;
    const cases: [target: string, source: string, other?: string][] = [
      ["src/ui/a.tsx", script("{`/_vf_modules/ui/${n}.js`}")],
      ["src/ui/a.tsx", script("{`/_vf_modules/@/ui/${n}.js`}")],
      ["ui/a.ts", script("{`/_vf_modules/src/ui/${n}.js`}")],
      ["ui/a.ts", `import { ROOT } from "../lib/root.ts"; ${script('{ROOT + "/a.js"}')}`, "/ui"],
      ["ui/a.ts", `import { ROOT } from "../lib/root.ts"; ${script('{ROOT + "/a.js"}')}`, "/@/ui"],
      ["ui/a.ts", `import { ROOT } from "../lib/root.ts"; ${script('{ROOT + "/ui/a.js"}')}`, "/@"],
      ["ui/deep/a.ts", "export const load = (n) => import(`/_vf_modules/@/ui/${n}.js`);"],
      ["src/ui/a.tsx", "export const load = (n) => import(`/_vf_modules/@/ui/${n}.js`);"],
      ["ui/a.ts", script('"_vf_modules/ui/a.js"')],
      ["ui/a.ts", script('"../_vf_modules/@/ui/a.js"')],
      ["ui/a.ts", script("{`_vf_modules/ui/${n}.js`}")],
      ["ui/a.ts", script('"/_vf_modules/./@/ui/a.js"')],
      ["ui/a.ts", script('"/_vf_modules/ui/a.JS"')],
      ["ui/a.ts", script('"/_vf_modules/_vf_modules/@/ui/a.js"')],
      ["src/hooks/a.ts", script('"/_vf_modules/hooks/a.js"')],
      ["lib/hooks/a.ts", script('"/_vf_modules/hooks/a.js"')],
      ["ui/a.json", script('"/_vf_modules/ui/a.js"')],
      ["lib/a.ts", script("{`/_vf_modules/@/lib/${n}.js`}")],
      ["ui/a.ts", `/* note */ ${script('"_vf_modules/ui/a.js"')}`],
      ["ui/a.ts", `/*\n */ ${script('"_vf_modules/ui/a.js"')}`],
      ["ui/a.ts", `const site = "https://a.test"; ${script('"_vf_modules/ui/a.js"')}`],
      [
        "ui/a.ts",
        `export const tag = (n) => '<script type="module" src="_vf_modules/ui/' + n + '.js"></script>';`,
      ],
      [
        "ui/a.ts",
        `export const tag = (n) => "<script type='module' src='../_vf_modules/ui/" + n + ".js'></script>";`,
      ],
      ["ui/a.ts", 'export const tag = (n) => `<script src="_vf_modules/ui/${n}.js"></script>`;'],
      ["ui/a.ts", `export const tag = '<script src="_vf_modules/ui/a.js"></script>';`],
      [
        "ui/a.ts",
        `export const tag = "<script type=module src = " + "_vf_modules/ui/a.js" + "></script>";`,
      ],
      ["ui/a(1).ts", `export const list = "b," + "_vf_modules/ui/a(1).js";`],
      ["ui/a.ts", `export const list = "b-" + "_vf_modules/ui/a.js";`],
      ["ui/a.ts", `export const list = "b." + "_vf_modules/" + "-c";`, "/@"],
      ["ui/a.ts", `export const list = "b\\0" + "_vf_modules/ui/a.js" + "-c";`],
      ["ui/a.ts", `export const list = "_vf_modules/ui/a.js" + "," + "_vf_modules/ui/b.js";`],
      ["ui/a.ts", "enum E { V = 'ui/a.js' } " + script("{`_vf_modules/${E.V}`}"), "/@"],
      ["ui/a.ts", script('{("_vf_modules/") + "ui/a.js"}'), "/@"],
      ["ui/a.ts", script('{"_vf_modules/" /* root */ + "ui/a.js"}'), "/@"],
      ["ui/a.ts", script('{`_vf_modules/${"ui/a.js"}`}'), "/@"],
      ["ui/café.ts", script('{`_vf_modules/${"ui/café.js"}`}'), "/@"],
      [
        "ui/a.ts",
        `export const load = () => { const root = "_vf_modules/"; return (root + "UI/A.JS").toLowerCase(); };`,
        "/@",
      ],
      [
        `ui/a)/${"deep/".repeat(70)}a.ts`,
        `export const tag = "<script src=_vf_modules/ui/a)/${"deep/".repeat(70)}a.js></script>";`,
      ],
      ["ui/a.ts", `const site = /"/; /* "_vf_modules/" */ ${script('"_vf_modules/ui/a.js"')}`],
      [
        "ui/a.ts",
        `const root = "_vf_modules/" + "b/"; export const load = () => fetch(root.replace("b/", "ui/") + "a.js");`,
        "/@",
      ],
      ["ui/café.ts", script('"_vf_modules/ui/café.js"')],
      ["ui/a.ts", `export const list = "b," + "_vf_modules/ui/a.js";`],
      ["ui/a.ts", `export const list = "b\\n" + "_vf_modules/ui/a.js";`],
      ["ui/a.ts", "export const tag = '<script src=_vf_modules/ui/a.js></script>';"],
      ["ui/it's.ts", script('"/_vf_modules/ui/it\'s.js"')],
      ["ui/it's.ts", script("{`/_vf_modules/ui/it's${n}.js`}")],
      ["ui/a.ts", `const a = 1; // "_vf_modules/"\n${script('"/_vf_modules/ui/a.js"')}`],
      ["ui/a.ts", `/*! "_vf_modules/" */\n${script('"/_vf_modules/ui/a.js"')}`],
      // The time to parse the code grows with the square of its comments, so it is read as it is.
      [
        "ui/a.ts",
        `/* "_vf_modules/" */ ${script('"/_vf_modules/ui/a.js"')}${"/**/".repeat(10_001)}`,
        "/@",
      ],
      ["ui/a.ts", `// "_vf_modules/"\n${script('"/_vf_modules/ui/a.js"')}`],
    ];
    for (const [target, source, root] of cases) {
      const files: Record<string, string> = {
        "pages/index.tsx": source,
        "pages/other.tsx": `import "../${target}"; export default () => null;`,
        "lib/root.ts": `export const ROOT = "/_vf_modules${root ?? "/none"}";`,
        "src/hooks/a.ts": `export {};`,
        "lib/hooks/a.ts": `export {};`,
        [target]: target.endsWith(".json") ? "{}" : `export {};`,
      };
      const { addressed, paths } = await collect(files);
      const isAnyFile = root === "/@";
      assertEquals(
        [addressed.has(target), addressed.has("pages/other.tsx")],
        [true, isAnyFile],
        source,
      );
      const plain = await collect(files, undefined, false, undefined, false);
      assertEquals([plain.addressed.size, plain.paths], [0, paths], source);
    }
  });

  it("reads a long text with many addresses in one pass", async () => {
    for (
      const repeated of [
        "=_vf_modules/",
        "=/_vf_modules/",
        "(../_vf_modules/",
        "&_vf_modules/",
        "-_vf_modules/",
      ]
    ) {
      const files = {
        "pages/index.tsx":
          `import data from "../lib/data.json"; import "../lib/text.ts"; export default () => data;`,
        "lib/data.json": JSON.stringify(repeated.repeat(100_000)),
        "lib/text.ts": `export const text = "${repeated.repeat(100_000)}";`,
      };
      const startedAt = performance.now();
      await collect(files);
      // Reading the rest of the text again for each address takes minutes, or all memory.
      assert(performance.now() - startedAt < 20_000);
    }
  });

  it("keeps what a file names when its check did not finish, and no other project waits", async () => {
    const files = {
      "pages/index.tsx": `import "../ui/Slow.tsx"; export default () => null;`,
      "pages/other.tsx":
        `import "../lib/chart.tsx"; import "../lib/plain.ts"; import "../maps/one.ts"; export default () => null;`,
      "ui/Slow.tsx":
        `export const load = (n) => [import("/_vf_modules/@/lib/chart.js"), import(\`/_vf_modules/maps/\${n}.js\`), "APART"];`,
      "lib/chart.tsx": `export {};`,
      "lib/plain.ts": `export {};`,
      "maps/one.ts": `export {};`,
    };
    const bundler = resolve<Bundler>("Bundler");
    let checks = 0;
    register<Bundler>("Bundler", {
      bundle: (options) => bundler.bundle(options),
      transform: (options) => {
        if (!options.code.includes("APART")) return bundler.transform(options);
        checks++;
        return Promise.reject(Object.assign(new Error("Too slow."), { name: "SourceCheckError" }));
      },
    });
    try {
      for (const projectId of ["first", "second", "first"]) {
        const { addressed, links, provisional } = await collectBrowserModules({
          sources: {
            paths: new Set(Object.keys(files)),
            read: (path) => Promise.resolve(files[path as keyof typeof files]),
          },
          rscEnabled: false,
          projectId,
          withPageFiles: true,
        });
        assertEquals(provisional, true);
        assertEquals([...addressed].toSorted(), ["lib/chart.tsx", "maps/one.ts"]);
        assertEquals([...links.open], ["ui/Slow.tsx"]);
      }
      assertEquals(checks, 2);
    } finally {
      register("Bundler", bundler);
    }
  });

  it("matches whole folders for an unchecked file with very many computed addresses", async () => {
    const addresses = Array.from(
      { length: 201 },
      (_, index) => `\`/_vf_modules/maps/\${n}-${index}.js\``,
    );
    const files: Record<string, string> = {
      "pages/index.tsx":
        `import "../ui/Many.tsx"; import "../maps/one-0.ts"; import "../maps/plain.ts"; export default () => null;`,
      "ui/Many.tsx": `export const load = (n) => ["MANY", ${addresses.join()}];`,
      "maps/one-0.ts": `export {};`,
      "maps/plain.ts": `export {};`,
    };
    const bundler = resolve<Bundler>("Bundler");
    register<Bundler>("Bundler", {
      bundle: (options) => bundler.bundle(options),
      transform: (options) =>
        options.code.includes("MANY")
          ? Promise.reject(Object.assign(new Error("Too slow."), { name: "SourceCheckError" }))
          : bundler.transform(options),
    });
    try {
      const { addressed } = await collect(files);
      assertEquals([...addressed].toSorted(), ["maps/one-0.ts", "maps/plain.ts"]);
    } finally {
      register("Bundler", bundler);
    }
  });

  it("checks a file again for another project", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import "../lib/large"; import { text } from "../lib/text";
        export default () => <script type="module">{text}</script>;`,
      "lib/large.ts": `import "./a"; export const large = "SLOW_ONCE";`,
      "lib/text.ts": `export const text = 'import "/_vf_modules/lib/b.js"; "SLOW_ONCE"';`,
      "lib/a.ts": `export {};`,
      "lib/b.ts": `export {};`,
    };
    const bundler = resolve<Bundler>("Bundler");
    let isSlow = true;
    register<Bundler>("Bundler", {
      bundle: (options) => bundler.bundle(options),
      transform: (options) =>
        isSlow && options.code.includes("SLOW_ONCE")
          ? Promise.reject(Object.assign(new Error("Too slow."), { name: "SourceCheckError" }))
          : bundler.transform(options),
    });
    const list = async (projectId: string) => {
      const { paths, provisional } = await collectBrowserModules({
        sources: {
          paths: new Set(Object.keys(files)),
          read: (path) => Promise.resolve(files[path]!),
        },
        rscEnabled: false,
        projectId,
      });
      return [paths.has("lib/a.ts"), paths.has("lib/b.ts"), provisional];
    };
    try {
      assertEquals(await list("first"), [false, false, true]);
      isSlow = false;
      assertEquals(await list("first"), [false, false, true]);
      assertEquals(await list("second"), [true, true, false]);
    } finally {
      register("Bundler", bundler);
    }
  });

  it("reports when a script text of another file cannot be read", async () => {
    const files = {
      "pages/index.tsx": `import { text } from "../lib/text";
        export default () => <script type="module">{text}</script>;`,
      "lib/text.ts": `export const text = 'import "/_vf_modules/lib/a.js"';`,
      "lib/a.ts": `export {};`,
    };
    const bundler = resolve<Bundler>("Bundler");
    const failWith = (makeError: () => Error) =>
      register<Bundler>("Bundler", {
        bundle: (options) => bundler.bundle(options),
        transform: (options) =>
          options.code.startsWith("export const text")
            ? Promise.reject(makeError())
            : bundler.transform(options),
      });
    const list = async () => {
      const { paths, complete, provisional } = await collect(files);
      return [paths.has("lib/a.ts"), complete, provisional];
    };
    try {
      failWith(() => new Error("The bundler stopped."));
      assertEquals(await list(), [false, false, false]);
      failWith(() => Object.assign(new Error("Too slow."), { name: "SourceCheckError" }));
      assertEquals(await list(), [false, true, true]);
    } finally {
      register("Bundler", bundler);
    }
    files["lib/text.ts"] += " ";
    assertEquals(await list(), [true, true, false]);
  });
});
