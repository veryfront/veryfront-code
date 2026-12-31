import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertLogicalCaptureImports, captureResolvedModule } from "./captured-module.ts";
import { createModuleFetcherContext } from "./index.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { ModuleSourceCapture } from "#veryfront/transforms/esm/module-source-capture.ts";
import { DENO_CONFIG_STUB_CODE } from "#veryfront/transforms/pipeline/stages/ssr-vf-modules/constants.ts";
import { resolve, toFileUrl } from "#veryfront/compat/path";

describe("synthetic framework capture", () => {
  it("deduplicates immutable configuration without invoking dependency resolution", async () => {
    const capture = new ModuleSourceCapture({ maxEntries: 1, maxBytes: 1024 * 1024 });
    const adapter = createMockAdapter();
    const root = resolve("virtual-capture");
    const context = createModuleFetcherContext(root, adapter, root, "capture-test");
    const dependency = () => {
      throw new Error("Synthetic configuration has no dependencies");
    };
    const path = await captureResolvedModule(
      "_vf_modules/_veryfront/_deno-config.js",
      context,
      dependency,
      capture,
    );
    const repeated = await captureResolvedModule(
      "_vf_modules/_veryfront/_deno-config.js",
      context,
      dependency,
      capture,
    );
    assertEquals(path, repeated, "a synthetic module keeps one canonical identity");
    assertEquals(capture.take(), [{ url: toFileUrl(path!).href, source: DENO_CONFIG_STUB_CODE }]);
    assertEquals(adapter.fs.files.size, 0, "capture does not write an executable file");
  });

  it("reports an oversized synthetic module at the capture owner's boundary", async () => {
    const capture = new ModuleSourceCapture({ maxEntries: 1, maxBytes: 8 });
    const root = resolve("virtual-capture");
    await captureResolvedModule(
      "_vf_modules/_veryfront/_deno-config.js",
      createModuleFetcherContext(root, createMockAdapter(), root, "capture-test"),
      () => {
        throw new Error("Synthetic configuration has no dependencies");
      },
      capture,
    );
    assertThrows(() => capture.take(), Error, "byte budget");
  });
});

describe("captured module cancellation", () => {
  it("stops after the source read when the resolution is cancelled", async () => {
    const capture = new ModuleSourceCapture({ maxEntries: 8, maxBytes: 1024 * 1024 });
    const adapter = createMockAdapter();
    const root = resolve("virtual-capture");
    const sourcePath = `${root}/page.ts`;
    adapter.fs.files.set(sourcePath, "export const page = 1;");
    const resolveStarted = Promise.withResolvers<void>();
    const releaseResolve = Promise.withResolvers<void>();
    // A slow project source lookup, like a remote project file listing.
    Object.defineProperty(adapter.fs, "resolveFile", {
      value: async (basePath: string) => {
        resolveStarted.resolve();
        await releaseResolve.promise;
        return basePath === "page" ? sourcePath : null;
      },
    });
    const controller = new AbortController();
    const reason = new Error("render cancelled");
    let dependencies = 0;

    const pending = captureResolvedModule(
      "_vf_modules/page.js",
      createModuleFetcherContext(root, adapter, root, "capture-test"),
      () => {
        dependencies++;
        return Promise.resolve(null);
      },
      capture,
      "",
      controller.signal,
    );
    await resolveStarted.promise;
    controller.abort(reason);
    releaseResolve.resolve();

    assertStrictEquals(await pending.catch((error: unknown) => error), reason);
    assertEquals(capture.take(), [], "a cancelled resolution records no module");
    assertEquals(dependencies, 0);
  });

  it("does not start a resolution that is already cancelled", async () => {
    const capture = new ModuleSourceCapture({ maxEntries: 1, maxBytes: 1024 * 1024 });
    const root = resolve("virtual-capture");
    const reason = new Error("render cancelled");
    const error = await captureResolvedModule(
      "_vf_modules/_veryfront/_deno-config.js",
      createModuleFetcherContext(root, createMockAdapter(), root, "capture-test"),
      () => Promise.resolve(null),
      capture,
      "",
      AbortSignal.abort(reason),
    ).catch((caught: unknown) => caught);
    assertStrictEquals(error, reason);
    assertEquals(capture.take(), []);
  });
});

describe("logical capture imports", () => {
  it("allows inert file URL text and logical references", async () => {
    await assertLogicalCaptureImports(
      'const label = "file:///inert.mjs"; import "react"; import "node:fs"; import "/_vf_modules/page.js";',
      false,
    );
  });

  it("rejects raw file URLs even when relative project imports are enabled", async () => {
    for (
      const specifier of ["file:///uncaptured.mjs", "FILE:///uncaptured.mjs", "/uncaptured.mjs"]
    ) {
      await assertRejects(
        () => assertLogicalCaptureImports(`import ${JSON.stringify(specifier)};`, true),
        Error,
        "Unscoped file import",
      );
    }
  });

  it("requires a scoped module base for relative imports", async () => {
    await assertLogicalCaptureImports('export * from "../child.js";', true);
    await assertRejects(
      () => assertLogicalCaptureImports('export * from "../child.js";', false),
      Error,
      "Unscoped file import",
    );
  });
});

it("captures filename defaults for source-qualified modules", async () => {
  const capture = new ModuleSourceCapture({ maxEntries: 8, maxBytes: 1024 * 1024 });
  const adapter = createMockAdapter();
  const root = resolve("virtual-capture");
  adapter.fs.files.set(`${root}/Widget.ts`, "export const Widget = 1;");
  const path = await captureResolvedModule(
    "_vf_modules/Widget.ts.js",
    createModuleFetcherContext(root, adapter, root, "capture-test"),
    () => Promise.resolve(null),
    capture,
  );
  const modules = capture.take();
  assertEquals(modules.length, 2);
  assertExists(path);
  const captured = modules[1];
  assertExists(captured);
  assertEquals(captured.url, toFileUrl(path).href);
  assertEquals(captured.source.includes("Widget as default"), true);
});
