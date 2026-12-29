import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { collectBrowserModules } from "../../modules/server/browser-modules.ts";
import { acceptsModule } from "../../modules/server/project-browser-modules.ts";
import { stop } from "#veryfront/platform/compat/esbuild.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import type { VeryfrontConfig } from "#veryfront/config";

async function collect(
  files: Record<string, string>,
  config: VeryfrontConfig,
  rscEnabled: boolean,
) {
  return await collectBrowserModules({
    sources: {
      paths: new Set(Object.keys(files)),
      read: (path) =>
        files[path] === undefined
          ? Promise.reject(new Error("missing"))
          : Promise.resolve(files[path]),
    },
    config,
    rscEnabled,
  });
}

describe("computed import release admission", () => {
  afterAll(stop);
  it("admits fixed-prefix App Router computed targets in frozen releases", async () => {
    for (const rscEnabled of [false, true]) {
      const modules = await collect(
        {
          "app/page.tsx": '"use client"; export { load } from "../lib/loader.ts";',
          "lib/loader.ts": "export const load = name => import(`../widgets/${name}.js`);",
          "widgets/Map.tsx": 'export const marker = "MAP";',
          "widgets/Private.server.ts": '"use server"; export const secret = "PRIVATE";',
          "unrelated/Other.ts": "export {};",
        },
        {},
        rscEnabled,
      );
      assertEquals(acceptsModule(modules, "widgets/Map.tsx", true), true);
      assertEquals(acceptsModule(modules, "widgets/Private.server.ts", true), false);
      assertEquals(acceptsModule(modules, "widgets/Missing.tsx", true), false);
      assertEquals(acceptsModule(modules, "unrelated/Other.ts", true), false);
    }
  });
});
