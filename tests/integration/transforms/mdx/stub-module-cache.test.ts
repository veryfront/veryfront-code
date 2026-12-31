import "#veryfront/schemas/_test-setup.ts";

// Relocated from the colocated unit test: createStubModule writes through the
// process-wide local FileSystem singleton, so these cases need a real cache
// directory on disk.

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, readTextFile, remove } from "#veryfront/testing/deno-compat.ts";
import { writeTextFile } from "#veryfront/compat/fs.ts";
import { join, toFileUrl } from "#veryfront/compat/path";
import {
  createStubModule,
  generateStubCode,
} from "#veryfront/transforms/mdx/esm-module-loader/utils/stub-module.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  createModuleFetcherContext,
  fetchAndCacheModule,
} from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/index.ts";

describe("generateStubCode", () => {
  it("generates named exports that throw a MissingModuleError when called", async () => {
    // Evaluated from a real module file rather than a `data:` URL: Bun's test
    // runner rejects a long `data:` dynamic-import specifier (NameTooLong),
    // and the on-disk write is why this case lives in integration.
    const tempDir = await makeTempDir({ prefix: "vf-stub-module-exec-" });

    try {
      const stubPath = join(tempDir, "stub.js");
      await writeTextFile(stubPath, generateStubCode("/path/to/module.js", ["foo"]));
      const stub = await import(toFileUrl(stubPath).href) as { foo: () => unknown };

      const error = assertThrows(
        () => stub.foo(),
        Error,
        "/path/to/module.js",
      ) as Error;
      assertEquals(
        error.name,
        "MissingModuleError",
        "a named stub export must throw, not resolve to undefined",
      );
    } finally {
      await remove(tempDir, { recursive: true });
    }
  });
});

describe("createStubModule", () => {
  it("writes a fail-on-import stub that throws the deferred error", async () => {
    const esmCacheDir = await makeTempDir({ prefix: "vf-stub-module-strict-" });

    try {
      const stubPath = await createStubModule(
        "./missing.js",
        `const load = () => import("./missing.js");`,
        `import("./missing.js")`,
        esmCacheDir,
        {
          failOnImport: true,
          deferredError: { name: "MissingModuleError", message: "boom" },
        },
      );
      assertEquals(typeof stubPath, "string", "a fail-on-import stub must be written");

      const stubCode = await readTextFile(stubPath!);
      assertStringIncludes(
        stubCode,
        `error.name = "MissingModuleError"`,
        "the stub must carry the deferred error name",
      );
      assertStringIncludes(stubCode, `"boom"`, "the stub must carry the deferred error message");

      const error = await assertRejects(
        () => import(`${toFileUrl(stubPath!).href}?test=${crypto.randomUUID()}`),
        Error,
        "boom",
      ) as Error;
      assertEquals(
        error.name,
        "MissingModuleError",
        "importing a fail-on-import stub must throw the deferred error",
      );
    } finally {
      await remove(esmCacheDir, { recursive: true });
    }
  });

  it("writes a permissive fallback stub when failOnImport is omitted", async () => {
    const esmCacheDir = await makeTempDir({ prefix: "vf-stub-module-fallback-" });

    try {
      const stubPath = await createStubModule(
        "./missing.js",
        `import { foo } from "./missing.js";`,
        `from "./missing.js"`,
        esmCacheDir,
      );
      assertEquals(typeof stubPath, "string", "a fallback stub must be written");

      const stubCode = await readTextFile(stubPath!);
      assertStringIncludes(
        stubCode,
        "export default new Proxy",
        "the fallback stub must export a proxy default",
      );
      assertStringIncludes(
        stubCode,
        "export const foo",
        "the fallback stub must re-export the named imports",
      );
    } finally {
      await remove(esmCacheDir, { recursive: true });
    }
  });

  it("keeps fail-on-import and fallback stubs in separate cache files", async () => {
    const esmCacheDir = await makeTempDir({ prefix: "vf-stub-module-collision-" });
    const modulePath = "./missing.js";
    const code = `import { foo } from "./missing.js";`;
    const importStatement = `from "./missing.js"`;

    try {
      const strictPath = await createStubModule(modulePath, code, importStatement, esmCacheDir, {
        failOnImport: true,
        deferredError: { name: "MissingModuleError", message: "boom" },
      });
      const fallbackPath = await createStubModule(modulePath, code, importStatement, esmCacheDir);

      assertNotEquals(
        strictPath,
        fallbackPath,
        "fail-on-import and fallback stubs must not share a cache file",
      );
      assertNotEquals(
        await readTextFile(strictPath!),
        await readTextFile(fallbackPath!),
        "the two stub variants must keep their distinct bodies",
      );
    } finally {
      await remove(esmCacheDir, { recursive: true });
    }
  });
});

describe("transient MDX imports", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (
    const [serveChildViaHttp, suffix] of [
      [false, ""],
      [true, ""],
      [false, "?version=1"],
      [true, "?version=1"],
      [false, "#fragment"],
      [true, "#fragment"],
    ] as const
  ) {
    it(`recovers ./value.js${suffix} after a local transport failure (HTTP parent: ${serveChildViaHttp})`, async () => {
      const esmCacheDir = await makeTempDir({ prefix: "vf-mdx-retry-cache-" });
      const adapter = createMockAdapter();
      const load = `export const load = () => import("./value.js${suffix}");`;
      adapter.fs.files.set("/project/root.ts", `export { load } from "./child.js";`);
      if (!serveChildViaHttp) adapter.fs.files.set("/project/child.ts", load);
      adapter.fs.resolveFile = (path) => {
        const candidate = `/project/${path}.ts`;
        return Promise.resolve(adapter.fs.files.has(candidate) ? candidate : null);
      };
      const render = async () => {
        const ctx = createModuleFetcherContext(esmCacheDir, adapter, "/project", "proj-retry", {
          isLocalProject: true,
        });
        const path = await fetchAndCacheModule("/_vf_modules/root.js", ctx);
        assert(path);
        return await import(toFileUrl(path).href);
      };
      let available = false;
      try {
        await withMockFetch((input) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.pathname === "/_vf_modules/child.js" && serveChildViaHttp) {
            return Promise.resolve(new Response(load));
          }
          assertEquals(url.pathname, "/_vf_modules/value.js");
          if (!available) return Promise.reject(new TypeError("connection refused"));
          return Promise.resolve(new Response(`export const value = "available";`));
        }, async () => {
          const first = await render();
          await assertRejects(
            () => first.load(),
            Error,
            "could not fetch from the local dev server",
          );
          available = true;
          const second = await render();
          assertEquals((await second.load()).value, "available");
        });
      } finally {
        await remove(esmCacheDir, { recursive: true });
      }
    });
  }
});
