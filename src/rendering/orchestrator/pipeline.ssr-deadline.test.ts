import "#veryfront/schemas/_test-setup.ts";
/** @module rendering/orchestrator/pipeline.ssr-deadline.test */

import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { RenderPipeline, type RenderPipelineConfig } from "./pipeline.ts";
import { SSR_RENDER_TIMEOUT_MS } from "./module-collection.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";

interface ObservedSSR {
  signal?: AbortSignal;
  optionsSignal?: AbortSignal;
}

function createPipeline(observed: ObservedSSR, started: () => void): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver: {
      resolvePage: async () =>
        ({ entity: { path: "/project/pages/slow-ssr.tsx", frontmatter: {} } }) as any,
    } as any,
    cacheCoordinator: {
      checkCache: async () => null,
      persistResult: async () => {},
    } as any,
    pageRenderer: {
      preparePageBundles: async () => ({ pageElement: {}, pageBundle: {} }),
    } as any,
    layoutOrchestrator: {
      collectLayouts: async () => ({ layoutBundle: undefined, nestedLayouts: [] }),
      preloadLayoutModules: async () => ({
        tsxTotal: 0,
        tsxSuccess: 0,
        tsxFailures: [],
        mdxTotal: 0,
        mdxSuccess: 0,
        mdxFailures: [],
        importMapSuccess: true,
        durationMs: 0,
        allSuccess: true,
      }),
      applyLayoutsAndWrappers: async (element: unknown) => element,
    } as any,
    ssrOrchestrator: {
      performSSRRendering: (
        _element: unknown,
        context: { options?: { abortSignal?: AbortSignal } },
        renderOptions?: { abortSignal?: AbortSignal },
      ) => {
        observed.signal = renderOptions?.abortSignal;
        observed.optionsSignal = context.options?.abortSignal;
        started();
        // Rendering that only stops when its signal aborts.
        return new Promise((_, reject) => {
          renderOptions?.abortSignal?.addEventListener(
            "abort",
            () => reject(renderOptions.abortSignal?.reason),
            { once: true },
          );
        });
      },
      resolveErrorComponentPath: async () => null,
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
  (pipeline as any).loadModule = async () => ({});
  return pipeline;
}

describe("RenderPipeline SSR deadline", () => {
  it("aborts the SSR work when the SSR deadline fires", async () => {
    using time = new FakeTime();
    const observed: ObservedSSR = {};
    const started = Promise.withResolvers<void>();
    const owner = new AbortController();
    const pipeline = createPipeline(observed, started.resolve);

    const rendered = pipeline.renderPage("/slow-ssr", {
      abortSignal: owner.signal,
      request: new Request("http://localhost/slow-ssr"),
      url: new URL("http://localhost/slow-ssr"),
    });
    const rejected = assertRejects(() => rendered);
    await started.promise;

    assert(observed.signal, "SSR rendering must receive a cancellation signal");
    assertEquals(observed.signal.aborted, false);
    await time.tickAsync(SSR_RENDER_TIMEOUT_MS);
    await rejected;

    assertEquals(observed.signal.aborted, true, "the SSR work must stop at the deadline");
    assert(observed.signal.reason instanceof TimeoutError);
    assertEquals(observed.optionsSignal, observed.signal);
    assertEquals(owner.signal.aborted, false, "the SSR deadline must not abort the whole request");
  });

  it("aborts the SSR work when the owning render is aborted", async () => {
    using time = new FakeTime();
    const observed: ObservedSSR = {};
    const started = Promise.withResolvers<void>();
    const owner = new AbortController();
    const pipeline = createPipeline(observed, started.resolve);

    const rendered = pipeline.renderPage("/slow-ssr", {
      abortSignal: owner.signal,
      request: new Request("http://localhost/slow-ssr"),
      url: new URL("http://localhost/slow-ssr"),
    });
    const rejected = assertRejects(() => rendered);
    await started.promise;

    const reason = new Error("request cancelled");
    owner.abort(reason);
    await time.tickAsync(0);
    await rejected;

    assertEquals(observed.signal?.aborted, true);
    assertEquals(observed.signal?.reason, reason);
  });
});
