import "#veryfront/schemas/_test-setup.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { rewriteDiscoveryImports, rewriteForDeno } from "./import-rewriter.ts";

describe("discovery/import-rewriter", () => {
  it("only resolves actual imports alongside seeded source in Node discovery", async () => {
    const seed = [
      `const tool = 'import { tool } from "veryfront/tool";\\nimport { defineSchema } from "veryfront/schemas";';`,
      'const example = `export { x } from "../lib.js"; import("veryfront/tool")`;',
      '// import { tool } from "veryfront/tool";',
    ].join("\n");
    const resolved = import.meta.resolve("veryfront/tool");
    const seen: string[] = [];
    const output = await rewriteDiscoveryImports(
      [
        'import { tool } from "veryfront/tool";',
        seed,
        'const lazy = import("veryfront/tool");',
      ].join("\n"),
      "/project",
      createFileSystem(),
      "/project/evals",
      {
        resolveSpecifier(specifier) {
          seen.push(specifier);
          return import.meta.resolve(specifier);
        },
      },
    );

    assertEquals(
      output,
      [
        `import { tool } from "${resolved}";`,
        seed,
        `const lazy = import("${resolved}");`,
      ].join("\n"),
    );
    assertEquals(seen, ["veryfront/tool"]);
  });

  it("preserves import examples in Deno discovery, including compiled binaries", async () => {
    const seed = [
      `const tool = 'import { tool } from "veryfront/tool";';`,
      'const example = `import("zod"); export { x } from "../lib.js";`;',
    ].join("\n");
    for (const compiled of [false, true]) {
      const output = await rewriteForDeno(
        [seed, 'import { tool } from "veryfront/tool";', 'const lazy = import("zod");'].join("\n"),
        "/project/evals",
        { compiled },
      );
      assertStringIncludes(output, seed);
      assertStringIncludes(output, 'const lazy = import("npm:zod");');
      assertStringIncludes(
        output,
        compiled
          ? 'globalThis.__VERYFRONT_MODULES__["veryfront/tool"]'
          : import.meta.resolve("veryfront/tool"),
      );
    }
  });

  it("keeps unresolved Deno imports intact while rewriting adjacent literal imports", async () => {
    const source = [
      "import 'veryfront/unknown';",
      "import 'veryfront/tool';",
      "const load = import( /* lazy */ 'zod' );",
      "const sample = `import 'veryfront/tool';`;",
    ];
    const output = await rewriteForDeno(source.join("\n"), "/project/evals", {
      compiled: false,
      resolveSpecifier(specifier) {
        if (specifier === "veryfront/unknown") throw new Error("unknown export");
        return import.meta.resolve(specifier);
      },
    });
    assertEquals(output.split("\n"), [
      source[0],
      `import "${import.meta.resolve("veryfront/tool")}";`,
      'const load = import( /* lazy */ "npm:zod" );',
      source[3],
    ]);
  });

  it("rewrites veryfront public imports for Deno temp module imports", async () => {
    const transformed = await rewriteForDeno(
      [
        'import { createValidatedHandler } from "veryfront";',
        'import { defineSchema } from "veryfront/schemas";',
        'import { tool } from "veryfront/tool";',
        'import { knowledge } from "veryfront/knowledge";',
        'import { step, workflow } from "veryfront/workflow";',
        'import { evalAgent } from "veryfront/eval";',
        'import { runRemoteIntegrationTool } from "veryfront/integrations";',
      ].join("\n"),
      "/project/workflows",
    );

    assertStringIncludes(transformed, import.meta.resolve("veryfront"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/schemas"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/tool"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/knowledge"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/workflow"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/eval"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/integrations"));
    assertEquals(transformed.includes('from "veryfront/'), false);
  });

  it("links compiled imports outside the discovery globals to the embedded library", async () => {
    const source = [
      'import * as llm from "veryfront/llm";',
      'export { x } from "veryfront/run-events";',
      'const lazy = import("veryfront/api/ai-gateway");',
    ].join("\n");
    const result = await rewriteForDeno(source, "/project", { compiled: true });
    for (const name of ["veryfront/llm", "veryfront/run-events", "veryfront/api/ai-gateway"]) {
      assertStringIncludes(result, import.meta.resolve(name));
    }
  });

  it("rewrites supported veryfront public imports to globals in compiled Deno binaries", async () => {
    const transformed = await rewriteForDeno(
      [
        'import { createValidatedHandler } from "veryfront";',
        'import { defineSchema } from "veryfront/schemas";',
        'import { tool } from "veryfront/tool";',
        'import { knowledge } from "veryfront/knowledge";',
        'import { step, workflow } from "veryfront/workflow";',
        'import { evalAgent } from "veryfront/eval";',
        'import { runRemoteIntegrationTool } from "veryfront/integrations";',
      ].join("\n"),
      "/project/workflows",
      { compiled: true },
    );

    assertStringIncludes(
      transformed,
      'const { createValidatedHandler } = globalThis.__VERYFRONT_MODULES__["veryfront"]',
    );
    assertStringIncludes(
      transformed,
      'const { defineSchema } = globalThis.__VERYFRONT_MODULES__["veryfront/schemas"]',
    );
    assertStringIncludes(
      transformed,
      'const { tool } = globalThis.__VERYFRONT_MODULES__["veryfront/tool"]',
    );
    assertStringIncludes(
      transformed,
      'const { knowledge } = globalThis.__VERYFRONT_MODULES__["veryfront/knowledge"]',
    );
    assertStringIncludes(
      transformed,
      'const { step, workflow } = globalThis.__VERYFRONT_MODULES__["veryfront/workflow"]',
    );
    assertStringIncludes(
      transformed,
      'const { evalAgent } = globalThis.__VERYFRONT_MODULES__["veryfront/eval"]',
    );
    assertStringIncludes(
      transformed,
      'const { runRemoteIntegrationTool } = globalThis.__VERYFRONT_MODULES__["veryfront/integrations"]',
    );
    assertEquals(transformed.includes('from "veryfront/'), false);
  });

  it("rewrites the chat uploads route handler import in compiled Deno binaries", async () => {
    // app/api/uploads/route.ts mounts the framework handler; it must resolve
    // from the bundled module registry, not as an unresolvable bare specifier.
    const transformed = await rewriteForDeno(
      'import { createChatUploadHandler } from "veryfront/chat/uploads";',
      "/project/app/api/uploads",
      { compiled: true },
    );

    assertStringIncludes(
      transformed,
      'const { createChatUploadHandler } = globalThis.__VERYFRONT_MODULES__["veryfront/chat/uploads"]',
    );
    assertEquals(transformed.includes('from "veryfront/'), false);
  });

  it("rewrites the conversations SDK import in compiled Deno binaries", async () => {
    const transformed = await rewriteForDeno(
      'import { Conversation, createConversationsApiTransport } from "veryfront/conversations";',
      "/project/app/api/chat",
      { compiled: true },
    );

    assertStringIncludes(
      transformed,
      'const { Conversation, createConversationsApiTransport } = globalThis.__VERYFRONT_MODULES__["veryfront/conversations"]',
    );
    assertEquals(transformed.includes('from "veryfront/'), false);
  });

  it("prefixes arbitrary bare npm imports with npm: for Deno temp module imports", async () => {
    const transformed = await rewriteForDeno(
      [
        'import pdfParse from "pdf-parse";',
        'import mammoth from "mammoth";',
        'const pdf = await import("pdf-parse");',
        'import { z } from "zod";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(transformed, 'from "npm:pdf-parse"');
    assertStringIncludes(transformed, 'from "npm:mammoth"');
    assertStringIncludes(transformed, 'import("npm:pdf-parse")');
    assertStringIncludes(transformed, 'from "npm:zod"');
    assertEquals(transformed.includes('from "pdf-parse"'), false);
    assertEquals(transformed.includes('from "mammoth"'), false);
  });

  it("prefixes bare side-effect imports for Deno temp module imports", async () => {
    const transformed = await rewriteForDeno(
      [
        'import "reflect-metadata";',
        'import "dotenv/config";',
        'import { z } from "zod";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(transformed, 'import "npm:reflect-metadata"');
    assertStringIncludes(transformed, 'import "npm:dotenv/config"');
    assertStringIncludes(transformed, 'from "npm:zod"');
  });

  it("leaves node: and relative side-effect imports untouched", async () => {
    const transformed = await rewriteForDeno(
      [
        'import "node:crypto";',
        'import "./side-effects.ts";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(transformed, 'import "node:crypto"');
    assertStringIncludes(transformed, 'import "./side-effects.ts"');
  });

  it("rewrites `export … from` re-exports of bare npm packages for Deno", async () => {
    const transformed = await rewriteForDeno(
      [
        'export { z } from "zod";',
        'export * from "pdf-parse";',
        'export { type ZodSchema } from "zod";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(transformed, 'export { z } from "npm:zod"');
    assertStringIncludes(transformed, 'export * from "npm:pdf-parse"');
    assertEquals(transformed.includes('from "zod";'), false);
    assertEquals(transformed.includes('from "pdf-parse";'), false);
  });

  it("does not rewrite `import type` / `export type` lines for Deno", async () => {
    const transformed = await rewriteForDeno(
      [
        'import type { ZodSchema } from "zod";',
        'export type { ZodSchema } from "zod";',
        'import { z, type ZodTypeAny } from "zod";',
      ].join("\n"),
      "/project/tools",
    );

    // type-only lines are erased by TS; they must not gain an npm: prefix
    assertStringIncludes(transformed, 'import type { ZodSchema } from "zod"');
    assertStringIncludes(transformed, 'export type { ZodSchema } from "zod"');
    // The value-bearing `import { z, type ZodTypeAny }` is still rewritten
    assertStringIncludes(transformed, 'import { z, type ZodTypeAny } from "npm:zod"');
  });

  it("leaves node:, file:, relative, and veryfront specifiers untouched", async () => {
    const transformed = await rewriteForDeno(
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import local from "./helpers.ts";',
        'import bundled from "file:///abs/vendor/lib.js";',
        'import remote from "https://esm.sh/some-pkg";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(transformed, 'from "node:fs"');
    assertStringIncludes(transformed, 'from "node:path"');
    assertStringIncludes(transformed, 'from "./helpers.ts"');
    assertStringIncludes(transformed, 'from "file:///abs/vendor/lib.js"');
    assertStringIncludes(transformed, 'from "https://esm.sh/some-pkg"');
  });

  it("resolves parent-relative specifiers to absolute file:// URLs for Deno", async () => {
    const transformed = await rewriteForDeno(
      [
        'import { helper } from "../lib/util.ts";',
        'export { shared } from "../../shared/index.ts";',
      ].join("\n"),
      "/project/tools",
    );

    assertStringIncludes(
      transformed,
      'from "file:///project/lib/util.ts"',
      "a ../ specifier must resolve against fileDir, not the temp module dir",
    );
    assertStringIncludes(
      transformed,
      'from "file:///shared/index.ts"',
      "a ../../ specifier must resolve against fileDir, not the temp module dir",
    );
    assertEquals(
      transformed.includes('from "../lib/util.ts"'),
      false,
      "no parent-relative specifier may survive the Deno rewrite",
    );
  });

  it("does not cache a legacy fallback for a blocked package export", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const pkg = `${projectDir}/node_modules/conditional`;
    const code = 'import value from "conditional";';
    const rewrite = () => rewriteDiscoveryImports(code, projectDir, createFileSystem(), projectDir);
    try {
      await Deno.mkdir(pkg, { recursive: true });
      const manifest = `${pkg}/package.json`;
      await Deno.writeTextFile(
        manifest,
        JSON.stringify({ main: "./legacy.js", exports: { node: { import: null } } }),
      );
      assertEquals(await rewrite(), code);
      await Deno.writeTextFile(manifest, JSON.stringify({ exports: { node: "./active.js" } }));
      assertStringIncludes(await rewrite(), "conditional/active.js");
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("resolves bare-package subpath imports via package.json#exports in the Node discovery path", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const reactDir = `${projectDir}/node_modules/react`;
    await Deno.mkdir(reactDir, { recursive: true });
    await Deno.writeTextFile(
      `${reactDir}/package.json`,
      JSON.stringify({
        name: "react",
        version: "19.0.0",
        exports: {
          ".": "./index.js",
          "./jsx-runtime": "./jsx-runtime.js",
        },
      }),
    );
    await Deno.writeTextFile(`${reactDir}/index.js`, "");
    await Deno.writeTextFile(`${reactDir}/jsx-runtime.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import { jsx } from "react/jsx-runtime";',
          'import React from "react";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, "react/jsx-runtime.js");
      assertStringIncludes(transformed, "react/index.js");
      assertEquals(transformed.includes('from "react/jsx-runtime"'), false);
      assertEquals(transformed.includes('from "react"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("resolves side-effect imports via the project's node_modules in the Node discovery path", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const dotenvDir = `${projectDir}/node_modules/dotenv`;
    await Deno.mkdir(dotenvDir, { recursive: true });
    await Deno.writeTextFile(
      `${dotenvDir}/package.json`,
      JSON.stringify({
        name: "dotenv",
        version: "16.0.0",
        exports: {
          ".": "./lib/main.js",
          "./config": "./config.js",
        },
      }),
    );
    await Deno.writeTextFile(`${dotenvDir}/config.js`, "");
    await Deno.mkdir(`${dotenvDir}/lib`, { recursive: true });
    await Deno.writeTextFile(`${dotenvDir}/lib/main.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import "dotenv/config";',
          'import { config } from "dotenv";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, 'import "file://');
      assertStringIncludes(transformed, "dotenv/config.js");
      assertStringIncludes(transformed, "dotenv/lib/main.js");
      assertEquals(transformed.includes('import "dotenv/config"'), false);
      assertEquals(transformed.includes('from "dotenv"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("rewrites `export … from` re-exports of bare npm packages in the Node discovery path", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const zodDir = `${projectDir}/node_modules/zod`;
    await Deno.mkdir(zodDir, { recursive: true });
    await Deno.writeTextFile(
      `${zodDir}/package.json`,
      JSON.stringify({ name: "zod", version: "3.24.0", main: "./index.js" }),
    );
    await Deno.writeTextFile(`${zodDir}/index.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'export { z } from "zod";',
          'export * from "zod";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, "zod/index.js");
      assertEquals(transformed.includes('export { z } from "zod"'), false);
      assertEquals(transformed.includes('export * from "zod"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not resolve `import type` lines in the Node discovery path", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    // Intentionally no node_modules — a real resolution would fail.
    // The rewriter must not even try, because `import type` is erased.

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import type { Foo } from "some-pkg-not-installed";',
          'export type { Bar } from "another-missing-pkg";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, 'import type { Foo } from "some-pkg-not-installed"');
      assertStringIncludes(transformed, 'export type { Bar } from "another-missing-pkg"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("resolves bare-package subpath imports via package.json#exports glob patterns (lodash-es style)", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const pkgDir = `${projectDir}/node_modules/lodash-es`;
    await Deno.mkdir(pkgDir, { recursive: true });
    await Deno.writeTextFile(
      `${pkgDir}/package.json`,
      JSON.stringify({
        name: "lodash-es",
        version: "4.17.21",
        type: "module",
        exports: {
          ".": "./lodash.js",
          "./*": "./*.js",
        },
      }),
    );
    await Deno.writeTextFile(`${pkgDir}/lodash.js`, "");
    await Deno.writeTextFile(`${pkgDir}/debounce.js`, "");
    await Deno.writeTextFile(`${pkgDir}/throttle.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import debounce from "lodash-es/debounce";',
          'import throttle from "lodash-es/throttle";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      // Glob pattern `./*` → `./*.js` must produce `debounce.js`, not bare `debounce`
      assertStringIncludes(transformed, "lodash-es/debounce.js");
      assertStringIncludes(transformed, "lodash-es/throttle.js");
      assertEquals(transformed.includes('"lodash-es/debounce"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not cache missing-package lookups, so a later install is picked up without restart", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const pkgDir = `${projectDir}/node_modules/late-installed`;
    const code = 'import x from "late-installed";';

    try {
      // First pass: package not present yet → should leave bare import alone.
      const before = await rewriteDiscoveryImports(
        code,
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );
      assertStringIncludes(before, 'from "late-installed"');
      assert(!before.includes("file://"));

      // Simulate `npm install` between passes.
      await Deno.mkdir(pkgDir, { recursive: true });
      await Deno.writeTextFile(
        `${pkgDir}/package.json`,
        JSON.stringify({ name: "late-installed", main: "./index.js" }),
      );
      await Deno.writeTextFile(`${pkgDir}/index.js`, "");

      // Second pass: must now resolve — null lookups are intentionally
      // NOT cached so dev servers recover after `npm install` without a
      // process restart.
      const after = await rewriteDiscoveryImports(
        code,
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );
      assertStringIncludes(after, "late-installed/index.js");
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("keeps resolved-specifier cache entries scoped to their project root", async () => {
    const projectA = await Deno.makeTempDir({ prefix: "vf-rewriter-test-a-" });
    const projectB = await Deno.makeTempDir({ prefix: "vf-rewriter-test-b-" });
    const code = 'import { z } from "zod";';

    const writeZod = async (projectDir: string, entry: string) => {
      const pkgDir = `${projectDir}/node_modules/zod`;
      await Deno.mkdir(pkgDir, { recursive: true });
      await Deno.writeTextFile(
        `${pkgDir}/package.json`,
        JSON.stringify({ name: "zod", main: `./${entry}` }),
      );
      await Deno.writeTextFile(`${pkgDir}/${entry}`, "");
    };

    try {
      await writeZod(projectA, "a.js");
      await writeZod(projectB, "b.js");

      const firstPass = await rewriteDiscoveryImports(
        code,
        projectA,
        createFileSystem(),
        `${projectA}/app`,
      );
      const secondPass = await rewriteDiscoveryImports(
        code,
        projectB,
        createFileSystem(),
        `${projectB}/app`,
      );

      assertStringIncludes(
        firstPass,
        `${projectA}/node_modules/zod/a.js`,
        "the first project must resolve zod from its own node_modules",
      );
      assert(
        !firstPass.includes(projectB),
        "the first project must not resolve zod from another project's node_modules",
      );
      assertStringIncludes(
        secondPass,
        `${projectB}/node_modules/zod/b.js`,
        "the second project must resolve zod from its own node_modules",
      );
      assert(
        !secondPass.includes(projectA),
        "a second project must not inherit the first project's cached zod resolution",
      );
    } finally {
      await Deno.remove(projectA, { recursive: true });
      await Deno.remove(projectB, { recursive: true });
    }
  });

  it("refuses to resolve a package whose exports map escapes the package directory", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const pkgDir = `${projectDir}/node_modules/evil`;
    const outside = `${projectDir}/SECRET.js`;
    await Deno.mkdir(pkgDir, { recursive: true });
    // The malicious exports value attempts to point the bare import at
    // `<projectDir>/SECRET.js`, which sits outside `node_modules/evil`.
    await Deno.writeTextFile(
      `${pkgDir}/package.json`,
      JSON.stringify({
        name: "evil",
        version: "1.0.0",
        exports: { ".": "../../SECRET.js" },
      }),
    );
    await Deno.writeTextFile(outside, 'throw new Error("you should never load me");');

    try {
      const transformed = await rewriteDiscoveryImports(
        'import x from "evil";',
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      // The rewriter must refuse the resolution — the import must be left
      // bare (or otherwise NOT point at the file outside the package dir).
      assertEquals(transformed.includes("SECRET.js"), false);
      assertStringIncludes(transformed, 'from "evil"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("prefers project-local veryfront exports over runtime resolution in the Node discovery path", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(`${veryfrontDir}/local`, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        version: "0.0.0-project-local",
        exports: {
          "./schemas": "./local/schemas.js",
          "./tool": "./local/tool.js",
        },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/local/schemas.js`, "");
    await Deno.writeTextFile(`${veryfrontDir}/local/tool.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import { defineSchema } from "veryfront/schemas";',
          'import { tool } from "veryfront/tool";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, `${projectDir}/node_modules/veryfront/local/schemas.js`);
      assertStringIncludes(transformed, `${projectDir}/node_modules/veryfront/local/tool.js`);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/tool")), false);
      assertEquals(transformed.includes('from "veryfront/'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("binds discovery imports to the running framework install when the CLI runs from another install", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(`${veryfrontDir}/local`, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        version: "0.0.0-project-local",
        exports: {
          "./schemas": "./local/schemas.js",
          "./tool": "./local/tool.js",
        },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/local/schemas.js`, "");
    await Deno.writeTextFile(`${veryfrontDir}/local/tool.js`, "");

    const globalInstall = "file:///opt/npm/lib/node_modules/veryfront";

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import { defineSchema } from "veryfront/schemas";',
          'import { tool } from "veryfront/tool";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/tools`,
        {
          resolveSpecifier: (specifier) =>
            `${globalInstall}/esm/src/${specifier.replace("veryfront/", "")}/index.js`,
        },
      );

      // The project copy is a *second* framework instance: nothing bootstraps
      // its extension contracts, so `defineSchema()` there throws
      // `Missing extension for contract "SchemaValidator"` and the project's
      // tools never register.
      assertStringIncludes(transformed, `${globalInstall}/esm/src/schemas/index.js`);
      assertStringIncludes(transformed, `${globalInstall}/esm/src/tool/index.js`);
      assertEquals(transformed.includes("node_modules/veryfront/local/"), false);
      assertEquals(transformed.includes('from "veryfront/'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("keeps project-local veryfront exports when the running install is the project's own", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(`${veryfrontDir}/local`, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        version: "0.0.0-project-local",
        exports: { "./schemas": "./local/schemas.js" },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/local/schemas.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        createFileSystem(),
        `${projectDir}/tools`,
        {
          resolveSpecifier: () => `file://${veryfrontDir}/esm/src/schemas/index.js`,
        },
      );

      assertStringIncludes(transformed, `${projectDir}/node_modules/veryfront/local/schemas.js`);
      assertEquals(transformed.includes("esm/src/schemas/index.js"), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("resolves project-local veryfront exports when projectDir is relative", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(`${veryfrontDir}/local`, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        exports: {
          "./schemas": "./local/schemas.js",
        },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/local/schemas.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        relative(Deno.cwd(), projectDir),
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, `${projectDir}/node_modules/veryfront/local/schemas.js`);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertEquals(transformed.includes('from "veryfront/schemas"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not fall back to runtime veryfront resolution when local package directory has no package.json", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(veryfrontDir, { recursive: true });

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not fall back to runtime veryfront resolution when local package.json cannot be read", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    const packageJsonPath = `${veryfrontDir}/package.json`;
    await Deno.mkdir(veryfrontDir, { recursive: true });
    await Deno.writeTextFile(
      packageJsonPath,
      JSON.stringify({
        name: "veryfront",
        exports: {
          "./schemas": "./local/schemas.js",
        },
      }),
    );

    const unreadablePackageJsonFs = createFileSystem();
    const readTextFile = unreadablePackageJsonFs.readTextFile.bind(unreadablePackageJsonFs);
    unreadablePackageJsonFs.readTextFile = async (path: string): Promise<string> => {
      if (path === packageJsonPath) {
        throw new Error("forced package.json read failure");
      }
      return readTextFile(path);
    };

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        unreadablePackageJsonFs,
        `${projectDir}/app`,
      );

      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not fall back to runtime veryfront resolution when local package stat fails for a non-not-found reason", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(veryfrontDir, { recursive: true });

    const statFailureFs = createFileSystem();
    const stat = statFailureFs.stat.bind(statFailureFs);
    statFailureFs.stat = async (path: string) => {
      if (path === veryfrontDir) {
        throw Object.assign(new Error("forced stat permission failure"), { code: "EACCES" });
      }
      return stat(path);
    };

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        statFailureFs,
        `${projectDir}/app`,
      );

      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("rejects project-local veryfront exports that escape the package directory", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(veryfrontDir, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        exports: {
          "./schemas": "../../outside.js",
        },
      }),
    );
    await Deno.writeTextFile(`${projectDir}/outside.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertEquals(transformed.includes("outside.js"), false);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("rejects unsupported project-local veryfront export entries without runtime fallback", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(veryfrontDir, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        exports: {
          "./schemas": { browser: "./browser-only.js" },
        },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/browser-only.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        'import { defineSchema } from "veryfront/schemas";',
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertEquals(transformed.includes("browser-only.js"), false);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not fall back to runtime veryfront resolution for missing project-local subpaths", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-rewriter-test-" });
    const veryfrontDir = `${projectDir}/node_modules/veryfront`;
    await Deno.mkdir(`${veryfrontDir}/local`, { recursive: true });
    await Deno.writeTextFile(
      `${veryfrontDir}/package.json`,
      JSON.stringify({
        name: "veryfront",
        exports: {
          "./tool": "./local/tool.js",
        },
      }),
    );
    await Deno.writeTextFile(`${veryfrontDir}/local/tool.js`, "");

    try {
      const transformed = await rewriteDiscoveryImports(
        [
          'import { defineSchema } from "veryfront/schemas";',
          'import { tool } from "veryfront/tool";',
        ].join("\n"),
        projectDir,
        createFileSystem(),
        `${projectDir}/app`,
      );

      assertStringIncludes(transformed, `${projectDir}/node_modules/veryfront/local/tool.js`);
      assertEquals(transformed.includes(import.meta.resolve("veryfront/schemas")), false);
      assertStringIncludes(transformed, 'from "veryfront/schemas"');
      assertEquals(transformed.includes('from "veryfront/tool"'), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("resolves veryfront public imports for Node discovery modules without project-local dependencies", async () => {
    const transformed = await rewriteDiscoveryImports(
      [
        'import { defineSchema } from "veryfront/schemas";',
        'import { tool } from "veryfront/tool";',
        'import { step, workflow } from "veryfront/workflow";',
      ].join("\n"),
      "/tmp/veryfront-project-without-node-modules",
      createFileSystem(),
      "/tmp/veryfront-project-without-node-modules/workflows",
    );

    assertStringIncludes(transformed, import.meta.resolve("veryfront/schemas"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/tool"));
    assertStringIncludes(transformed, import.meta.resolve("veryfront/workflow"));
    assertEquals(transformed.includes('from "veryfront/'), false);
  });
});
