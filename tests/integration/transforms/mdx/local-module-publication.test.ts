import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  makeTempDir,
  readDir,
  readTextFile,
  remove,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import {
  getLocalFs,
  publishLocalModule,
} from "#veryfront/transforms/mdx/esm-module-loader/cache/local-fs.ts";

describe("publishLocalModule", () => {
  for (const failure of ["write", "rename"] as const) {
    it(`preserves the published module and clears staging after a ${failure} failure`, async () => {
      const directory = await makeTempDir({ prefix: "vf-module-publication-" });
      const target = join(directory, "module.mjs");
      const originalCode = "export const value = 1;";
      await writeTextFile(target, originalCode);
      const fs = getLocalFs();
      const originalWrite = fs.writeTextFile;
      const originalRename = fs.rename;
      if (failure === "write") {
        fs.writeTextFile = async (path) => {
          await originalWrite.call(fs, path, "partial");
          throw new Error("Synthetic write failure");
        };
      } else {
        fs.rename = () => Promise.reject(new Error("Synthetic rename failure"));
      }
      try {
        await assertRejects(
          () => publishLocalModule(target, "export const value = 2;"),
          Error,
          `Synthetic ${failure} failure`,
        );
        assertEquals(await readTextFile(target), originalCode);
        const names: string[] = [];
        for await (const entry of readDir(directory)) names.push(entry.name);
        assertEquals(names, ["module.mjs"]);
      } finally {
        fs.writeTextFile = originalWrite;
        fs.rename = originalRename;
        await remove(directory, { recursive: true });
      }
    });
  }
});
