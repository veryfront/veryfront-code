import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createCtx } from "./internal-agent-run.test-helpers.ts";
import { hasPageComponent, isHomeComponentIndex } from "./home-page-index.ts";

function project(withIndex: boolean) {
  const adapter = createMockAdapter();
  adapter.fs.directories.add("/project/app");
  adapter.fs.files.set("/project/app/page.tsx", "");
  if (withIndex) {
    adapter.fs.directories.add("/project/app/index");
    adapter.fs.files.set("/project/app/index/page.tsx", "");
  }
  return { ...createCtx(), adapter };
}

describe("RSC index routes", () => {
  it("aliases index to the home component only without a dedicated page", async () => {
    const home = project(false);
    assertEquals(await hasPageComponent(home, "index"), true);
    assertEquals(await isHomeComponentIndex(home), true);
    assertEquals(await isHomeComponentIndex(project(true)), false);
  });
});
