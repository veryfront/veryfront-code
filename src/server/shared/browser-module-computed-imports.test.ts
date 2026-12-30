import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { register, resolve } from "#veryfront/extensions/contracts.ts";
import type { CodeParser } from "#veryfront/extensions/parser/index.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { preserveBrowserComputedImports } from "./browser-module-computed-imports.ts";

describe("browser computed imports", () => {
  it("preserves static imports, comments and strings", async () => {
    const source =
      'import x from "./x.ts"; const s = "import(`./${name}.js`)"; const load = () => import("./fixed.js"); // import(path)';
    assertEquals(
      await preserveBrowserComputedImports(source, "/project/app/page.ts", "/project"),
      source,
    );
  });

  it("leaves locally bound require calls and their arguments unchanged", async () => {
    for (
      const source of [
        'const load = (require, name) => require("./texts/" + name + ".txt");',
        "function load(name) { const require = path => path; return require(`./texts/${name}.txt`); }",
        'import require from "loader"; const load = name => require(`./texts/${name}.txt`);',
        "function load(name) { return require(`./texts/${name}.txt`); function require(path) { return path; } }",
        "const load = ({require}, name) => require(`./texts/${name}.txt`);",
      ]
    ) {
      let discoveries = 0;
      let notifications = 0;
      assertEquals(
        await preserveBrowserComputedImports(
          source,
          "/project/app/page.ts",
          "/project",
          undefined,
          () => {
            discoveries++;
            return Promise.resolve([{ specifier: "./texts/a.txt", path: "computed:a" }]);
          },
          () => notifications++,
        ),
        source,
      );
      assertEquals(discoveries, 0);
      assertEquals(notifications, 0);
    }
  });

  it("uses a capable first-party parser for legacy parser contracts", async () => {
    const parser = resolve<CodeParser>("CodeParser");
    const legacy = Object.create(parser) as CodeParser;
    legacy.isUnboundCommonJsCall = undefined;
    register("CodeParser", legacy);
    try {
      let discoveries = 0;
      const output = await preserveBrowserComputedImports(
        "const load = name => require(`./texts/${name}.txt`);",
        "/project/app/page.ts",
        "/project",
        undefined,
        () => {
          discoveries++;
          return Promise.resolve([{ specifier: "./texts/a.txt", path: "computed:a" }]);
        },
      );
      assertEquals(discoveries, 1);
      assertStringIncludes(output, 'require("computed:a")');
      const local = "const load = (require, name) => require(`./texts/${name}.txt`);";
      assertEquals(
        await preserveBrowserComputedImports(local, "/project/app/page.ts", "/project"),
        local,
      );
    } finally {
      register("CodeParser", parser);
    }
  });

  it("reports relative patterns even when esbuild retains their asset loaders", async () => {
    for (
      const expression of [
        "import(`./texts/${name}.txt`)",
        "require(`./texts/${name}.txt`)",
        "import('./texts/' + name + '.txt')",
        "import(`./texts/${name}.txt`, { with: { type: 'text' } })",
        "import(flag ? `./texts/${name}.txt` : './fixed.txt')",
      ]
    ) {
      let patterns = 0;
      const source = `const load = name => ${expression};`;
      const output = await preserveBrowserComputedImports(
        source,
        "/project/entry.ts",
        "/project",
        undefined,
        undefined,
        () => patterns++,
      );
      assertEquals(patterns, 1, expression);
      assertEquals(output, source);
    }
  });

  it("reports only patterns that affect the bundled match set", async () => {
    for (
      const [expression, expected] of [
        ["import('./texts/' + name)", 0],
        ["import(`./texts/${name}.js`)", 0],
        ["import(flag ? './texts/' + name : `./texts/${name}.txt`)", 1],
        ["import(flag ? './texts/' + name : `./texts/${name}.js`)", 0],
        ["require('./texts/' + name)", 1],
      ] as const
    ) {
      let patterns = 0;
      await preserveBrowserComputedImports(
        `const load = name => ${expression};`,
        "/project/entry.ts",
        "/project",
        undefined,
        undefined,
        () => patterns++,
      );
      assertEquals(patterns, expected, expression);
    }
    let patterns = 0;
    await preserveBrowserComputedImports(
      "const load = name => import(`./scripts/${name}.js`);",
      "/project/entry.ts",
      "/project",
      undefined,
      () => Promise.resolve([]),
      () => patterns++,
    );
    assertEquals(patterns, 1);
  });

  it("resolves templates and concatenations relative to the authored module", async () => {
    const source =
      'const load = name => import(`../widgets/${name}.js`); const concat = name => import("../widgets/" + name + ".js");';
    const transformed = await preserveBrowserComputedImports(
      source,
      "/project/lib/loader.ts",
      "/project",
    );
    const capture = (specifier: string) => new URL(specifier, "https://example.test/entry.js").href;
    const run = new Function(
      "capture",
      transformed.replaceAll(
        "import.meta.url",
        '"https://example.test/_veryfront/rsc/module?rel=app/page.tsx"',
      ).replaceAll("import(", "capture(") + '; return Promise.all([load("Map"), concat("Map")]);',
    );
    assertEquals(await run(capture), [
      "https://example.test/_vf_modules/widgets/Map.js",
      "https://example.test/_vf_modules/widgets/Map.js",
    ]);
  });

  it("retains options and non-relative runtime specifiers", async () => {
    const source = "const load = (path, options) => import(path, options);";
    const transformed = await preserveBrowserComputedImports(
      source,
      "/project/app/page.ts",
      "/project",
    );
    const run = new Function(
      "capture",
      transformed.replaceAll("import.meta.url", '"https://example.test/entry.js"').replaceAll(
        "import(",
        "capture(",
      ) + '; return load("https://example.test/data.json", {with: {type: "json"}});',
    );
    assertEquals(await run((...args: unknown[]) => args), ["https://example.test/data.json", {
      with: { type: "json" },
    }]);
  });

  it("leaves non-string coercion and options evaluation to native import", async () => {
    const source = "const load = (path, options) => import(path, options());";
    const transformed = await preserveBrowserComputedImports(
      source,
      "/project/app/page.ts",
      "/project",
    );
    const load = new Function(transformed + "; return load;")();
    const events: string[] = [];
    const bad = {
      toString() {
        events.push("coerce");
        throw new Error("coercion rejected");
      },
    };
    const result = load(bad, () => {
      events.push("options");
      return {};
    });
    await assertRejects(() => result, Error, "coercion rejected");
    assertEquals(events, ["options", "coerce"]);
    await assertRejects(() => load(Symbol("bad"), () => ({})), TypeError);
  });

  it("binds relative dynamic imports to the dependency snapshot", async () => {
    const output = await preserveBrowserComputedImports(
      "const load = name => import(`../widgets/${name}.js`);",
      "/project/app/page.tsx",
      "/project",
      "on:fixture",
    );
    assertStringIncludes(output, "/_vf_modules/_pins/on%3Afixture/app/");
  });
  it("leaves expressions esbuild resolves statically untouched", async () => {
    for (
      const expression of [
        'flag ? "lodash" : "date-fns"',
        'flag ? "../widgets/A.tsx" : "../widgets/B.tsx"',
        '"../widgets/" + "A.tsx"',
        '"../widgets/A.tsx" as string',
        '<string>"../widgets/A.tsx"',
        '"../widgets/A.tsx" satisfies string',
      ]
    ) {
      const source = `const load = () => import(${expression});`;
      assertEquals(
        await preserveBrowserComputedImports(source, "/project/app/page.ts", "/project"),
        source,
      );
    }
  });

  it("retains computed asset imports for project-reader bundling", async () => {
    for (
      const expression of [
        "`./texts/${name}.txt`",
        "`./texts/pl${name}`",
        "`./data/${name}.json`",
        '`./images/${name}.svg`, { with: { type: "text" } }',
        '`./fonts/${name}.bin`, { with: { type: "bytes" } }',
        '`./scripts/${name}.js`, { with: { type: "text" } }',
        '"./texts/" + name + ".txt"',
      ]
    ) {
      const source = `const load = name => import(${expression});`;
      assertEquals(
        await preserveBrowserComputedImports(source, "/project/app/page.ts", "/project"),
        source,
      );
    }
  });

  it("wraps only the computed branch of conditional imports", async () => {
    const source = 'const load = flag => import(flag ? "lodash" : `../widgets/${name}.js`);';
    const output = await preserveBrowserComputedImports(source, "/project/app/page.ts", "/project");
    assertStringIncludes(output, 'import(flag ? "lodash" :');
    assertStringIncludes(output, "/_vf_modules/app/");
  });

  it("retains sequence grouping and ignores authored URL bindings", async () => {
    const source =
      'const URL = "authored"; const globalThis = null; let calls = 0; const load = path => import((calls++, path)); const direct = (URL, path) => import(path);';
    const output = await preserveBrowserComputedImports(
      source,
      "/project/lib/loader.ts",
      "/project",
    );
    const run = new Function(
      "capture",
      output.replaceAll("import.meta.url", '"https://example.test/entry.js"').replaceAll(
        "import(",
        "capture(",
      ) + '; return [load("../widgets/Map.js"), calls, direct(null, "../widgets/Map.js")];',
    );
    assertEquals(run((path: string) => new URL(path, "https://example.test/entry.js").href), [
      "https://example.test/_vf_modules/widgets/Map.js",
      1,
      "https://example.test/_vf_modules/widgets/Map.js",
    ]);
  });

  it("assembles thousands of nested computed imports without losing wrappers", async () => {
    const source = Array.from(
      { length: 4000 },
      (_, i) => `const load${i} = path => import(import(path));`,
    ).join("\n");
    const output = await preserveBrowserComputedImports(source, "/project/app/page.ts", "/project");
    assertEquals(output.split("/_vf_modules/app/").length - 1, 8000);
  });
  it("discovers only scripts for suffix-free imports and retains module-server fallback", async () => {
    for (const expression of ['"./widgets/" + name', "`./widgets/${name}`"]) {
      let resolutions = 0;
      const output = await preserveBrowserComputedImports(
        `const load = name => import(${expression});`,
        "/project/app/page.ts",
        "/project",
        undefined,
        (_parts, exact) => {
          resolutions++;
          assertEquals(exact, false);
          return Promise.resolve([]);
        },
      );
      assertEquals(resolutions, 1);
      const load = new Function(
        "capture",
        output.replaceAll("import(", "capture(") + "; return load;",
      )(
        (specifier: string) => specifier,
      );
      assertEquals(load("a.js"), "/_vf_modules/app/./widgets/a.js");
    }
  });
});
