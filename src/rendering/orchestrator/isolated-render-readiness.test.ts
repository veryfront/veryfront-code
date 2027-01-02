import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { LayoutItem } from "#veryfront/types";
import {
  firstIsolatedRenderBlocker,
  type IsolatedRenderSupportInput,
} from "./isolated-render-blockers/index.ts";
import {
  __resetIsolatedRenderReadinessForTests,
  __setIsolatedRenderReadinessSinkForTests,
  noteIsolatedRenderReadiness,
} from "./isolated-render-readiness.ts";

const REACT_18 = "React 18.3.1 (it renders with stable versions of React 19)";

type Logged = { message: string; context: Record<string, unknown> | undefined };

function input(path: string, overrides: Partial<IsolatedRenderSupportInput> = {}) {
  return {
    pageInfo: { entity: { path } },
    nestedLayouts: [],
    layoutBundle: undefined,
    projectDir: "/project",
    adapter: createMockAdapter(),
    config: undefined,
    options: {},
    ...overrides,
  } as unknown as IsolatedRenderSupportInput;
}

/** Options that fail when a check reads the packages of the project. */
function failingOptions(onRead: () => void): IsolatedRenderSupportInput["options"] {
  return {
    get dependencyPinningCacheKey(): string {
      onRead();
      throw new Error("unreadable project");
    },
  };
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
    await noteIsolatedRenderReadiness(input("pages/docs.unknown"));
    await noteIsolatedRenderReadiness(input("pages/docs.unknown"));
    assertEquals(logged, [{
      message: "Isolated render readiness",
      context: {
        isolatedRenderReady: false,
        isolatedRenderBlocker: "this page's file type",
        isolatedRenderBlockers: ["this page's file type"],
      },
    }]);
  });

  it("names every unsupported feature of one page, the first one first", async () => {
    await noteIsolatedRenderReadiness(input("app/page.tsx", {
      layoutBundle: {} as IsolatedRenderSupportInput["layoutBundle"],
      nestedLayouts: [{ kind: "mdx" }] as unknown as LayoutItem[],
      options: {
        dependencyPinningCacheKey: "on:1",
        dependencyPinningDependencies: { react: "18.3.1" },
      },
    }));
    assertEquals(logged[0]?.context, {
      isolatedRenderReady: false,
      isolatedRenderBlocker: "frontmatter layouts",
      isolatedRenderBlockers: [
        "frontmatter layouts",
        "layouts without a file",
        REACT_18,
      ],
    });
  });

  it("keeps the features found before a check that fails", async () => {
    await noteIsolatedRenderReadiness(input("app/page.tsx", {
      nestedLayouts: [{ kind: "mdx" }] as unknown as LayoutItem[],
      options: failingOptions(() => {}),
    }));
    assertEquals(logged[0]?.context?.isolatedRenderBlockers, ["layouts without a file"]);
  });

  it("notes a supported page as ready", async () => {
    await noteIsolatedRenderReadiness(input("pages/index.tsx"));
    assertEquals(logged[0]?.context, {
      isolatedRenderReady: true,
      isolatedRenderBlocker: "none",
      isolatedRenderBlockers: [],
    });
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

describe("the first isolated render blocker", () => {
  const cases: Array<[string, string, Partial<IsolatedRenderSupportInput>]> = [
    ["script pages", "pages/index.ts", {}],
    ["this page's file type", "pages/index.unknown", {}],
    ["layouts without a file", "pages/index.mdx", {
      nestedLayouts: [{ kind: "mdx" }] as unknown as LayoutItem[],
    }],
    [REACT_18, "pages/index.tsx", {
      options: {
        dependencyPinningCacheKey: "on:1",
        dependencyPinningDependencies: { react: "18.3.1" },
      },
    }],
  ];
  for (const [feature, path, overrides] of cases) {
    it(`refuses ${path} for ${feature} alone`, async () => {
      assertEquals(await firstIsolatedRenderBlocker(input(path, overrides)), feature);
    });
  }

  it("accepts Markdown and MDX pages and layouts", async () => {
    const nestedLayouts = [{ kind: "mdx", path: "pages/layout.mdx" }] as unknown as LayoutItem[];
    for (const path of ["pages/index.md", "pages/index.mdx", "pages/index.tsx"]) {
      assertEquals(await firstIsolatedRenderBlocker(input(path, { nestedLayouts })), undefined);
    }
  });

  it("accepts a dependency snapshot that selects the renderer's React", async () => {
    const snapshots: Record<string, string>[] = [{}, { react: REACT_DEFAULT_VERSION }];
    for (const dependencies of snapshots) {
      const options = {
        dependencyPinningCacheKey: "on:1",
        dependencyPinningDependencies: dependencies,
      };
      assertEquals(
        await firstIsolatedRenderBlocker(input("pages/index.tsx", { options })),
        undefined,
      );
    }
  });

  it("refuses a dependency snapshot that takes React from another source", async () => {
    const snapshots: Record<string, string>[] = [
      { react: "workspace:*" },
      { "react-dom": "npm:example-dom@1.0.0" },
    ];
    for (const dependencies of snapshots) {
      const options = {
        dependencyPinningCacheKey: "on:1",
        dependencyPinningDependencies: dependencies,
      };
      assertEquals(
        await firstIsolatedRenderBlocker(input("pages/index.tsx", { options })),
        "the React or React DOM package that package.json declares",
      );
    }
  });

  it("refuses a dependency snapshot with no readable package.json", async () => {
    const options = { dependencyPinningCacheKey: "on:unknown" };
    assertEquals(
      await firstIsolatedRenderBlocker(input("pages/index.tsx", { options })),
      "a package.json that cannot be read",
    );
  });

  for (
    const [page, app, blocker] of [
      ["pages/index.tsx", "app.mdx", "an App component in Markdown or MDX"],
      ["pages/index.tsx", "app.md", "an App component in Markdown or MDX"],
      ["pages/index.tsx", "app.tsx", undefined],
      ["pages/.drafts/note.tsx", "app.mdx", undefined],
      ["app/page.tsx", "app.mdx", undefined],
    ] as const
  ) {
    it(`${blocker ? "refuses" : "accepts"} ${page} with components/${app}`, async () => {
      const adapter = createMockAdapter();
      adapter.fs.files.set(`/project/components/${app}`, "{props.children}");
      assertEquals(await firstIsolatedRenderBlocker(input(page, { adapter })), blocker);
    });
  }

  it("stops at the first feature, without running the later checks", async () => {
    let reads = 0;
    const options = failingOptions(() => reads++);
    await firstIsolatedRenderBlocker(input("app/page.unknown", { options }));
    assertEquals(reads, 0);
  });
});
