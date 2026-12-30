import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { getLocalIslandTag } from "../rsc/page-island.ts";
import { type LayoutApplicationOptions, LayoutApplicator } from "./layout-applicator.ts";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { PageContextProvider, RouterProvider } from "#veryfront/react/runtime/core.ts";
import type { RuntimeModuleReference } from "#veryfront/platform/adapters/base.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { EntityInfo, LayoutItem, MdxBundle } from "#veryfront/types";
import type { VeryfrontConfig } from "#veryfront/config";
import { mdxRenderer } from "#veryfront/transforms/mdx/index.ts";
import { createLayoutComponentCache } from "./utils/component-loader.ts";
import {
  __setServerModuleLoaderForTests,
  resetReactCache,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import { FILE_NOT_FOUND } from "#veryfront/errors/error-registry/general.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { ContentProcessor } from "#veryfront/extensions/content/index.ts";
import { isVeryfrontError } from "#veryfront/errors";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";

/** Passthrough stand-ins for the framework providers, so the tree stays readable. */
const Pass = ({ children }: { children?: React.ReactNode }) => children;

type ProviderModules = {
  PageContextProvider: React.ComponentType<Record<string, unknown>>;
  RouterProvider: React.ComponentType<Record<string, unknown>>;
};

function createAdapter(files: Record<string, string> = {}): RuntimeAdapter {
  return {
    fs: {
      exists: (path: string) => Promise.resolve(path in files),
      readFile: (path: string) => {
        const content = files[path];
        if (content === undefined) {
          return Promise.reject(
            FILE_NOT_FOUND.create({
              detail: "Layout fixture file not found",
              context: { operation: "read" },
            }),
          );
        }
        return Promise.resolve(content);
      },
      readDir: async function* () {},
      writeFile: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
    },
    env: { get: () => undefined },
  } as unknown as RuntimeAdapter;
}

function createPageInfo(
  path: string,
  slug: string,
  frontmatter: Record<string, unknown> = {},
): EntityInfo {
  return {
    entity: { id: path, path, slug, type: "page", content: "", frontmatter },
  } as unknown as EntityInfo;
}

/**
 * Builds an applicator whose framework providers are pre-seeded, so applyLayouts
 * can be driven end to end without compiling the real context/router modules.
 */
function createApplicator(
  overrides: Partial<LayoutApplicationOptions> = {},
  dependencies: ConstructorParameters<typeof LayoutApplicator>[1] = {},
): LayoutApplicator {
  const applicator = new LayoutApplicator({
    projectDir: "/project",
    projectId: "project",
    projectSlug: "project",
    contentSourceId: "preview-main",
    adapter: createAdapter(),
    config: {} as VeryfrontConfig,
    layoutCache: createLayoutComponentCache(),
    mergedComponents: {},
    mode: "production",
    environment: "production",
    reactVersion: "19.1.1",
    ...overrides,
  }, dependencies);

  (applicator as unknown as { frameworkProviderModulesPromise: Promise<ProviderModules> })
    .frameworkProviderModulesPromise = Promise.resolve({
      PageContextProvider: Pass as React.ComponentType<Record<string, unknown>>,
      RouterProvider: Pass as React.ComponentType<Record<string, unknown>>,
    });

  return applicator;
}

describe("LayoutApplicator helpers", () => {
  for (const stage of ["source", "prepared", "mdx compile", "mdx load"] as const) {
    it(`rejects a failed ${stage} App instead of rendering without its providers`, async () => {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const extension = stage.startsWith("mdx") ? "mdx" : "tsx";
      const appPath = `/project/components/app.${extension}`;
      const adapter = createAdapter({ [appPath]: "export default function App() {}" });
      const failure = new Error("App transform failed");
      const previous = tryResolve<ContentProcessor>("ContentProcessor");
      let compiled = false;
      let loaded = false;
      if (stage.startsWith("mdx")) {
        const compileMdx: ContentProcessor["compileMdx"] = () => {
          compiled = true;
          if (stage === "mdx compile") return Promise.reject(failure);
          return Promise.resolve({
            compiledCode: "export default function App() {}",
            frontmatter: {},
            globals: {},
          });
        };
        register<ContentProcessor>("ContentProcessor", {
          compileMdx,
          compileMarkdown: compileMdx,
          getRemarkPlugins: () => [],
          getRehypePlugins: () => [],
        });
      }
      if (stage === "prepared") {
        Object.defineProperty(adapter, "moduleLoader", {
          value: {
            importModule: (reference: RuntimeModuleReference) => {
              if (reference.kind === "source") return Promise.reject(failure);
              return Promise.resolve({ default: React });
            },
          },
        });
      }
      const applicator = createApplicator({
        adapter,
        config: { app: `components/app.${extension}` },
      }, {
        loadComponentFromSource: () => {
          loaded = true;
          return Promise.reject(failure);
        },
      });
      try {
        const error = await assertRejects(() =>
          applicator.applyLayouts(
            React.createElement("main"),
            createPageInfo("/project/pages/page.tsx", "page"),
            undefined,
            [],
          )
        );
        if (!isVeryfrontError(error)) throw new Error("Expected a typed App failure");
        assertEquals(error.slug, "component-error");
        assertStrictEquals(error.cause, failure);
        assertEquals(loaded, stage === "source" || stage === "mdx load");
        assertEquals(compiled, stage.startsWith("mdx"));
      } finally {
        if (stage.startsWith("mdx")) {
          unregister("ContentProcessor");
          if (previous !== undefined) register("ContentProcessor", previous);
        }
      }
    });
  }

  for (const stage of ["providers", "mdx app"] as const) {
    it(`cancels a stalled prepared ${stage} import`, async () => {
      const appPath = "/project/components/app.mdx";
      const adapter = createAdapter({ [appPath]: "unused" });
      const started = Promise.withResolvers<void>();
      const deferred = Promise.withResolvers<Record<string, unknown>>();
      const controller = new AbortController();
      Object.defineProperty(adapter, "moduleLoader", {
        value: {
          importModule: async (reference: RuntimeModuleReference) => {
            if (
              (stage === "mdx app" && reference.kind === "source") ||
              (stage === "providers" && reference.kind === "package" &&
                reference.specifier === "veryfront/context")
            ) {
              started.resolve();
              return await deferred.promise;
            }
            return {
              default: reference.kind === "source" ? Pass : React,
              PageContextProvider: Pass,
              RouterProvider: Pass,
            };
          },
        },
      });
      const applicator = new LayoutApplicator({
        projectDir: "/project",
        projectId: "project",
        projectSlug: "project",
        contentSourceId: "release",
        adapter,
        config: { app: "components/app.mdx" },
        layoutCache: createLayoutComponentCache(),
        mergedComponents: {},
        mode: "production",
        environment: "production",
        reactVersion: React.version,
        signal: controller.signal,
      });
      const outcome = applicator.applyLayouts(
        React.createElement("main"),
        createPageInfo("/project/page.mdx", "page"),
        undefined,
        [],
      )
        .then(() => undefined, (error: unknown) => error);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await started.promise;
        const reason = new Error("render cancelled");
        controller.abort(reason);
        const observed = await Promise.race([
          outcome,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 0);
          }),
        ]);
        assertStrictEquals(
          observed,
          reason,
          "request cancellation must not wait for module completion",
        );
      } finally {
        clearTimeout(timer);
        deferred.resolve({ default: Pass, PageContextProvider: Pass, RouterProvider: Pass });
        await outcome;
      }
    });
  }

  for (const extension of ["mdx", "tsx"]) {
    it(`loads prepared providers and a ${extension} App without reading its source`, async () => {
      const appPath = `/project/components/app.${extension}`;
      const adapter = createAdapter({ [appPath]: "unused" });
      let sourceReads = 0;
      adapter.fs.readFile = () => {
        sourceReads++;
        return Promise.reject(new Error("Prepared App source must not be read"));
      };
      const App = ({ children }: { children?: React.ReactNode }) =>
        React.createElement("article", null, children);
      Object.defineProperty(adapter, "moduleLoader", {
        value: {
          importModule: async (reference: RuntimeModuleReference) => {
            if (reference.kind === "source" && reference.path === appPath) return { default: App };
            if (reference.kind === "package") {
              if (reference.specifier === "react") return { default: React };
              if (reference.specifier === "veryfront/context") return { PageContextProvider };
              if (reference.specifier === "veryfront/router") return { RouterProvider };
            }
            throw new Error("Module was not prepared");
          },
        },
      });
      const applicator = new LayoutApplicator({
        projectDir: "/project",
        projectId: "project",
        projectSlug: "project",
        contentSourceId: "release",
        adapter,
        config: { app: `components/app.${extension}` },
        layoutCache: createLayoutComponentCache(),
        mergedComponents: {},
        mode: "production",
        environment: "production",
        reactVersion: React.version,
      });
      const element = await applicator.applyLayouts(
        React.createElement("main", null, "prepared"),
        createPageInfo("/project/pages/page.mdx", "page"),
        undefined,
        [],
      );
      assertEquals(renderToString(element), "<article><main>prepared</main></article>");
      assertEquals(sourceReads, 0, "prepared imports do not need compiler source bytes");
    });
  }
  afterEach(() => {
    resetReactCache();
    __setServerModuleLoaderForTests(null);
  });

  describe("applyLayouts SSR router", () => {
    it("builds the router from the request URL and route params", async () => {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const applicator = createApplicator({
        requestUrl: new URL("https://example.com/about?foo=bar"),
        params: { id: ["123", "extra"] },
      });

      const result = await applicator.applyLayouts(
        React.createElement("main"),
        createPageInfo("/project/pages/about.tsx", "about"),
        undefined,
        [],
      );

      const router = (result.props as { router: Record<string, unknown> }).router;
      assertEquals(
        router.params,
        { id: "123/extra" },
        "catch-all params must reach the SSR router joined, not first-segment-only",
      );
      assertEquals(
        router.pathname,
        "/about",
        "SSR router pathname must come from the request URL",
      );
      assertEquals(
        router.domain,
        "https://example.com",
        "SSR router domain must be the request origin",
      );
      assertEquals(
        router.query,
        { foo: "bar" },
        "SSR router query must come from the request search params",
      );
    });

    it("falls back to the page file path and slug without a request URL", async () => {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const applicator = createApplicator();

      const result = await applicator.applyLayouts(
        React.createElement("main"),
        createPageInfo("/project/pages/about.tsx", "about"),
        undefined,
        [],
      );

      const router = (result.props as { router: Record<string, unknown> }).router;
      assertEquals(
        router.domain,
        "",
        "the SSR router domain is empty without a request URL",
      );
      assertEquals(
        router.path,
        "/project/pages/about.tsx",
        "path falls back to the page file path",
      );
      assertEquals(router.pathname, "/about", "pathname falls back to the entity slug");
      assertEquals(router.query, {}, "query is empty without a request URL");
    });
  });

  describe("applyLayouts page context", () => {
    it("exposes getServerData props and the entity frontmatter", async () => {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const applicator = createApplicator({
        config: { react: { version: "19.1.1" } } as VeryfrontConfig,
        pageProps: { user: "kim" },
      });

      const result = await applicator.applyLayouts(
        React.createElement("main"),
        createPageInfo("/project/pages/about.tsx", "about", { title: "About" }),
        undefined,
        [],
      );

      const contextElement = (result.props as { children: React.ReactElement }).children;
      const ctx = (contextElement.props as { pageContext: Record<string, unknown> }).pageContext;
      assertEquals(
        ctx.data,
        { user: "kim" },
        "getServerData props must reach the page context as `data`",
      );
      assertEquals(
        ctx.frontmatter,
        { title: "About" },
        "frontmatter must fall back to pageInfo.entity.frontmatter when options.frontmatter is absent",
      );
      assertEquals(ctx.slug, "about", "the page context carries the entity slug");
      assertEquals(
        ctx.path,
        "/project/pages/about.tsx",
        "the page context carries the page file path",
      );
    });
  });

  describe("LayoutApplicationOptions type", () => {
    it("should accept valid options", () => {
      const opts: Partial<LayoutApplicationOptions> = {
        projectDir: "/project",
        projectId: "proj-123",
        projectSlug: "my-project",
        contentSourceId: "branch:main",
        mode: "development",
      };
      assertEquals(opts.projectDir, "/project");
      assertEquals(opts.mode, "development");
    });

    it("should accept production mode", () => {
      const opts: Partial<LayoutApplicationOptions> = { mode: "production" };
      assertEquals(opts.mode, "production");
    });

    it("should accept optional requestUrl", () => {
      const opts: Partial<LayoutApplicationOptions> = {
        requestUrl: new URL("https://example.com/about"),
      };
      assertEquals(opts.requestUrl?.pathname, "/about");
    });

    it("should accept optional params", () => {
      const opts: Partial<LayoutApplicationOptions> = {
        params: { slug: "post-1" },
      };
      assertEquals(opts.params, { slug: "post-1" });
    });

    it("should accept optional frontmatter", () => {
      const opts: Partial<LayoutApplicationOptions> = {
        frontmatter: { title: "Test", description: "A test page" },
      };
      assertEquals((opts.frontmatter as { title?: string } | undefined)?.title, "Test");
    });

    it("should accept optional headings", () => {
      const opts: Partial<LayoutApplicationOptions> = {
        headings: [{ id: "h1", text: "Hello", level: 1 }],
      };
      assertEquals(opts.headings?.length, 1);
    });
  });

  describe("layout module routing", () => {
    /** Records whether layout routing reaches secure module loading or the
     * disabled synchronous renderer that returns a migration placeholder. */
    const recordLayoutPath = async (config: VeryfrontConfig): Promise<string[]> => {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const calls: string[] = [];
      const originalLoadModuleESM = mdxRenderer.loadModuleESM;
      const originalRender = mdxRenderer.render;
      const mutableRenderer = mdxRenderer as unknown as {
        loadModuleESM: typeof mdxRenderer.loadModuleESM;
        render: typeof mdxRenderer.render;
      };

      mutableRenderer.loadModuleESM = () => {
        calls.push("loadModuleESM");
        return Promise.resolve({ default: () => null });
      };
      mutableRenderer.render = () => {
        calls.push("render");
        return React.createElement("div");
      };

      try {
        await (applicator(config) as unknown as {
          applyLayoutsOnly(
            pageElement: React.ReactElement,
            layoutBundle: MdxBundle | undefined,
            nestedLayouts: LayoutItem[],
            layoutDataMap?: Map<string, Record<string, unknown>>,
            reactVersion?: string,
          ): Promise<React.ReactElement>;
        }).applyLayoutsOnly(
          React.createElement("main"),
          undefined,
          [{
            kind: "mdx",
            path: "/project/app/layout.mdx",
            bundle: {
              compiledCode: "export default function NestedLayout() { return null; }",
            },
          }] as LayoutItem[],
          undefined,
          "19.1.1",
        );
      } finally {
        mutableRenderer.loadModuleESM = originalLoadModuleESM;
        mutableRenderer.render = originalRender;
      }

      return calls;
    };

    const applicator = (config: VeryfrontConfig) => createApplicator({ config });

    it("routes to applyLayoutsESM when experimental.esmLayouts is set", async () => {
      assertEquals(
        await recordLayoutPath(
          { experimental: { esmLayouts: true } } as unknown as VeryfrontConfig,
        ),
        ["loadModuleESM"],
        "experimental.esmLayouts: true must route to applyLayoutsESM",
      );
    });

    it("uses the secure ESM path without the legacy flag", async () => {
      assertEquals(
        await recordLayoutPath({} as VeryfrontConfig),
        ["loadModuleESM"],
        "an absent esmLayouts flag must not invoke the disabled synchronous renderer",
      );
    });
  });

  it("loads a hosted-preview App component with the preview environment", async () => {
    __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
    const appPath = "/project/components/app.tsx";
    const adapter = {
      fs: {
        exists: (path: string) => Promise.resolve(path === appPath),
        readFile: (path: string) =>
          path === appPath
            ? Promise.resolve(
              `export default function App({ children }) {
  return <section id="app-shell">{children}</section>;
}`,
            )
            : Promise.reject(new Error("not found")),
        readDir: async function* () {},
        writeFile: () => Promise.resolve(),
        mkdir: () => Promise.resolve(),
      },
      env: { get: () => undefined },
    } as unknown as RuntimeAdapter;
    const App = ({ children }: { children?: React.ReactNode }) =>
      React.createElement("section", { id: "app-shell" }, children);
    let observedEnvironment: string | undefined;
    const applicator = new LayoutApplicator(
      {
        projectDir: "/project",
        projectId: "project",
        projectSlug: "project",
        contentSourceId: "preview-main",
        adapter,
        config: { react: { version: "19.1.1" } },
        layoutCache: createLayoutComponentCache(),
        mergedComponents: {},
        mode: "production",
        environment: "preview",
      },
      {
        loadComponentFromSource: (_source, _path, _projectDir, _adapter, options) => {
          observedEnvironment = options?.mode;
          return Promise.resolve(App);
        },
      },
    );

    const element = await (applicator as unknown as {
      wrapWithAppComponent(element: React.ReactElement): Promise<React.ReactElement>;
    }).wrapWithAppComponent(React.createElement("main", null, "Page"));

    assertEquals(observedEnvironment, "preview");
    assertEquals(element.type, App);
  });

  it("searches configured App Router directories for reserved components", async () => {
    const reads: string[] = [];
    const adapter = {
      fs: {
        readFile: (path: string) => {
          reads.push(path);
          return Promise.reject(
            FILE_NOT_FOUND.create({
              detail: "Reserved component fixture not found",
              context: { operation: "read" },
            }),
          );
        },
      },
    } as unknown as RuntimeAdapter;
    __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));

    const applicator = new LayoutApplicator({
      projectDir: "/project",
      projectId: "project",
      projectSlug: "project",
      contentSourceId: "preview-main",
      adapter,
      config: {
        directories: { app: "src/site" },
        react: { version: "18.3.1" },
      },
      layoutCache: createLayoutComponentCache(),
      mergedComponents: {},
      mode: "production",
      environment: "production",
    });

    await (applicator as unknown as {
      wrapWithReservedComponents(
        element: React.ReactElement,
        path: string,
      ): Promise<React.ReactElement>;
    }).wrapWithReservedComponents(
      React.createElement("main"),
      "/project/src/site/blog/page.tsx",
    );

    assertEquals(
      reads.some((path) => path.startsWith("/project/src/site/")),
      true,
    );
    assertEquals(reads.some((path) => path.startsWith("/project/app/")), false);
  });

  it("marks the inner client tree below the last async server layout in local development", async () => {
    const adapter = createAdapter();
    adapter.fs.stat = () =>
      Promise.reject(FILE_NOT_FOUND.create({
        detail: "No reserved components",
        context: { operation: "stat" },
      }));
    const AsyncLayout = async ({ children }: { children: React.ReactNode }) => children;
    const paths = [
      "/project/app/layout.tsx",
      "/project/app/docs/layout.tsx",
      "/project/app/docs/item/layout.tsx",
    ];
    Object.defineProperty(adapter, "moduleLoader", {
      value: {
        importModule: async (reference: RuntimeModuleReference) => {
          if (reference.kind === "package" && reference.specifier === "react") {
            return { default: React };
          }
          if (reference.kind === "source") {
            return { default: reference.path === paths[2] ? Pass : AsyncLayout };
          }
          throw new Error("Unexpected module");
        },
      },
    });
    const applicator = createApplicator({
      adapter,
      mode: "development",
      isLocalProject: true,
      reactVersion: React.version,
      config: { router: "app" },
    });
    const info = createPageInfo("/project/app/docs/item/page.tsx", "docs/item");
    info.entity.content = '"use client";';
    const tree = await applicator.applyLayouts(
      React.createElement("button"),
      info,
      undefined,
      paths.map((componentPath) => ({ kind: "tsx", componentPath })),
    );
    const child = (node: React.ReactElement) =>
      (node.props as { children: React.ReactElement }).children;
    const root = child(child(tree));
    assertStrictEquals(root.type, AsyncLayout);
    assertStrictEquals(child(root).type, AsyncLayout);
    const marker = child(child(root));
    assertEquals(marker.type, getLocalIslandTag());
    assertEquals((marker.props as Record<string, unknown>)["data-start"], 2);
    assertStrictEquals(child(marker).type, Pass);
    assertEquals(child(child(marker)).type, "button");
  });

  it("wraps the page in the discovered loading and error boundaries", async () => {
    const Loading = () => React.createElement("p", null, "Loading");
    const ErrorPage = () => React.createElement("p", null, "Error");
    const adapter = createAdapter({
      "/project/src/site/loading.tsx": "export default function Loading() {}",
      "/project/src/site/error.tsx": "export default function ErrorPage() {}",
    });
    __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));

    const applicator = new LayoutApplicator(
      {
        projectDir: "/project",
        projectId: "project",
        projectSlug: "project",
        contentSourceId: "preview-main",
        adapter,
        config: {
          directories: { app: "src/site" },
          react: { version: "19.1.1" },
        } as VeryfrontConfig,
        layoutCache: createLayoutComponentCache(),
        mergedComponents: {},
        mode: "production",
        environment: "production",
        reactVersion: "19.1.1",
      },
      {
        loadComponentFromSource: (_source, path) =>
          Promise.resolve(
            (path.endsWith("loading.tsx") ? Loading : ErrorPage) as React.ComponentType<
              Record<string, unknown>
            >,
          ),
      },
    );

    const page = React.createElement("main");
    const result = await (applicator as unknown as {
      wrapWithReservedComponents(
        element: React.ReactElement,
        path: string,
      ): Promise<React.ReactElement>;
    }).wrapWithReservedComponents(page, "/project/src/site/blog/page.tsx");

    assertEquals(
      typeof result.type,
      "function",
      "error.tsx must wrap the page in an error boundary",
    );
    const inner = (result.props as { children: React.ReactElement }).children;
    assertEquals(inner.type, React.Suspense, "loading.tsx must wrap the page in Suspense");
    assertEquals(
      (inner.props as { fallback: React.ReactElement }).fallback.type,
      Loading,
      "Suspense fallback must be the loading component",
    );
    assertEquals(
      (inner.props as { children: React.ReactElement }).children,
      page,
      "the page element must stay inside both boundaries",
    );
  });

  it("preserves reserved component compilation failures as private causes", async () => {
    __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
    const failure = new Error("reserved component compilation failed");
    const applicator = new LayoutApplicator(
      {
        projectDir: "/project",
        projectId: "project",
        projectSlug: "project",
        contentSourceId: "preview-main",
        adapter: createAdapter({
          "/project/app/loading.tsx": "export default function Loading() {}",
        }),
        config: { react: { version: "19.1.1" } } as VeryfrontConfig,
        layoutCache: createLayoutComponentCache(),
        mergedComponents: {},
        mode: "production",
        environment: "production",
        reactVersion: "19.1.1",
      },
      {
        loadComponentFromSource: () => Promise.reject(failure),
      },
    );

    const error = await assertRejects(() =>
      (applicator as unknown as {
        wrapWithReservedComponents(
          element: React.ReactElement,
          path: string,
        ): Promise<React.ReactElement>;
      }).wrapWithReservedComponents(
        React.createElement("main"),
        "/project/app/page.tsx",
      )
    );

    assertEquals(isVeryfrontError(error), true);
    if (!isVeryfrontError(error)) throw error;
    assertEquals(error.slug, "component-error");
    assertEquals(error.message, "Reserved component could not be loaded");
    assertStrictEquals(error.cause, failure);
  });

  describe("reserved component caching", () => {
    type WrapReserved = {
      wrapWithReservedComponents(
        element: React.ReactElement,
        path: string,
      ): Promise<React.ReactElement>;
    };
    type FallbackProps = { children: React.ReactElement<{ fallback: React.ReactElement }> };

    const reservedFiles = {
      "/project/app/loading.tsx": "export default function Loading() {}",
      "/project/app/error.tsx": "export default function ErrorPage() {}",
    };

    /**
     * Renders reserved components through fresh applicators that share one
     * layout cache, as consecutive requests of one runtime do, and records
     * every file read and component load.
     */
    function createReservedRenderer(
      options: Partial<LayoutApplicationOptions>,
      files: Record<string, string>,
      loadComponent: (path: string) => Promise<React.ComponentType<Record<string, unknown>>> = (
        path,
      ) =>
        Promise.resolve(
          (() => React.createElement("p", null, path)) as React.ComponentType<
            Record<string, unknown>
          >,
        ),
    ) {
      __setServerModuleLoaderForTests(() => Promise.resolve({ default: React }));
      const reads: string[] = [];
      const loads: string[] = [];
      const fileAdapter = createAdapter(files);
      const adapter = {
        ...fileAdapter,
        fs: {
          ...fileAdapter.fs,
          readFile: (path: string) => {
            reads.push(path);
            return fileAdapter.fs.readFile(path);
          },
        },
      } as unknown as RuntimeAdapter;
      const layoutCache = createLayoutComponentCache();
      const render = () =>
        (new LayoutApplicator(
          {
            projectDir: "/project",
            projectId: "project",
            projectSlug: "project",
            contentSourceId: "release-1",
            adapter,
            config: { react: { version: "19.1.1" } } as VeryfrontConfig,
            layoutCache,
            mergedComponents: {},
            mode: "production",
            environment: "production",
            reactVersion: "19.1.1",
            ...options,
          },
          {
            loadComponentFromSource: (_source, path) => {
              loads.push(path);
              return loadComponent(path);
            },
          },
        ) as unknown as WrapReserved).wrapWithReservedComponents(
          React.createElement("main"),
          "/project/app/blog/page.tsx",
        );
      return { render, reads, loads };
    }

    it("reuses found reserved components for an immutable release", async () => {
      const { render, reads, loads } = createReservedRenderer({}, reservedFiles);

      const first = await render();
      const [firstReads, firstLoads] = [reads.length, loads.length];
      const second = await render();

      assertEquals(firstLoads, 2);
      assertEquals(reads.length, firstReads, "the second request must not read reserved files");
      assertEquals(loads.length, firstLoads, "the second request must not load components");
      assertStrictEquals(
        (second.props as FallbackProps).children.props.fallback.type,
        (first.props as FallbackProps).children.props.fallback.type,
      );
    });

    it("loads reserved components for each project environment", async () => {
      const { render, loads } = createReservedRenderer({}, reservedFiles);

      await runWithProjectEnv({ GREETING: "first" }, render);
      await runWithProjectEnv({ GREETING: "second" }, render);
      assertEquals(loads.length, 4);
      await runWithProjectEnv({ GREETING: "first" }, render);
      assertEquals(loads.length, 4);
    });

    it("remembers that a release has no reserved components", async () => {
      const { render, reads } = createReservedRenderer({}, {});

      await render();
      const firstReads = reads.length;
      const second = await render();

      assertEquals(firstReads > 0, true);
      assertEquals(reads.length, firstReads);
      assertEquals(second.type, "main");
    });

    it("loads reserved components again after a same-version React peer relocation", async () => {
      const peers = (root: string): LocalReactPeerSnapshot => ({
        roots: { react: `${root}/react` },
        paths: { react: `${root}/react/index.js` },
        versions: { react: "19.1.1" },
      });
      const options: Partial<LayoutApplicationOptions> = { reactPeers: peers("/old") };
      const { render, loads } = createReservedRenderer(options, reservedFiles);

      await render();
      const firstLoads = loads.length;
      await render();
      assertEquals(loads.length, firstLoads, "the same peers must reuse the cached components");

      options.reactPeers = peers("/new");
      await render();
      assertEquals(
        loads.length,
        firstLoads * 2,
        "relocated peers must not reuse components bound to the old React",
      );
    });

    for (
      const [name, options] of [
        ["preview content", { contentSourceId: "preview-main", environment: "preview" }],
        ["development mode", { mode: "development" }],
        ["a local project", { isLocalProject: true }],
      ] as const
    ) {
      it(`reads reserved components on every request for ${name}`, async () => {
        const { render, reads, loads } = createReservedRenderer(
          options as Partial<LayoutApplicationOptions>,
          reservedFiles,
        );

        await render();
        const [firstReads, firstLoads] = [reads.length, loads.length];
        await render();

        assertEquals(reads.length, firstReads * 2);
        assertEquals(loads.length, firstLoads * 2);
      });
    }

    it("retries a reserved component that failed to load", async () => {
      let fail = true;
      const Loading = () => null;
      const { render, loads } = createReservedRenderer(
        {},
        { "/project/app/loading.tsx": "export default function Loading() {}" },
        () => {
          if (fail) {
            fail = false;
            return Promise.reject(new Error("transient compile failure"));
          }
          return Promise.resolve(Loading as React.ComponentType<Record<string, unknown>>);
        },
      );

      await assertRejects(() => render());
      const result = await render();

      assertEquals(loads.length, 2, "a failed load must not be cached");
      assertStrictEquals(
        (result.props as { fallback: React.ReactElement }).fallback.type,
        Loading,
      );
    });
  });
});
