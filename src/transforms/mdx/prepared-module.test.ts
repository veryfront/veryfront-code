import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { VeryfrontError } from "#veryfront/errors";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { RuntimeModuleReference } from "#veryfront/platform/adapters/base.ts";
import { MDXRenderer } from "./index.ts";

describe("prepared MDX modules", () => {
  it("retains the layout alias emitted by older prepared modules", async () => {
    const Layout = () => null;
    const Content = () => null;
    const adapter = createMockAdapter();
    Object.defineProperty(adapter, "moduleLoader", {
      value: {
        importModule: async () => ({ default: Content, __vfLayout: Layout }),
      },
    });
    const renderer = new MDXRenderer();
    try {
      const module = await renderer.loadModuleESM("", {
        adapter,
        sourcePath: "/project/layout.mdx",
      });
      assertStrictEquals(module.MDXLayout, Layout);
      assertStrictEquals(module.default, Content);
    } finally {
      renderer.clearCache();
    }
  });
  it("requires source identity and imports the prepared module without evaluating inline code", async () => {
    const module = { default: () => null };
    const references: RuntimeModuleReference[] = [];
    const adapter = createMockAdapter();
    Object.defineProperty(adapter, "moduleLoader", {
      value: {
        importModule: async (reference: RuntimeModuleReference) => {
          references.push(reference);
          return module;
        },
      },
    });
    const renderer = new MDXRenderer();
    try {
      const error = await assertRejects(
        () => renderer.loadModuleESM("export default 1;", { adapter }),
        Error,
        "sourcePath",
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertStrictEquals(
        await renderer.loadModuleESM('throw new Error("not prepared");', {
          adapter,
          sourcePath: "/project/app/page.mdx",
        }),
        module,
      );
      assertEquals(references, [{ kind: "source", path: "/project/app/page.mdx" }]);
    } finally {
      renderer.clearCache();
    }
  });

  it("stops waiting for a prepared module when the render is aborted", async () => {
    // Evaluation that never settles, like a module blocked in a top-level await.
    let imports = 0;
    const adapter = createMockAdapter();
    Object.defineProperty(adapter, "moduleLoader", {
      value: {
        importModule: () => {
          imports++;
          return new Promise<never>(() => {});
        },
      },
    });
    const renderer = new MDXRenderer();
    try {
      const controller = new AbortController();
      const reason = new Error("render cancelled");
      const pending = renderer.loadModuleESM("", {
        adapter,
        sourcePath: "/project/app/page.mdx",
        signal: controller.signal,
      });
      controller.abort(reason);
      assertStrictEquals(await pending.catch((error: unknown) => error), reason);
      assertEquals(imports, 1);

      // An already aborted render does not start the import at all.
      assertStrictEquals(
        await renderer.loadModuleESM("", {
          adapter,
          sourcePath: "/project/app/page.mdx",
          signal: controller.signal,
        }).catch((error: unknown) => error),
        reason,
      );
      assertEquals(imports, 1);
    } finally {
      renderer.clearCache();
    }
  });

  it("stops waiting for a dependency snapshot when the render is aborted", async () => {
    // A package metadata read or snapshot-store write that never settles.
    let lookups = 0;
    const renderer = new MDXRenderer(() => {
      lookups++;
      return new Promise<never>(() => {});
    });
    try {
      const controller = new AbortController();
      const reason = new Error("render cancelled");
      const pending = renderer.loadModuleESM("export default 1;", {
        projectDir: "/project",
        signal: controller.signal,
      });
      controller.abort(reason);
      assertStrictEquals(await pending.catch((error: unknown) => error), reason);
      assertEquals(lookups, 1);
    } finally {
      renderer.clearCache();
    }
  });
});
