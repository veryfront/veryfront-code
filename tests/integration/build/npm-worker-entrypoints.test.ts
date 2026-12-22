import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import {
  finalizeNpmWorkerEntrypoints,
  NPM_WORKER_ENTRYPOINTS,
} from "../../../scripts/build/npm-worker-entrypoints.ts";

Deno.test("npm worker finalization rejects missing compiled worker", async () => {
  const root = await makeTempDir();
  try {
    await assertRejects(
      () => finalizeNpmWorkerEntrypoints(root, { exports: {} }),
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("npm worker stays compiled without a public export", async () => {
  const root = await makeTempDir();
  try {
    const exports: Record<string, unknown> = { ".": { import: "./esm/src/index.js" } };
    for (const entry of NPM_WORKER_ENTRYPOINTS) {
      const compiled = entry.path.replace(/^\.\//, "").replace(/\.ts$/, ".js");
      await Deno.mkdir(`${root}/esm/${compiled.slice(0, compiled.lastIndexOf("/"))}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${root}/esm/${compiled}`, "export {};");
      exports[entry.name] = { import: `./esm/${compiled}` };
    }
    const pkg: { exports: Record<string, unknown>; dependencies: Record<string, string> } = {
      dependencies: { "@veryfront/ext-parser-babel": "unpublished-rc", zod: "4.3.6" },
      exports,
    };
    await finalizeNpmWorkerEntrypoints(root, pkg);
    assertEquals(Object.keys(pkg.exports), ["."]);
    assertEquals(pkg.dependencies, { zod: "4.3.6" });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("npm worker finalization rejects a directory in place of the worker", async () => {
  const root = await makeTempDir();
  try {
    await Deno.mkdir(`${root}/esm/src/config/declarative-evaluator-worker-entry.js`, {
      recursive: true,
    });
    await assertRejects(
      () => finalizeNpmWorkerEntrypoints(root, { exports: {} }),
      Error,
      "Compiled worker entry missing: src/config/declarative-evaluator-worker-entry.js",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("npm worker finalization reports the first invalid worker in declared order", async () => {
  const root = await makeTempDir();
  const stat = Deno.stat;
  try {
    // The first entry is invalid but slow to stat; the second is missing and
    // fails fast. The reported error must not depend on which stat settles first.
    await Deno.mkdir(`${root}/esm/src/config/declarative-evaluator-worker-entry.js`, {
      recursive: true,
    });
    Deno.stat = async (path) => {
      if (String(path).includes("declarative-evaluator-worker-entry")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return await stat(path);
    };
    await assertRejects(
      () => finalizeNpmWorkerEntrypoints(root, { exports: {} }),
      Error,
      "Compiled worker entry missing: src/config/declarative-evaluator-worker-entry.js",
    );
  } finally {
    Deno.stat = stat;
    await Deno.remove(root, { recursive: true });
  }
});
