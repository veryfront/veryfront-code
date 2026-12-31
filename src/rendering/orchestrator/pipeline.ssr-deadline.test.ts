import "#veryfront/schemas/_test-setup.ts";
/** @module rendering/orchestrator/pipeline.ssr-deadline.test */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { RenderPipeline, type RenderPipelineConfig } from "./pipeline.ts";
import * as React from "react";
import * as ReactDOMServer from "react-dom/server";
import {
  __setServerModuleLoaderForTests,
  resetReactCache,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import { ElementValidator } from "../element-validator/index.ts";
import { SSRRenderer } from "../ssr-renderer.ts";
import { SSROrchestrator } from "./ssr-orchestrator.ts";
import { createHTMLGenerator } from "./html.test-helpers.ts";
import { SSR_RENDER_TIMEOUT_MS } from "./module-collection.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";

interface ObservedSSR {
  signal?: AbortSignal;
  optionsSignal?: AbortSignal;
}

function waitForRenderStart(started: Promise<void>, rendered: Promise<unknown>): Promise<void> {
  return Promise.race([
    started,
    rendered.then(() => {
      throw new Error("Render completed before the component started");
    }),
  ]);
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
      preloadComponentPage: async () => {},
      preparePageBundles: async () => ({ pageElement: {}, pageBundle: {} }),
    } as any,
    layoutOrchestrator: {
      preloadFrameworkProviders: async () => {},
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
  beforeEach(() => {
    resetReactCache();
    // Keep runtime loading outside the fake clock while exercising the real renderer.
    __setServerModuleLoaderForTests((_url, label, version) => {
      assertEquals(version, React.version);
      return Promise.resolve(label === "React" ? React : ReactDOMServer);
    });
  });

  afterEach(() => {
    __setServerModuleLoaderForTests(null);
    resetReactCache();
  });

  it("reports a render failure before the component starts", async () => {
    using time = new FakeTime();
    const started = Promise.withResolvers<void>();
    const reason = new Error("runtime load failed");
    let outcome: unknown = "pending";
    __setServerModuleLoaderForTests(() => Promise.reject(reason));
    const pipeline = createPipeline({}, started.resolve);
    (pipeline as any).config.pageRenderer.preparePageBundles = async () => ({
      pageElement: React.createElement(() => {
        started.resolve();
        return React.createElement("p", null, "ready");
      }),
      pageBundle: {},
    });
    (pipeline as any).config.ssrOrchestrator = new SSROrchestrator({
      mode: "production",
      debugMode: false,
      elementValidator: new ElementValidator(),
      ssrRenderer: new SSRRenderer("production"),
      htmlGenerator: createHTMLGenerator(),
    });
    const rendered = pipeline.renderPage("/failed-runtime", {
      request: new Request("http://localhost/failed-runtime"),
      url: new URL("http://localhost/failed-runtime"),
    });
    waitForRenderStart(started.promise, rendered).then(
      () => outcome = "resolved",
      (error: unknown) => outcome = error,
    );

    assertStrictEquals(await assertRejects(() => rendered), reason);
    await time.tickAsync(0);

    assertStrictEquals(outcome, reason);
  });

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
    await waitForRenderStart(started.promise, rendered);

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
    await waitForRenderStart(started.promise, rendered);

    const reason = new Error("request cancelled");
    owner.abort(reason);
    await time.tickAsync(0);
    await rejected;

    assertEquals(observed.signal?.aborted, true);
    assertEquals(observed.signal?.reason, reason);
  });

  for (const delivery of ["string", "stream"] as const) {
    it(`rejects a ${delivery} render with the abort reason while React is suspended`, async () => {
      const pipeline = createPipeline({}, () => {});
      const suspended = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let childRenders = 0;
      function Child() {
        childRenders += 1;
        return React.createElement("p", null, "late");
      }
      async function Suspended() {
        suspended.resolve();
        await release.promise;
        return React.createElement(Child);
      }
      const page = React.createElement(
        React.Suspense,
        { fallback: React.createElement("p", null, "loading") },
        React.createElement(Suspended),
      );
      (pipeline as any).config.pageRenderer.preparePageBundles = async () => ({
        pageElement: page,
        pageBundle: {},
      });
      (pipeline as any).config.ssrOrchestrator = new SSROrchestrator({
        mode: "production",
        debugMode: false,
        elementValidator: new ElementValidator(),
        ssrRenderer: new SSRRenderer("production"),
        htmlGenerator: createHTMLGenerator(),
      });

      const owner = new AbortController();
      const reason = new Error("request cancelled during the React render");
      const rendered = pipeline.renderPage("/suspended-ssr", {
        abortSignal: owner.signal,
        delivery,
        request: new Request("http://localhost/suspended-ssr"),
        url: new URL("http://localhost/suspended-ssr"),
      });
      const outcome = rendered.then(() => "resolved", (error: unknown) => error);
      await waitForRenderStart(suspended.promise, rendered);
      // Let React finish the shell so the render is waiting on the buffered body.
      await new Promise((resolve) => setTimeout(resolve, 20));
      owner.abort(reason);
      await new Promise((resolve) => setTimeout(resolve, 20));
      release.resolve();

      assertStrictEquals(await outcome, reason);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertEquals(childRenders, 0, "React must not continue the cancelled tree");
    });
  }
});
