import "#veryfront/schemas/_test-setup.ts";
import { dirname } from "#veryfront/compat/path";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { rewriteMdxProjectFileImports } from "#veryfront/transforms/mdx/esm-module-loader/import-transformer.ts";

describe("rewriteMdxProjectFileImports", () => {
  /** Rewrite a page's import of `specifier`, a path in a project with these files. */
  async function rewriteImport(
    specifier: string,
    files: Record<string, string>,
    statement = (address: string) => `import { value } from "${address}";`,
  ): Promise<{ result: string; address: string }> {
    return await withTempDir(async (projectDir) => {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(`${projectDir}/${path}`), { recursive: true });
        await writeTextFile(`${projectDir}/${path}`, content);
      }
      const address = `file://${projectDir}/${specifier}`;
      return {
        address,
        result: await rewriteMdxProjectFileImports(
          statement(address),
          projectDir,
          await runtime.get(),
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
        ["lib/a%20b.ts", NESTED],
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
      (address) => `export const load = () => import("${address}");`,
    );
    assertEquals(result, `export const load = () => import("${address}");`);
  });
});
