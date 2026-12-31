import "#veryfront/schemas/_test-setup.ts";
import { dirname } from "#veryfront/compat/path";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { exists, mkdir, readTextFile, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  type CopyImportResolver,
  rewriteMdxProjectFileImports,
} from "#veryfront/transforms/mdx/esm-module-loader/import-transformer.ts";

describe("rewriteMdxProjectFileImports", () => {
  /** Rewrite a page's import of `specifier`, a path in a project with these files. */
  async function rewriteImport(
    specifier: string,
    files: Record<string, string>,
    { statement = (address) => `import { value } from "${address}";`, runtimeResolver }: {
      statement?: (address: string) => string;
      runtimeResolver?: (projectDir: string) => CopyImportResolver;
    } = {},
  ): Promise<{ result: string; address: string }> {
    return await withTempDir(async (projectDir) => {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(`${projectDir}/${path}`), { recursive: true });
        await writeTextFile(`${projectDir}/${path}`, content);
      }
      await mkdir(`${projectDir}/.cache`, { recursive: true });
      const address = `file://${projectDir}/${specifier}`;
      return {
        address,
        result: await rewriteMdxProjectFileImports(
          statement(address),
          projectDir,
          `${projectDir}/.cache`,
          await runtime.get(),
          runtimeResolver?.(projectDir),
        ),
      };
    });
  }
  const NESTED = `import { more } from "./more.ts";\nexport const value = more;`;

  it("sends files that need other project files through the module loader", async () => {
    for (
      const [specifier, files, expected] of [
        ["lib/a.ts", { "lib/a.ts": NESTED }, "lib/a.ts.js"],
        ["lib/a.ts", { "lib/a.ts": `export * from "@/lib/more.ts";` }, "lib/a.ts.js"],
        ["lib/a.js", { "lib/a.js": NESTED, "lib/a.ts": "" }, "lib/a.js.js"],
        ["lib/a.tsx", { "lib/a.tsx": `import "..";` }, "lib/a.tsx.js"],
        ["lib/a.js", { "lib/a.ts": "" }, "lib/a.js"],
        ["lib/a", { "lib/a.ts": "" }, "lib/a.js"],
        ["lib/a", { "lib/a/index.ts": "" }, "lib/a.js"],
      ] as [string, Record<string, string>, string][]
    ) {
      const { result } = await rewriteImport(specifier, files);
      assertEquals(result, `import { value } from "/_vf_modules/${expected}";`);
    }
  });

  it("leaves every other file import as it is", async () => {
    for (
      const [specifier, content] of [
        ["lib/a.ts", `export const value = "a";`],
        ["lib/a.ts", `import fs from "fs";\nexport const value = fs;`],
        ["lib/a.ts", `import type { More } from "./more.ts";\nexport const value = "a";`],
        ["lib/a.ts", `export const value = () => import("./more.ts");`],
        ["lib/a.ts", `import { more } from "./more.ts"; export const = ;`],
        ["lib/a.mjs", NESTED],
        ["lib/a.ts?raw", NESTED],
        ["node_modules/pkg/index.js", NESTED],
        ["_veryfront/a.ts", NESTED],
        ["../outside.ts", NESTED],
      ] as const
    ) {
      const files = specifier.startsWith("..") ? {} : { [specifier.split("?")[0]!]: content };
      const { result, address } = await rewriteImport(specifier, files);
      assertEquals(result, `import { value } from "${address}";`);
    }
    const { result, address } = await rewriteImport(
      "lib/a.ts",
      { "lib/a.ts": NESTED },
      { statement: (address) => `export const load = () => import("${address}");` },
    );
    assertEquals(result, `export const load = () => import("${address}");`);
  });

  it("leaves imports that the runtime resolves from the cache by itself", async () => {
    // Stands in for a runtime that maps `@/` and adds missing extensions, such
    // as Bun with `tsconfig.json` paths, or Deno with an import map.
    const paths = (projectDir: string): CopyImportResolver => async (specifier) => {
      if (specifier.startsWith("@/")) return await exists(`${projectDir}/${specifier.slice(2)}`);
      return specifier.startsWith("/") && await exists(`${specifier}.ts`);
    };
    const more = { "lib/more.ts": `export const more = "more";` };
    const alias = `import { more } from "@/lib/more.ts";\nexport const value = more;`;
    for (
      const [specifier, files] of [
        ["lib/a.ts", { "lib/a.ts": alias, ...more }],
        ["lib/more", more],
      ] as [string, Record<string, string>][]
    ) {
      const { result, address } = await rewriteImport(specifier, files, { runtimeResolver: paths });
      assertEquals(result, `import { value } from "${address}";`);
    }

    for (
      const files of [
        // The mapped file is missing.
        { "lib/a.ts": alias },
        // The relative import still can't resolve from the cache.
        { "lib/a.ts": `import "./more.ts";\n${alias}`, ...more },
      ] as Record<string, string>[]
    ) {
      const { result } = await rewriteImport("lib/a.ts", files, { runtimeResolver: paths });
      assertEquals(result, `import { value } from "/_vf_modules/lib/a.ts.js";`);
    }
  });

  it("decodes escaped file addresses only when a static project import needs the loader", async () => {
    const more = { "lib/more.ts": `export const more = "more";` };
    for (
      const [specifier, path] of [
        ["lib/a%20b.ts", "lib/a b.ts"],
        ["lib/gr%C3%B6%C3%9Fe.ts", "lib/größe.ts"],
      ] as const
    ) {
      for (
        const source of [
          `export { more } from "@/lib/more.ts";`,
          `export { more } from "./more";`,
        ]
      ) {
        const { result } = await rewriteImport(specifier, { [path]: source, ...more });
        assertEquals(result, `import { value } from "/_vf_modules/${path}.js";`);
      }
      const { result, address } = await rewriteImport(specifier, { [path]: NESTED, ...more });
      assertEquals(result, `import { value } from "${address}";`);
    }
  });

  it("checks a nested Deno alias in the scope of its importer", async () => {
    const files = {
      "deno.json": JSON.stringify({ scopes: { "./lib/sub/": { "@/": "./mapped/" } } }),
      "lib/a b.ts": 'export { value } from "./sub/mid.ts";',
      "lib/sub/mid.ts": 'export { value } from "@/value.ts";',
    };
    const { result, address } = await rewriteImport("lib/a%20b.ts", {
      ...files,
      "mapped/value.ts": 'export const value = "scoped";',
    });
    assertEquals(result, `import { value } from "${address}";`);
    const missing = await rewriteImport("lib/a%20b.ts", files);
    assertEquals(missing.result, `import { value } from "/_vf_modules/lib/a b.ts.js";`);
  });

  it("follows the relative imports of escaped files that load in place", async () => {
    const more = { "lib/more.ts": `export const more = "more";` };
    const mid = (source: string) => ({
      "lib/a b.ts": `import { more } from "./mid.ts";\nexport const value = more;`,
      "lib/mid.ts": source,
      ...more,
    });
    for (
      const files of [
        mid(`export { more } from "@/lib/more.ts";`),
        mid(`export { more } from "./more";`),
        mid(`import "./a b.ts";\nexport { more } from "@/lib/more.ts";`),
      ]
    ) {
      const { result } = await rewriteImport("lib/a%20b.ts", files);
      assertEquals(result, `import { value } from "/_vf_modules/lib/a b.ts.js";`);
    }
    for (
      const files of [
        mid(`export { more } from "./more.ts";`),
        // A cycle with nothing the runtime can't resolve stays in place.
        mid(`import "./a b.ts";\nexport { more } from "./more.ts";`),
        mid(`export const load = () => import("@/lib/more.ts");`),
      ]
    ) {
      const { result, address } = await rewriteImport("lib/a%20b.ts", files);
      assertEquals(result, `import { value } from "${address}";`);
    }
  });

  it("routes nested MDX and unresolved imports in ES modules through the loader", async () => {
    for (
      const [file, source] of [
        ["more.mdx", "# More"],
        ["mid.mjs", 'export * from "@/lib/more.ts";'],
      ] as const
    ) {
      const { result } = await rewriteImport("lib/a%20b.ts", {
        "lib/a b.ts": `import "./${file}";`,
        [`lib/${file}`]: source,
      });
      assertEquals(result, `import { value } from "/_vf_modules/lib/a b.ts.js";`);
    }
  });

  it("leaves an escaped file in place when its graph is larger than the loader admits", async () => {
    const files: Record<string, string> = {};
    const imports: string[] = [];
    for (let index = 0; index <= 500; index++) {
      imports.push(`import "./f${index}.ts";`);
      files[`lib/f${index}.ts`] = index === 500 ? `import "@/lib/missing.ts";` : "";
    }
    files["lib/a b.ts"] = `${imports.join("\n")}\nexport const value = "a";`;
    const { result, address } = await rewriteImport("lib/a%20b.ts", files);
    assertEquals(result, `import { value } from "${address}";`);
  });

  it("gives escaped files the module loader address that unescaped ones get", async () => {
    for (
      const [specifier, files, expected] of [
        ["lib/a%20b.js", { "lib/a b.ts": "" }, "lib/a b.js"],
        ["lib/a%20b", { "lib/a b.ts": "" }, "lib/a b.js"],
        ["lib/a%20b", { "lib/a b/index.ts": "" }, "lib/a b.js"],
        ["lib/a%20b.ts", { "lib/a%20b.ts": "" }, "lib/a b.ts.js"],
        ["lib/a%20b.mdx", { "lib/a b.mdx": "# A" }, "lib/a b.mdx.js"],
      ] as [string, Record<string, string>, string][]
    ) {
      const { result } = await rewriteImport(specifier, files);
      assertEquals(result, `import { value } from "/_vf_modules/${expected}";`);
    }
  });

  it("keeps ambiguous escaped file addresses with the runtime", async () => {
    for (const character of ["#", "?", "%", "'", '"', "\\"]) {
      const path = `lib/a${character}b.ts`;
      const specifier = `lib/a${encodeURIComponent(character).replace("'", "%27")}b.ts`;
      // Some characters are invalid in Windows filenames. The encoded
      // address itself must still stay with the runtime on every platform.
      const files = ["\\", '"', "?"].includes(character)
        ? {}
        : { [path]: `export * from "@/lib/more.ts";` };
      const { result, address } = await rewriteImport(specifier, files);
      assertEquals(result, `import { value } from "${address}";`);
    }
  });

  it("replaces an unexpected resolver file in the cache", async () => {
    await withTempDir(async (projectDir) => {
      const cacheDir = `${projectDir}/.cache`;
      const resolverPath = `${cacheDir}/resolve-import.mjs`;
      await mkdir(cacheDir, { recursive: true });
      await mkdir(`${projectDir}/lib`, { recursive: true });
      await writeTextFile(resolverPath, `export const resolve = () => import.meta.url;`);
      await writeTextFile(`${projectDir}/lib/a.ts`, NESTED);
      const result = await rewriteMdxProjectFileImports(
        `import "file://${projectDir}/lib/a.ts";`,
        projectDir,
        cacheDir,
        await runtime.get(),
      );
      assertEquals(result, `import "/_vf_modules/lib/a.ts.js";`);
      assertStringIncludes(await readTextFile(resolverPath), "import.meta.resolve(specifier)");
    });
  });
});
