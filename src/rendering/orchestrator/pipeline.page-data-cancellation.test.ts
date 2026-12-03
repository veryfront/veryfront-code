import "#veryfront/schemas/_test-setup.ts";
/** @module rendering/orchestrator/pipeline.page-data-cancellation.test */

import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RenderPipeline, type RenderPipelineConfig } from "./pipeline.ts";

interface Reached {
  stages: string[];
}

function createPipeline(
  pagePath: string,
  reached: Reached,
  preparePageBundles: (options?: { abortSignal?: AbortSignal }) => Promise<unknown>,
): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver: {
      resolvePage: async () => ({ entity: { path: pagePath, frontmatter: {} } }) as any,
    } as any,
    cacheCoordinator: {
      checkCache: async () => null,
      persistResult: async () => {},
    } as any,
    pageRenderer: {
      preparePageBundles: (
        _pageInfo: unknown,
        _slug: string,
        _cachedModule: unknown,
        options?: { abortSignal?: AbortSignal },
      ) => preparePageBundles(options),
    } as any,
    layoutOrchestrator: {
      collectLayouts: async () => ({ layoutBundle: undefined, nestedLayouts: [] }),
    } as any,
    ssrOrchestrator: {
      resolveErrorComponentPath: async () => {
        reached.stages.push("error-path");
        return null;
      },
    } as any,
    adapter: {
      env: { get: () => undefined },
      fs: { exists: async () => false },
    } as any,
    mode: "production",
    projectDir: "/project",
    isLocalProject: true,
  };
  const pipeline = new RenderPipeline(config);
  (pipeline as any).planClientPageIsland = async () => {
    reached.stages.push("island-plan");
    return null;
  };
  return pipeline;
}

describe("RenderPipeline page data cancellation", () => {
  it("rejects with the abort reason when the MDX module load is cancelled", async () => {
    const reached: Reached = { stages: [] };
    const owner = new AbortController();
    const reason = new Error("request cancelled during the MDX module load");
    let observedSignal: AbortSignal | undefined;
    const pipeline = createPipeline(
      "/project/pages/cancelled-metadata.mdx",
      reached,
      async (options) => {
        observedSignal = options?.abortSignal;
        owner.abort(reason);
        // The MDX page handler reports the cancelled load as a render failure.
        throw new Error("Failed to import MDX page via ESM: request cancelled");
      },
    );
    (pipeline as any).resolvePageDataCss = async () => {
      reached.stages.push("css");
      return { css: undefined, cssAction: undefined, cssError: undefined };
    };

    const error = await assertRejects(() =>
      pipeline.resolvePageData("/cancelled-metadata", {
        abortSignal: owner.signal,
        dependencyPinningCacheKey: "off",
      })
    );

    assertStrictEquals(error, reason, "page data must fail with the abort reason");
    assertStrictEquals(
      observedSignal,
      owner.signal,
      "the MDX load must receive the request signal",
    );
    assertEquals(reached.stages, [], "no page data stage may run after the cancellation");
  });

  it("keeps the empty-metadata fallback for a load failure that is not a cancellation", async () => {
    const reached: Reached = { stages: [] };
    const owner = new AbortController();
    const pipeline = createPipeline(
      "/project/pages/broken-metadata.mdx",
      reached,
      () => Promise.reject(new Error("MDX compile failed")),
    );
    (pipeline as any).resolvePageDataCss = async () => {
      reached.stages.push("css");
      return { css: undefined, cssAction: undefined, cssError: undefined };
    };

    const pageData = await pipeline.resolvePageData("/broken-metadata", {
      abortSignal: owner.signal,
      dependencyPinningCacheKey: "off",
    });

    assertEquals(pageData.frontmatter, {});
    assertEquals(pageData.headings, []);
    assertEquals(reached.stages, ["island-plan", "error-path", "css"]);
  });

  it("rejects with the abort reason when the CSS render is cancelled", async () => {
    const reached: Reached = { stages: [] };
    const owner = new AbortController();
    const reason = new Error("request cancelled during the CSS render");
    const pipeline = createPipeline(
      "/project/pages/cancelled-css.tsx",
      reached,
      () => Promise.reject(new Error("component pages skip metadata extraction")),
    );
    (pipeline as any).renderPage = async () => {
      reached.stages.push("css-render");
      owner.abort(reason);
      throw new Error("SSR rendering failed: request cancelled");
    };

    const error = await assertRejects(() =>
      pipeline.resolvePageData("/cancelled-css", {
        abortSignal: owner.signal,
        dependencyPinningCacheKey: "off",
        environment: "preview",
        projectId: "page-data-cancellation-css",
      })
    );

    assertStrictEquals(error, reason, "page data must not resolve with a CSS error");
    assertEquals(reached.stages, ["island-plan", "error-path", "css-render"]);
  });

  it("does not start page data work for an already aborted request", async () => {
    const reached: Reached = { stages: [] };
    const owner = new AbortController();
    const reason = new Error("request already cancelled");
    owner.abort(reason);
    let resolvedPage = false;
    const pipeline = createPipeline(
      "/project/pages/pre-aborted.mdx",
      reached,
      () => Promise.reject(new Error("must not load")),
    );
    (pipeline as any).config.pageResolver.resolvePage = async () => {
      resolvedPage = true;
      return { entity: { path: "/project/pages/pre-aborted.mdx", frontmatter: {} } };
    };

    const error = await assertRejects(() =>
      pipeline.resolvePageData("/pre-aborted", {
        abortSignal: owner.signal,
        dependencyPinningCacheKey: "off",
      })
    );

    assertStrictEquals(error, reason);
    assertEquals(resolvedPage, false, "the page must not be resolved after the abort");
    assertEquals(reached.stages, []);
  });
});
