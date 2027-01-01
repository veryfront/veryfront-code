/**
 * Adapts one React, its `react-dom` and its server renderer to the contract of
 * an isolated worker. The worker gets all three from the same version.
 *
 * @module extensions/rendering/react-ssr-renderer
 */

import { createSSRRenderErrorState } from "#veryfront/react/compat/ssr-adapter/render-errors.ts";
import type { IsolatedSsrRenderer } from "./isolated-ssr-renderer.ts";

type RenderOptions = Parameters<IsolatedSsrRenderer["renderToReadableStream"]>[1];

/** What a renderer takes from React. */
export interface ReactSsrModules {
  readonly react: { readonly createElement: unknown };
  readonly reactDom: Readonly<Record<string, unknown>>;
  readonly renderToReadableStream: (
    element: never,
    options?: RenderOptions & { onError?: (error: unknown) => void },
  ) => Promise<ReadableStream<Uint8Array>>;
}

/** Must equal `WORKER_RENDER_REACT_DOM_KEY` in the framework's `worker-render-plugin.ts`. */
const REACT_DOM_KEY = Symbol.for("veryfront.isolated-ssr.react-dom.v1");

/**
 * Publish this renderer's `react-dom` in the worker realm. Project page modules
 * link to it, so a call such as `preload` reaches the render in progress. The
 * first publication stays; another value under the key would split `react-dom`.
 */
function publishReactDom(reactDom: ReactSsrModules["reactDom"]): void {
  const existing = Object.getOwnPropertyDescriptor(globalThis, REACT_DOM_KEY);
  if (existing === undefined) {
    // Neither writable nor configurable.
    Object.defineProperty(globalThis, REACT_DOM_KEY, { value: reactDom });
  } else if (existing.value !== reactDom || existing.writable || existing.configurable) {
    throw new Error("Isolated page rendering found a foreign react-dom in the worker");
  }
}

/** Make the factory of worker-realm renderers. */
export function createReactSsrRendererFactory(modules: ReactSsrModules): () => IsolatedSsrRenderer {
  const { react, renderToReadableStream } = modules;
  const reactDom = Object.freeze({ ...modules.reactDom });
  return () => {
    publishReactDom(reactDom);
    return Object.freeze({
      createElement: react.createElement as IsolatedSsrRenderer["createElement"],
      async renderToReadableStream(element: unknown, options?: RenderOptions) {
        const errors = createSSRRenderErrorState();
        const stream = await renderToReadableStream(element as never, {
          ...options,
          onError: errors.fail,
        });
        const guarded = errors.wrap(stream);
        try {
          errors.throwIfFailed();
        } catch (error) {
          await guarded.cancel(error).catch(() => {});
          throw error;
        }
        return guarded;
      },
      // Project page modules prepared for this worker link their React
      // imports to this exact instance, so hooks dispatch to the renderer.
      // A frozen copy of plain data properties: the bundled namespace
      // exposes React's exports through getters.
      react: Object.freeze({ ...react }),
    });
  };
}
