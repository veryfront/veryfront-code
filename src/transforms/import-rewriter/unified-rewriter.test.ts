import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { rewriteImports, UnifiedImportRewriter } from "./unified-rewriter.ts";
import type { ImportRewriteStrategy, RewriteContext } from "./types.ts";

function mockStrategy(
  name: string,
  priority: number,
  handler: (specifier: string) => string | null,
): ImportRewriteStrategy {
  return {
    name,
    priority,
    matches: (specifier: string) => handler(specifier) !== null,
    rewrite: (info) => ({ specifier: handler(info.specifier) }),
  };
}

function createCtx(overrides?: Partial<RewriteContext>): RewriteContext {
  return {
    filePath: "/test/file.tsx",
    projectDir: "/test",
    projectId: "test",
    target: "browser",
    dev: false,
    reactVersion: "19",
    ...overrides,
  };
}

describe("UnifiedImportRewriter", () => {
  it("applies matching strategy to imports", async () => {
    const strategy = mockStrategy(
      "test",
      0,
      (spec) => spec === "my-lib" ? "/rewritten/my-lib.js" : null,
    );
    const rewriter = new UnifiedImportRewriter({ strategies: [strategy] });
    const result = await rewriter.rewrite(
      `import { foo } from "my-lib";\n`,
      createCtx(),
    );
    assertEquals(result.includes("/rewritten/my-lib.js"), true);
  });

  it("returns code unchanged when no strategy matches", async () => {
    const strategy = mockStrategy("noop", 0, () => null);
    const rewriter = new UnifiedImportRewriter({ strategies: [strategy] });
    const code = `import { x } from "unknown-pkg";\n`;
    const result = await rewriter.rewrite(code, createCtx());
    assertEquals(result.includes("unknown-pkg"), true);
  });

  it("first matching strategy wins", async () => {
    const first = mockStrategy("first", 0, (spec) => spec === "target" ? "/first.js" : null);
    const second = mockStrategy("second", 1, (spec) => spec === "target" ? "/second.js" : null);
    const rewriter = new UnifiedImportRewriter({ strategies: [first, second] });
    const result = await rewriter.rewrite(
      `import { a } from "target";\n`,
      createCtx(),
    );
    assertEquals(result.includes("/first.js"), true);
    assertEquals(result.includes("/second.js"), false);
  });

  it("handles code with no imports", async () => {
    const rewriter = new UnifiedImportRewriter({ strategies: [] });
    const code = `const x = 1;\n`;
    const result = await rewriter.rewrite(code, createCtx());
    assertEquals(result, code);
  });

  it("rewrites multiple imports with different strategies", async () => {
    const strategyA = mockStrategy("a", 0, (spec) => spec === "pkg-a" ? "/a.js" : null);
    const strategyB = mockStrategy("b", 1, (spec) => spec === "pkg-b" ? "/b.js" : null);
    const rewriter = new UnifiedImportRewriter({ strategies: [strategyA, strategyB] });
    const result = await rewriter.rewrite(
      `import { a } from "pkg-a";\nimport { b } from "pkg-b";\n`,
      createCtx(),
    );
    assertEquals(result.includes("/a.js"), true);
    assertEquals(result.includes("/b.js"), true);
  });

  it("respects priority order", async () => {
    // Lower priority number = runs first
    const highPriority = mockStrategy("high", 0, (spec) => spec === "shared" ? "/high.js" : null);
    const lowPriority = mockStrategy("low", 10, (spec) => spec === "shared" ? "/low.js" : null);
    // Pass in wrong order — constructor should not re-sort (user provides order)
    const rewriter = new UnifiedImportRewriter({
      strategies: [highPriority, lowPriority],
    });
    const result = await rewriter.rewrite(
      `import { x } from "shared";\n`,
      createCtx(),
    );
    assertEquals(result.includes("/high.js"), true);
  });
});

describe("rewriteImports with the default strategies", () => {
  function defaultCtx(overrides?: Partial<RewriteContext>): RewriteContext {
    return createCtx({ filePath: "/test/pages/index.tsx", ...overrides });
  }

  it("rejects a static asset import", async () => {
    const error = await assertRejects(
      () =>
        rewriteImports(
          `import logo from "@/assets/logo.svg";\n`,
          defaultCtx(),
        ),
      Error,
    );

    assertInstanceOf(error, Error);
    assertStringIncludes(error.message, "@/assets/logo.svg");
    assertStringIncludes(error.message, "public/logo.svg");
  });

  it("rejects configured packages before special browser strategies", async () => {
    for (const specifier of ["react", "react-dom/client", "veryfront", "veryfrontend"]) {
      await assertRejects(
        () =>
          rewriteImports(
            `import value from "${specifier}";`,
            defaultCtx({ serverExternalPackages: [specifier.split("/")[0]!] }),
          ),
        Error,
        "build.serverExternalPackages",
      );
    }
  });

  it("keeps configured SSR packages external ahead of import maps", async () => {
    const code = `import knex from "knex";`;
    const result = await rewriteImports(
      code,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
        importMap: { imports: { knex: "https://cdn.example/knex.js" } },
      }),
    );

    assertEquals(result, code);
  });

  it("normalizes configured versioned bare packages for SSR", async () => {
    const result = await rewriteImports(
      `import query from "knex@3.1.0/query";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
      }),
    );

    assertEquals(result, `import query from "knex/query";`);
  });

  it("drops esm.sh build artifact paths from configured SSR packages", async () => {
    const result = await rewriteImports(
      `import knex from "https://esm.sh/knex@3.1.0/es2022/knex.mjs";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
      }),
    );

    assertEquals(result, `import knex from "knex";`);
  });

  it("preserves a target-named configured SSR package subpath", async () => {
    const result = await rewriteImports(
      `import plugin from "https://esm.sh/knex@3.1.0/es2022/plugins/client.mjs";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
      }),
    );

    assertEquals(result, `import plugin from "knex/es2022/plugins/client.mjs";`);
  });

  it("rejects configured canonical esm.sh packages in browser rewrites", async () => {
    for (
      const specifier of [
        "https://esm.sh/knex@3.1.0",
        "https://esm.sh/kn%65x@3.1.0",
        "https://esm.sh:443/knex@3.1.0",
        "https://esm.sh./knex@3.1.0",
        "https://user:password@esm.sh/knex@3.1.0",
        "https://esm.sh/knex@3%2Flib",
        "https://esm.sh/knex@3%5Clib",
        "https://esm.sh/v135/knex@3.1.0",
        "https://esm.sh/stable/knex@3.1.0",
        "https://esm.sh/*knex@3.1.0/es2022/knex.mjs",
        "https://esm.sh/knex@3.1.0/",
      ]
    ) {
      await assertRejects(
        () =>
          rewriteImports(
            `import knex from "${specifier}";`,
            defaultCtx({ serverExternalPackages: ["knex"] }),
          ),
        Error,
        "build.serverExternalPackages",
      );
    }
    await assertRejects(
      () =>
        rewriteImports(
          `import babel from "https://esm.sh/%40babel/core@7.29.0";`,
          defaultCtx({ serverExternalPackages: ["@babel/core"] }),
        ),
      Error,
      "build.serverExternalPackages",
    );
    await assertRejects(
      () =>
        rewriteImports(
          `import babel from "https://esm.sh/%40babel%2Fcore@7.29.0";`,
          defaultCtx({ serverExternalPackages: ["@babel/core"] }),
        ),
      Error,
      "build.serverExternalPackages",
    );
    await assertRejects(
      () =>
        rewriteImports(
          `import babel from "https://esm.sh/v1/%40babel/core@7.29.0/";`,
          defaultCtx({ serverExternalPackages: ["@babel/core"] }),
        ),
      Error,
      "build.serverExternalPackages",
    );
    await assertRejects(
      () =>
        rewriteImports(
          `import extend from "https://esm.sh/*%40babel/runtime@7.28.4/es2022/helpers/esm/extends.mjs";`,
          defaultCtx({ serverExternalPackages: ["@babel/runtime"] }),
        ),
      Error,
      "build.serverExternalPackages",
    );
  });

  it("preserves legacy undeclared handling for noncanonical esm.sh spellings", async () => {
    for (const specifier of ["HTTPS://esm.sh/lodash@4.17.21", "//esm.sh/lodash@4.17.21"]) {
      const code = `import lodash from "${specifier}";`;
      assertEquals(await rewriteImports(code, defaultCtx()), code);
    }
  });

  it("normalizes configured esm.sh import-map targets for SSR externals", async () => {
    const result = await rewriteImports(
      `import query from "db";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
        importMap: { imports: { db: "https://esm.sh/knex@3.1.0/query?target=es2022" } },
      }),
    );

    assertEquals(result, `import query from "knex/query";`);
  });

  it("normalizes configured esm.sh build artifacts for SSR externals", async () => {
    const result = await rewriteImports(
      `import knex from "db";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["knex"],
        importMap: {
          imports: { db: "https://esm.sh/*knex@3.1.0/es2022/knex.mjs" },
        },
      }),
    );

    assertEquals(result, `import knex from "knex";`);
  });

  it("normalizes nested external-all esm.sh artifacts for SSR externals", async () => {
    const result = await rewriteImports(
      `import extend from "https://esm.sh/*%40babel/runtime@7.28.4/es2022/helpers/esm/extends.mjs";`,
      defaultCtx({
        target: "ssr",
        serverExternalPackages: ["@babel/runtime"],
      }),
    );

    assertEquals(result, `import extend from "@babel/runtime/helpers/esm/extends";`);
  });

  it("still rewrites a code import through the alias strategy", async () => {
    const result = await rewriteImports(
      `import Button from "@/components/Button";\n`,
      defaultCtx(),
    );

    assertStringIncludes(result, "../components/Button.js");
  });

  for (const target of ["browser", "ssr"] as const) {
    it(`refuses a cross-project import for the ${target} target`, async () => {
      const code = `import Button from "demo@1.0.0/@/components/Button";\n`;
      const error = await assertRejects(
        () => rewriteImports(code, defaultCtx({ target })),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "invalid-import");
      assertStringIncludes(error.message, 'Cross-project import "demo@1.0.0/@/components/Button"');
    });
  }

  it("leaves an asset inside a dependency to the bare strategy", async () => {
    // The extension alone must not claim the specifier: "move the file to
    // public/" is not something you can do to a file inside node_modules.
    const result = await rewriteImports(
      `import markerIcon from "leaflet/dist/images/marker-icon.png";\n`,
      defaultCtx(),
    );

    assertStringIncludes(
      result,
      `"https://esm.sh/leaflet/dist/images/marker-icon.png?external=react,react-dom&target=es2022"`,
      "the asset inside a dependency must be routed through esm.sh by the bare strategy",
    );
    assertEquals(
      result.includes(`"leaflet/dist/images/marker-icon.png"`),
      false,
      "the bare specifier must not survive unrewritten",
    );
  });

  it("leaves a remote asset URL to the url strategy", async () => {
    const result = await rewriteImports(
      `import logo from "https://cdn.example.com/icons/logo.svg";\n`,
      defaultCtx(),
    );

    assertStringIncludes(result, "https://cdn.example.com/icons/logo.svg");
  });
});
