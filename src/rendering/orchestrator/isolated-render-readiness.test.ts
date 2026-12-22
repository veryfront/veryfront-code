import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { IsolatedRenderSupportInput } from "./isolated-page-render.ts";
import {
  __resetIsolatedRenderReadinessForTests,
  __setIsolatedRenderReadinessSinkForTests,
  noteIsolatedRenderReadiness,
} from "./isolated-render-readiness.ts";

type Logged = { message: string; context: Record<string, unknown> | undefined };

function input(path: string, overrides: Partial<IsolatedRenderSupportInput> = {}) {
  return {
    pageInfo: { entity: { path } },
    nestedLayouts: [],
    layoutBundle: undefined,
    projectDir: "/project",
    adapter: {},
    config: undefined,
    options: {},
    hasClientPageIsland: () => Promise.resolve(false),
    ...overrides,
  } as unknown as IsolatedRenderSupportInput;
}

describe("isolated render readiness census", () => {
  let logged: Logged[];

  beforeEach(() => {
    logged = [];
    __resetIsolatedRenderReadinessForTests();
    __setIsolatedRenderReadinessSinkForTests((message, context) => {
      logged.push({ message, context });
    });
  });

  afterEach(() => {
    __resetIsolatedRenderReadinessForTests();
  });

  it("names the feature isolated rendering would refuse, once per page", async () => {
    await noteIsolatedRenderReadiness(input("pages/docs.mdx"));
    await noteIsolatedRenderReadiness(input("pages/docs.mdx"));
    assertEquals(logged, [{
      message: "Isolated render readiness",
      context: { isolatedRenderReady: false, isolatedRenderBlocker: "MDX and Markdown pages" },
    }]);
  });

  it("names a frontmatter layout on an otherwise supported page", async () => {
    await noteIsolatedRenderReadiness(
      input("pages/index.tsx", { layoutBundle: {} as IsolatedRenderSupportInput["layoutBundle"] }),
    );
    assertEquals(logged[0]?.context?.isolatedRenderBlocker, "frontmatter layouts");
  });

  it("never rejects, and checks a page again after a failed check", async () => {
    let reads = 0;
    const failing = input("pages/index.tsx");
    Object.defineProperty(failing.pageInfo, "entity", {
      get() {
        reads++;
        throw new Error("unreadable page");
      },
    });
    await noteIsolatedRenderReadiness(failing).catch(() => {
      throw new Error("the census rejected");
    });
    await noteIsolatedRenderReadiness(failing);
    assertEquals(logged, []);
    // Nothing was remembered: each call read the page again.
    assertEquals(reads, 2);
  });
});
