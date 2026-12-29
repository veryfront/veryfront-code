import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  BrowserModuleEncodingError,
  createBrowserImportPatternResolver,
} from "./browser-import-patterns.ts";

describe("browser import patterns", () => {
  it("does not read extensionless files outside the requested pattern", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/widgets/Map.ts", "export default 1;");
    adapter.fs.byteFiles.set("/project/widgets/Binary", new Uint8Array([0xff]));
    const reads: string[] = [];
    const resolve = createBrowserImportPatternResolver(
      "/project/app/page.ts",
      "/project",
      adapter,
      async (path) => {
        reads.push(path);
        return new TextDecoder("utf-8", { fatal: true }).decode(
          await adapter.fs.readFileBytes!(path),
        );
      },
      () => {},
    );
    assertEquals(await resolve(["../widgets/", ".js"]), [
      { specifier: "../widgets/Map.js", path: "../widgets/Map.ts" },
    ]);
    assertEquals(reads, ["/project/widgets/Map.ts"]);
  });

  it("only treats encoding failures as non-script candidates", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/widgets/plain", "export default 1;");
    for (
      const error of [
        new BrowserModuleEncodingError("encoding"),
        new Error("filesystem"),
        new RangeError("budget"),
        new TypeError("reader"),
      ]
    ) {
      const resolve = createBrowserImportPatternResolver(
        "/project/app/page.ts",
        "/project",
        adapter,
        () => Promise.reject(error),
        () => {},
      );
      if (error instanceof BrowserModuleEncodingError) {
        assertEquals(await resolve(["../widgets/", ""]), []);
      } else {
        await assertRejects(
          () => resolve(["../widgets/", ""]),
          error.constructor as typeof Error,
          error.message,
        );
      }
    }
  });

  it("keeps extensionless scripts whose addresses match the requested pattern", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/widgets/plain", "export default 1;");
    const resolve = createBrowserImportPatternResolver(
      "/project/app/page.ts",
      "/project",
      adapter,
      (path) => adapter.fs.readFile(path),
      () => {},
    );
    assertEquals(await resolve(["../widgets/pl", ""]), [
      { specifier: "../widgets/plain", path: "../widgets/plain" },
    ]);
  });

  it("matches virtual script addresses and excludes server-only targets", async () => {
    const adapter = createMockAdapter();
    for (
      const [path, source] of [
        ["Map.tsx", 'export const marker = "map";'],
        ["nested/Other.ts", "export default 1;"],
        ["Private.server.ts", '"use server"; export const secret = 1;'],
        ["Secrets.ts", 'import "server-only"; export default 1;'],
        ["Text.txt", "not a script"],
        ["Map.test.ts", 'export const fixture = "PRIVATE_FIXTURE";'],
        ["route.config.ts", 'export const config = "PRIVATE_CONFIG";'],
      ] as const
    ) adapter.fs.files.set("/project/widgets/" + path, source);
    const resolve = createBrowserImportPatternResolver(
      "/project/app/page.ts",
      "/project",
      adapter,
      (path) => adapter.fs.readFile(path),
      () => {},
    );
    assertEquals(await resolve(["../widgets/", ".js"]), [
      { specifier: "../widgets/Map.js", path: "../widgets/Map.tsx" },
      { specifier: "../widgets/nested/Other.js", path: "../widgets/nested/Other.ts" },
    ]);
    assertEquals(await resolve(["../../outside/", ".js"]), []);
  });

  it("inherits client entry boundaries while rejecting server-only colocated targets", async () => {
    const adapter = createMockAdapter();
    for (
      const [path, source] of [
        ["Map.tsx", 'export const marker = "map";'],
        ["Private.server.ts", '"use server"; export const secret = 1;'],
        ["Server.ts", '"use server"; export const secret = 1;'],
        ["Action.ts", 'export async function action() { "use server"; }'],
        ["Secrets.ts", 'import "server-only"; export default 1;'],
        ["Map.test.ts", "export const fixture = 1;"],
      ] as const
    ) adapter.fs.files.set("/project/app/widgets/" + path, source);
    const resolve = createBrowserImportPatternResolver(
      "/project/app/page.ts",
      "/project",
      adapter,
      (path) => adapter.fs.readFile(path),
      () => {},
      { experimental: { rsc: true } },
    );
    assertEquals(await resolve(["./widgets/", ".js"]), [
      { specifier: "./widgets/Map.js", path: "./widgets/Map.tsx" },
    ]);
  });

  it("stops discovery at the caller's probe budget", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set("/project/widgets/Map.tsx", "export default 1;");
    const resolve = createBrowserImportPatternResolver(
      "/project/app/page.ts",
      "/project",
      adapter,
      (path) => adapter.fs.readFile(path),
      () => {
        throw new Error("probe budget");
      },
    );
    await assertRejects(() => resolve(["../widgets/", ".js"]), Error, "probe budget");
  });
});
