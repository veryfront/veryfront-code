import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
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

  it("resolves templates and concatenations relative to the authored module", async () => {
    const source =
      'const load = name => import(`../widgets/${name}.js`); const concat = name => import("../widgets/" + name + ".js");';
    const transformed = await preserveBrowserComputedImports(
      source,
      "/project/lib/loader.ts",
      "/project",
    );
    const capture = (specifier: string) => specifier;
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

  it("binds relative dynamic imports to the dependency snapshot", async () => {
    const output = await preserveBrowserComputedImports(
      "const load = name => import(`../widgets/${name}.js`);",
      "/project/app/page.tsx",
      "/project",
      "on:fixture",
    );
    assertStringIncludes(output, "/_vf_modules/_pins/on%3Afixture/app/page.js");
  });
});
