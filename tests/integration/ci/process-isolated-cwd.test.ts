import { assertEquals } from "#std/assert";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { fileURLToPath } from "node:url";
import {
  isProcessIsolatedTestFile,
  UNIT_CWD_EXCLUSION_FILES,
} from "../../../scripts/test/suites.ts";

const REPOSITORY_ROOT = new URL("../../../", import.meta.url);
const SCAN_ROOTS = ["cli", "extensions", "react", "src", "tests"];
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
/** Short-lived CLI copies the startup tests write and delete while this scan runs. */
const STARTUP_COPIES = "cli/__tests__/fixtures/startup-copies";
const SOURCE_FILE = /\.(?:ts|tsx|js|mjs)$/;
const TEST_FILE = /\.test\.tsx?$/;
/** Any call that changes the working directory, directly or through a wrapper. */
const CWD_CHANGE_CALL = /\bchdir\(|\bwithCwd\(/;
/** A module that defines a working-directory wrapper rather than using one. */
const CWD_WRAPPER_DEFINITION = /\bexport\s+(?:async\s+)?function\s+(?:chdir|withCwd)\b/;
const MODULE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/** Test files that change the working directory and still share a process on purpose. */
const SHARED_PROCESS_EXCEPTIONS = new Set([
  // Changes the working directory only under Bun; under Deno the case returns first.
  "tests/integration/runtime/compat/react-paths.test.ts",
  // Run as a pair in their own suite to prove the cross-file working-directory lock.
  ...UNIT_CWD_EXCLUSION_FILES,
]);

async function collectSourceFiles(directory: string, files: string[]): Promise<void> {
  for await (const entry of Deno.readDir(new URL(`${directory}/`, REPOSITORY_ROOT))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && path !== STARTUP_COPIES) {
        await collectSourceFiles(path, files);
      }
    } else if (entry.isFile && SOURCE_FILE.test(entry.name)) {
      files.push(path);
    }
  }
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function createResolver(importMap: Record<string, string>, files: ReadonlySet<string>) {
  const prefixes = Object.keys(importMap)
    .filter((key) => key.endsWith("/"))
    .sort((left, right) => right.length - left.length);
  return (specifier: string, from: string): string | null => {
    let target: string | undefined;
    if (specifier.startsWith(".")) {
      target = `${from.slice(0, from.lastIndexOf("/"))}/${specifier}`;
    } else if (Object.hasOwn(importMap, specifier)) {
      target = importMap[specifier];
    } else {
      const prefix = prefixes.find((key) => specifier.startsWith(key));
      if (prefix) target = importMap[prefix] + specifier.slice(prefix.length);
    }
    if (target === undefined) return null;
    const path = normalize(target);
    return files.has(path) ? path : null;
  };
}

/**
 * Test files whose module graph can change the working directory.
 *
 * A module changes it when it calls `Deno.chdir`, `process.chdir`
 * or any wrapper named `chdir`, or calls `withCwd`. Modules that only define such a
 * wrapper are not counted, so importing them for other exports is fine; a
 * test that calls the wrapper is still caught by its own source. Static and
 * dynamic imports both count, because a dynamically imported command runs in
 * the same process.
 */
async function findCwdChangingTestFiles(): Promise<string[]> {
  const paths: string[] = [];
  for (const root of SCAN_ROOTS) await collectSourceFiles(root, paths);
  const files = new Set(paths);
  const config = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", REPOSITORY_ROOT)),
  ) as { imports: Record<string, string> };
  const resolve = createResolver(config.imports, files);

  const importers = new Map<string, string[]>();
  const changing = new Set<string>();
  for (const path of paths) {
    const source = await Deno.readTextFile(new URL(path, REPOSITORY_ROOT));
    const isTest = TEST_FILE.test(path);
    if (
      CWD_CHANGE_CALL.test(source) &&
      (isTest || !CWD_WRAPPER_DEFINITION.test(source))
    ) {
      changing.add(path);
    }
    for (const [, specifier] of source.matchAll(MODULE_SPECIFIER)) {
      const dependency = resolve(specifier!, path);
      if (dependency === null) continue;
      const list = importers.get(dependency) ?? [];
      list.push(path);
      importers.set(dependency, list);
    }
  }

  const pending = [...changing];
  while (pending.length > 0) {
    for (const importer of importers.get(pending.pop()!) ?? []) {
      if (changing.has(importer)) continue;
      changing.add(importer);
      pending.push(importer);
    }
  }
  return [...changing].filter((path) => TEST_FILE.test(path)).sort();
}

Deno.test("every Deno test file that can change the working directory runs in its own process", async () => {
  const unisolated = (await findCwdChangingTestFiles()).filter((file) =>
    !SHARED_PROCESS_EXCEPTIONS.has(file) && !isProcessIsolatedTestFile(file)
  );
  assertEquals(unisolated, []);
});

Deno.test("the working-directory scan follows wrappers and the commands that call them", async () => {
  const changing = new Set(await findCwdChangingTestFiles());
  for (
    const file of [
      // Calls the `chdir` wrapper from #cli/process-lifecycle.
      "tests/integration/cli/integration/init-handler-json.test.ts",
      // Runs `init --deploy`, which changes into the new project.
      "cli/commands/deploy/command.integration.test.ts",
      // Calls Deno.chdir directly.
      "tests/integration/cli/commands/unlinked-project.test.ts",
      // Calls withCwd.
      "tests/integration/cli/integration/exit-after-output.test.ts",
    ]
  ) {
    assertEquals(changing.has(file), true, file);
  }
});

Deno.test("the working-directory scan ignores CLI copies that other tests create and delete", async () => {
  const copies = fileURLToPath(new URL(`${STARTUP_COPIES}/`, REPOSITORY_ROOT));
  await Deno.mkdir(copies, { recursive: true });
  const copy = await makeTempDirWithOptions({ dir: copies, prefix: "case-" });
  try {
    await Deno.writeTextFile(`${copy}/router.ts`, "export {};\n");
    const files: string[] = [];
    await collectSourceFiles("cli/__tests__", files);
    assertEquals(files.filter((file) => file.startsWith(`${STARTUP_COPIES}/`)), []);
  } finally {
    await Deno.remove(copy, { recursive: true });
  }
});
