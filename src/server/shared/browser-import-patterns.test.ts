import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createBrowserImportPatternResolver } from "./browser-import-patterns.ts";

describe("browser import patterns", () => {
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
      ]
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
