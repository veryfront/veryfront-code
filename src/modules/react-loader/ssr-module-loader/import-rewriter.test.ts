import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { rewriteLocalImports } from "./import-rewriter.ts";

describe("rewriteLocalImports", () => {
  for (
    const [prefix, address] of [
      ["./", "./"],
      ["/project/pages/", "./"],
      ["@/pages/", "/_vf_modules/pages/"],
    ] as const
  ) {
    it(`keeps materialized source identities distinct for ${prefix}`, async () => {
      for (const [first, second] of [["ts", "ts.js"], ["tsx", "js"], ["ts", "js.ts"]]) {
        const paths: [string, string][] = [
          [`${prefix}helper.${first}`, "/cache/first.mjs"],
          [`${prefix}helper.${second}`, "/cache/second.mjs"],
        ];
        const secondAddress = second === "js" ? "js" : `${second}.js`;
        const code =
          `import "${address}helper.${first}.js"; import "${address}helper.${secondAddress}";`;
        for (const order of [paths, [...paths].reverse()]) {
          assertEquals(
            await rewriteLocalImports(code, new Map(order), "/project/pages/page.tsx", "/project"),
            'import "file:///cache/first.mjs"; import "file:///cache/second.mjs";',
            code,
          );
        }
      }
    });
  }

  it("rejects ambiguous legacy aliases without an exact import", async () => {
    const paths = new Map([["./helper.ts", "/cache/a.mjs"], ["./helper.tsx", "/cache/b.mjs"]]);
    await assertRejects(
      () => rewriteLocalImports('import "./helper.js";', paths, "/project/page.tsx", "/project"),
      Error,
      "Ambiguous module import",
    );
  });

  it("maps exact source transport addresses to their materialized files", async () => {
    for (const specifier of ["./helper.tsx", "@/lib/helper.tsx", "/project/lib/helper.tsx"]) {
      let address = "./helper.tsx.js";
      if (specifier.startsWith("@/")) address = "/_vf_modules/lib/helper.tsx.js";
      if (specifier.startsWith("/project/")) address = "../lib/helper.tsx.js";
      const result = await rewriteLocalImports(
        `import { value } from "${address}";`,
        new Map([[specifier, "/cache/exact.mjs"]]),
        "/project/pages/page.tsx",
        "/project",
      );
      assertEquals(result, 'import { value } from "file:///cache/exact.mjs";');
    }
  });

  const projectDir = "/project";

  it("returns unchanged code when map is empty", async () => {
    const code = `import { A } from "./A.js";`;
    const result = await rewriteLocalImports(
      code,
      new Map(),
      "/project/pages/index.tsx",
      projectDir,
    );
    assertEquals(result, code);
  });

  it("rewrites relative JSON imports to their materialized cache files", async () => {
    const code = `import manifest from "../package.json" with { type: "json" };`;
    const result = await rewriteLocalImports(
      code,
      new Map([["../package.json", "/cache/package.v1.json"]]),
      "/project/pages/index.tsx",
      projectDir,
    );

    assertEquals(
      result,
      `import manifest from "file:///cache/package.v1.json" with { type: "json" };`,
    );
  });

  it("does not turn unvalidated JSON traversal into a host file URL", async () => {
    const code = `import data from "../../../outside.json" with { type: "json" };`;
    const result = await rewriteLocalImports(
      code,
      new Map(),
      "/project/pages/index.tsx",
      projectDir,
    );

    assertEquals(result, code);
  });

  it("rewrites relative and aliased JSON imports to cached dependencies", async () => {
    const code = [
      `import manifest from "../package.json" with { type: "json" };`,
      `import data from "/_vf_modules/data/site.json.js" with { type: "json" };`,
    ].join("\n");
    const result = await rewriteLocalImports(
      code,
      new Map([
        ["../package.json", "/tmp/package.cached.json"],
        ["@/data/site.json", "/tmp/site.cached.json"],
      ]),
      "/project/pages/index.tsx",
      projectDir,
    );

    assertEquals(
      result,
      [
        `import manifest from "file:///tmp/package.cached.json" with { type: "json" };`,
        `import data from "file:///tmp/site.cached.json" with { type: "json" };`,
      ].join("\n"),
    );
  });

  it("rewrites @/ alias import from depth-1 directory", async () => {
    const map = new Map([["@/components/Button", "/tmp/Button.js"]]);
    const code = `import { Button } from "../components/Button.js";`;
    const result = await rewriteLocalImports(code, map, "/project/pages/index.tsx", projectDir);
    assertEquals(result, `import { Button } from "file:///tmp/Button.js";`);
  });

  it("rewrites @/ alias import from root-level file", async () => {
    const map = new Map([["@/components/Button", "/tmp/Button.js"]]);
    const code = `import { Button } from "./components/Button.js";`;
    const result = await rewriteLocalImports(code, map, "/project/index.tsx", projectDir);
    assertEquals(result, `import { Button } from "file:///tmp/Button.js";`);
  });

  it("rewrites @/ alias import from nested directory", async () => {
    const map = new Map([["@/utils/helpers", "/tmp/helpers.js"]]);
    const code = `import { h } from "../../utils/helpers.js";`;
    const result = await rewriteLocalImports(code, map, "/project/pages/blog/post.tsx", projectDir);
    assertEquals(result, `import { h } from "file:///tmp/helpers.js";`);
  });

  it("rewrites relative import (./)", async () => {
    const map = new Map([["./sibling", "/tmp/sibling.js"]]);
    const code = `import { S } from "./sibling.js";`;
    const result = await rewriteLocalImports(
      code,
      map,
      "/project/components/parent.tsx",
      projectDir,
    );
    assertEquals(result, `import { S } from "file:///tmp/sibling.js";`);
  });

  it("rewrites relative import (../)", async () => {
    const map = new Map([["../utils/log", "/tmp/log.js"]]);
    const code = `import { log } from "../utils/log.js";`;
    const result = await rewriteLocalImports(
      code,
      map,
      "/project/components/Button.tsx",
      projectDir,
    );
    assertEquals(result, `import { log } from "file:///tmp/log.js";`);
  });

  it("rewrites absolute path starting with projectDir", async () => {
    const map = new Map([["/project/lib/api.ts", "/tmp/api.js"]]);
    const code = `import { fetch } from "../lib/api.js";`;
    const result = await rewriteLocalImports(code, map, "/project/pages/index.tsx", projectDir);
    assertEquals(result, `import { fetch } from "file:///tmp/api.js";`);
  });

  it("rewrites a compiled MDX file URL as an exact specifier", async () => {
    const compiledSpecifier = "file:///project/components/Child.tsx";
    const map = new Map([[compiledSpecifier, "/tmp/Child.js"]]);
    const code = `import Child from "${compiledSpecifier}";`;
    const result = await rewriteLocalImports(code, map, "/project/page.mdx", projectDir);
    assertEquals(result, `import Child from "file:///tmp/Child.js";`);
  });

  it("strips trailing slash from projectDir", async () => {
    const map = new Map([["@/utils/log", "/tmp/log.js"]]);
    const code = `import { log } from "../utils/log.js";`;
    const result = await rewriteLocalImports(code, map, "/project/pages/index.tsx", "/project/");
    assertEquals(result, `import { log } from "file:///tmp/log.js";`);
  });

  it("rewrites .tsx extensions to .js in alias patterns", async () => {
    const map = new Map([["@/components/Card.tsx", "/tmp/Card.js"]]);
    const code = `import { Card } from "../components/Card.js";`;
    const result = await rewriteLocalImports(code, map, "/project/pages/index.tsx", projectDir);
    assertEquals(result, `import { Card } from "file:///tmp/Card.js";`);
  });

  it("handles multiple imports in the same code", async () => {
    const map = new Map([
      ["./A", "/tmp/A.js"],
      ["./B", "/tmp/B.js"],
    ]);
    const code = `import { A } from "./A.js";\nimport { B } from "./B.js";`;
    const result = await rewriteLocalImports(code, map, "/project/src/index.tsx", projectDir);
    assertEquals(result.includes("file:///tmp/A.js"), true);
    assertEquals(result.includes("file:///tmp/B.js"), true);
  });

  it("does not rewrite import-looking text in strings or comments", async () => {
    const map = new Map([["./A", "/tmp/A.js"]]);
    const code = [
      `const text = 'from "./A.js"';`,
      `// import { A } from "./A.js";`,
      `import { A } from "./A.js";`,
    ].join("\n");

    const result = await rewriteLocalImports(code, map, "/project/src/index.tsx", projectDir);

    assertEquals(result.includes(`const text = 'from "./A.js"';`), true);
    assertEquals(result.includes(`// import { A } from "./A.js";`), true);
    assertEquals(result.includes(`import { A } from "file:///tmp/A.js";`), true);
  });
});
