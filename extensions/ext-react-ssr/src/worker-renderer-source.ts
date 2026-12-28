/** Build-time React renderer entrypoint for the extension-owned offline bundle. */

import * as React from "react";
import * as ReactDOM from "react-dom";
import { renderToReadableStream } from "react-dom/server";
import type {
  IsolatedSsrRenderer,
  IsolatedSsrRendererModule,
} from "veryfront/internal/extensions/rendering";
import { createSSRRenderErrorState } from "veryfront/internal/extensions/rendering";

/** Must equal `WORKER_RENDER_REACT_DOM_KEY` in the framework's `worker-render-plugin.ts`. */
const REACT_DOM_KEY = Symbol.for("veryfront.isolated-ssr.react-dom.v1");
const reactDom: unknown = Object.freeze({ ...ReactDOM });

/**
 * Publish this renderer's `react-dom` in the worker realm. Project page modules
 * link to it, so a call such as `preload` reaches the render in progress. The
 * first publication stays; another value under the key would split `react-dom`.
 */
function publishReactDom(): void {
  const existing = Object.getOwnPropertyDescriptor(globalThis, REACT_DOM_KEY);
  if (existing === undefined) {
    // Neither writable nor configurable.
    Object.defineProperty(globalThis, REACT_DOM_KEY, { value: reactDom });
  } else if (existing.value !== reactDom || existing.writable || existing.configurable) {
    throw new Error("Isolated page rendering found a foreign react-dom in the worker");
  }
}

/** Construct a worker-realm renderer. */
export const createIsolatedSsrRenderer: IsolatedSsrRendererModule["createIsolatedSsrRenderer"] =
  (): IsolatedSsrRenderer => {
    publishReactDom();
    return Object.freeze({
      createElement: React.createElement as IsolatedSsrRenderer["createElement"],
      async renderToReadableStream(
        element: unknown,
        options?: Parameters<IsolatedSsrRenderer["renderToReadableStream"]>[1],
      ) {
        const errors = createSSRRenderErrorState();
        const stream = await renderToReadableStream(element as React.ReactNode, {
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
      react: Object.freeze({ ...React }),
    });
  };
