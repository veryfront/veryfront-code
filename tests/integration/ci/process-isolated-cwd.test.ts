import { assertEquals } from "#std/assert";
import { isProcessIsolatedTestFile } from "../../../scripts/test/suites.ts";

const REPOSITORY_ROOT = new URL("../../../", import.meta.url);
const CWD_CHANGE_PATTERN = /\b(?:Deno|process)\.chdir\(|\bwithCwd\(/;
const SCAN_ROOTS = ["cli", "extensions", "react", "src", "tests"];
const SKIPPED_DIRECTORIES = new Set(["node_modules", "fixtures", ".git"]);
/** Files that change the working directory only on runtimes other than Deno. */
const NON_DENO_CWD_CHANGES = new Set([
  // Changes the working directory only under Bun; under Deno the case returns first.
  "tests/integration/runtime/compat/react-paths.test.ts",
]);

async function collectTestFiles(directory: string, files: string[]): Promise<void> {
  for await (const entry of Deno.readDir(new URL(`${directory}/`, REPOSITORY_ROOT))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) await collectTestFiles(path, files);
    } else if (entry.isFile && /\.test\.tsx?$/.test(entry.name)) {
      files.push(path);
    }
  }
}

Deno.test("every Deno test file that changes the working directory runs in its own process", async () => {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) await collectTestFiles(root, files);

  const unisolated: string[] = [];
  for (const file of files.sort()) {
    if (NON_DENO_CWD_CHANGES.has(file) || isProcessIsolatedTestFile(file)) continue;
    const source = await Deno.readTextFile(new URL(file, REPOSITORY_ROOT));
    if (CWD_CHANGE_PATTERN.test(source)) unisolated.push(file);
  }

  assertEquals(unisolated, []);
});
